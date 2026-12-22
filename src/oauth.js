import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import * as yt from "./client.js";

const OAUTH_FILE = path.join(yt.STATE_DIR, "oauth.json");
const ACCESS_TTL_SEC = 30 * 24 * 3600; // 30 days
const REFRESH_TTL_SEC = 90 * 24 * 3600; // 90 days
const FLOW_TTL_MS = 10 * 60 * 1000; // 10 min
const CODE_TTL_MS = 5 * 60 * 1000; // 5 min
const MAX_EPHEMERAL = 500;
const MAX_CLIENTS = 200;
const ATTEMPT_WINDOW_MS = 15 * 60 * 1000;
const MAX_REQUESTS_PER_IP = 30;

const rand = (bytes = 32) => crypto.randomBytes(bytes).toString("base64url");
const sha256b64url = (s) => crypto.createHash("sha256").update(s).digest("base64url");
export const safeEq = (a, b) => {
  const ba = Buffer.from(String(a ?? ""));
  const bb = Buffer.from(String(b ?? ""));
  return ba.length === bb.length && crypto.timingSafeEqual(ba, bb);
};
const esc = (s) =>
  String(s ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");

// Keys come from callers (bearer tokens, client ids): without a prototype, "constructor" is not a key.
const lookup = (saved) => Object.assign(Object.create(null), saved);

const tokenKey = (token) => crypto.createHash("sha256").update(String(token)).digest("hex");

// Files written before tokens were hashed hold the tokens themselves, which are never 64 hex characters.
const hashedKeys = (saved = {}) =>
  lookup(Object.fromEntries(Object.entries(saved).map(([k, v]) => [/^[0-9a-f]{64}$/.test(k) ? k : tokenKey(k), v])));

function loadStore() {
  let p = {};
  try {
    p = JSON.parse(fs.readFileSync(OAUTH_FILE, "utf8"));
  } catch {}
  return { clients: lookup(p.clients), sessions: lookup(p.sessions), tokens: hashedKeys(p.tokens), refreshes: hashedKeys(p.refreshes) };
}

const store = loadStore();

function pruneStore() {
  const now = Date.now();
  const activeSessionIds = new Set();
  for (const [k, v] of Object.entries(store.tokens)) {
    if (now > v.expiresAt) delete store.tokens[k];
    else if (v.sessionId) activeSessionIds.add(v.sessionId);
  }
  for (const [k, v] of Object.entries(store.refreshes)) {
    if (now > v.expiresAt) delete store.refreshes[k];
    else if (v.sessionId) activeSessionIds.add(v.sessionId);
  }
  for (const sid of Object.keys(store.sessions)) {
    if (!activeSessionIds.has(sid)) delete store.sessions[sid];
  }
}

function saveStore() {
  pruneStore();
  yt.atomicWriteJson(OAUTH_FILE, store);
}
// Rewrites a file that still holds tokens from before they were hashed.
if (fs.existsSync(OAUTH_FILE)) saveStore();

// Ephemeral in-memory maps for in-progress login flows and one-time auth codes
const flows = new Map();
const codes = new Map();

function pruneEphemeral() {
  const now = Date.now();
  for (const [k, v] of flows) if (now - v.createdAt > FLOW_TTL_MS) flows.delete(k);
  for (const [k, v] of codes) if (now > v.expiresAt) codes.delete(k);
}

// Fixed-window counters of sign-in and registration requests per caller address.
const attempts = new Map();

function overLimit(key, max) {
  const now = Date.now();
  for (const [k, v] of attempts) if (now > v.resetAt) attempts.delete(k);
  capMap(attempts);
  const entry = attempts.get(key) ?? { count: 0, resetAt: now + ATTEMPT_WINDOW_MS };
  attempts.set(key, entry);
  return ++entry.count > max;
}

const callerAddress = (req) => {
  const trusted = process.env.CLIENT_IP_HEADER?.toLowerCase();
  return (trusted && String(req.headers[trusted] ?? "").split(",")[0].trim()) || req.socket?.remoteAddress || "unknown";
};

/** The oldest client that nobody is signed in with or signing in with right now. */
function evictableClient() {
  const now = Date.now();
  const inUse = new Set([...flows.values(), ...codes.values()].map((f) => f.clientId));
  for (const t of [...Object.values(store.tokens), ...Object.values(store.refreshes)]) if (now <= t.expiresAt) inUse.add(t.clientId);
  return Object.keys(store.clients)
    .filter((id) => !inUse.has(id))
    .sort((a, b) => store.clients[a].client_id_issued_at - store.clients[b].client_id_issued_at)[0];
}

function capMap(map) {
  while (map.size >= MAX_EPHEMERAL) {
    const oldest = map.keys().next().value;
    map.delete(oldest);
  }
}

function getIssuer(req) {
  if (process.env.PUBLIC_URL) return process.env.PUBLIC_URL.replace(/\/+$/, "");
  const proto = (req.headers["x-forwarded-proto"] || "http").split(",")[0].trim();
  const host = req.headers["x-forwarded-host"] || req.headers.host || "localhost:3000";
  return `${proto}://${host}`;
}

export function isAllowedRedirectUri(uri) {
  try {
    const u = new URL(uri);
    if (u.protocol === "https:") return true;
    if (u.protocol === "http:" && (u.hostname === "localhost" || u.hostname === "127.0.0.1")) return true;
    return false;
  } catch {
    return false;
  }
}

function corsHeaders() {
  return {
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Methods": "GET, POST, DELETE, OPTIONS",
    "Access-Control-Allow-Headers": "Authorization, Content-Type, Accept, Mcp-Session-Id",
  };
}

function sendJson(res, status, obj, extraHeaders = {}) {
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    ...corsHeaders(),
    ...extraHeaders,
  });
  res.end(JSON.stringify(obj));
}

function sendHtml(res, status, html) {
  res.writeHead(status, {
    "Content-Type": "text/html; charset=utf-8",
    "Cache-Control": "no-store",
    "X-Frame-Options": "DENY",
  });
  res.end(html);
}

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function readRawBody(req, limit = 64 * 1024) {
  return new Promise((resolve, reject) => {
    let data = "";
    let size = 0;
    req.setEncoding("utf8");
    req.on("data", (chunk) => {
      size += Buffer.byteLength(chunk);
      if (size > limit) {
        req.destroy();
        reject(new HttpError(413, "Request body too large"));
        return;
      }
      data += chunk;
    });
    req.on("end", () => resolve(data));
    req.on("error", reject);
  });
}

async function readParams(req) {
  const raw = await readRawBody(req);
  const ct = (req.headers["content-type"] || "").toLowerCase();
  if (ct.includes("application/json")) {
    try {
      return raw ? JSON.parse(raw) : {};
    } catch {
      throw new HttpError(400, "Invalid JSON body");
    }
  }
  const out = {};
  for (const [k, v] of new URLSearchParams(raw)) out[k] = v;
  return out;
}

function renderPage({ title, body }) {
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <link rel="icon" type="image/png" href="/favicon.png" />
  <title>${esc(title)} — YachTime MCP</title>
  <style>
    * { box-sizing: border-box; }
    body { margin: 0; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
           background: #0f172a; color: #e2e8f0; min-height: 100vh; display: grid; place-items: center; padding: 20px; }
    .card { background: #1e293b; border: 1px solid #334155; border-radius: 14px; padding: 28px;
            width: 100%; max-width: 400px; box-shadow: 0 20px 50px rgba(0,0,0,.4); }
    h1 { margin: 0 0 6px; font-size: 20px; color: #f8fafc; }
    p.sub { margin: 0 0 20px; font-size: 14px; color: #94a3b8; line-height: 1.5; }
    label { display: block; font-size: 13px; color: #cbd5e1; margin-bottom: 6px; }
    input[type=email], input[type=text] { width: 100%; padding: 11px 12px; font-size: 16px; border-radius: 8px;
           border: 1px solid #475569; background: #0f172a; color: #f8fafc; margin-bottom: 14px; }
    input:focus { outline: 2px solid #38bdf8; border-color: #38bdf8; }
    button { width: 100%; padding: 11px 14px; font-size: 15px; font-weight: 600; border: 0; border-radius: 8px;
             background: #0ea5e9; color: #082f49; cursor: pointer; }
    button:hover { background: #38bdf8; }
    .err { background: #450a0a; border: 1px solid #991b1b; color: #fecaca; padding: 10px 12px;
           border-radius: 8px; font-size: 13px; margin-bottom: 14px; }
    .info { background: #0c4a6e; border: 1px solid #0369a1; color: #bae6fd; padding: 10px 12px;
            border-radius: 8px; font-size: 13px; margin-bottom: 14px; }
    .foot { margin-top: 14px; text-align: center; font-size: 12px; color: #64748b; }
    a { color: #38bdf8; text-decoration: none; }
  </style>
</head>
<body>
  <div class="card">${body}</div>
</body>
</html>`;
}

function renderEmailStep(flowId, { email = "", error = "", clientName = "", returnsTo = "" } = {}) {
  const who = `Sign in with your YachTime club email to connect <strong>${esc(clientName || "an app")}</strong>. After you sign in, that app at <strong>${esc(returnsTo)}</strong> can act for you on YachTime.`;
  return renderPage({
    title: "Sign in",
    body: `
      <h1>⛵ YachTime Sign In</h1>
      <p class="sub">${who}</p>
      ${error ? `<div class="err">${esc(error)}</div>` : ""}
      <form method="POST" action="/authorize/email">
        <input type="hidden" name="flow_id" value="${esc(flowId)}" />
        <label for="email">Club email address</label>
        <input id="email" name="email" type="email" required autofocus placeholder="you@example.com" value="${esc(email)}" />
        <button type="submit">Send one-time code</button>
      </form>
      <div class="foot">YachTime will email you a numeric login code.</div>
    `,
  });
}

function renderCodeStep(flowId, { email, info = "", error = "" } = {}) {
  return renderPage({
    title: "Enter code",
    body: `
      <h1>⛵ Enter YachTime Code</h1>
      <p class="sub">Enter the one-time code emailed to <strong>${esc(email)}</strong>.</p>
      ${info ? `<div class="info">${esc(info)}</div>` : ""}
      ${error ? `<div class="err">${esc(error)}</div>` : ""}
      <form method="POST" action="/authorize/verify">
        <input type="hidden" name="flow_id" value="${esc(flowId)}" />
        <label for="code">One-time code</label>
        <input id="code" name="code" type="text" inputmode="numeric" pattern="[0-9]+" autocomplete="one-time-code" required autofocus placeholder="1234" />
        <button type="submit">Verify &amp; Connect</button>
      </form>
      <div class="foot"><a href="/authorize/restart?flow_id=${encodeURIComponent(flowId)}">Use a different email</a></div>
    `,
  });
}

/** Look up a valid OAuth access token and return its bound YachTime session. */
export function lookupAccessToken(token) {
  const rec = store.tokens[tokenKey(token)];
  if (!rec) return null;
  if (Date.now() > rec.expiresAt) {
    delete store.tokens[tokenKey(token)];
    saveStore();
    return null;
  }
  const session = store.sessions[rec.sessionId];
  if (!session) return null;
  return { email: rec.email, session, save: saveStore };
}

/** Build the WWW-Authenticate header for 401 responses on /mcp. */
export function wwwAuthenticateHeader(req) {
  const issuer = getIssuer(req);
  return `Bearer realm="yachtime", resource_metadata="${issuer}/.well-known/oauth-protected-resource"`;
}

/**
 * Handle OAuth 2.1 discovery, registration, authorization, and token routes.
 * Returns true if the request was handled, false otherwise.
 */
export async function handleOAuthRequest(req, res, url) {
  pruneEphemeral();
  const issuer = getIssuer(req);

  try {
    const limited = url.pathname === "/register" || url.pathname.startsWith("/authorize");
    if (limited && overLimit(`ip:${callerAddress(req)}`, MAX_REQUESTS_PER_IP)) {
      sendJson(res, 429, { error: "too_many_requests", error_description: "Too many sign-in requests. Try again in a few minutes." });
      return true;
    }

    if (req.method === "OPTIONS") {
      res.writeHead(204, corsHeaders());
      res.end();
      return true;
    }

    // RFC 9728 Protected Resource Metadata
    if (
      req.method === "GET" &&
      (url.pathname === "/.well-known/oauth-protected-resource" ||
        url.pathname === "/.well-known/oauth-protected-resource/mcp")
    ) {
      sendJson(res, 200, {
        resource: `${issuer}/mcp`,
        authorization_servers: [issuer],
        bearer_methods_supported: ["header"],
        scopes_supported: ["yachtime"],
      });
      return true;
    }

    // RFC 8414 Authorization Server Metadata (+ OIDC fallback & /mcp suffix)
    if (
      req.method === "GET" &&
      (url.pathname === "/.well-known/oauth-authorization-server" ||
        url.pathname === "/.well-known/oauth-authorization-server/mcp" ||
        url.pathname === "/.well-known/openid-configuration" ||
        url.pathname === "/.well-known/openid-configuration/mcp")
    ) {
      sendJson(res, 200, {
        issuer,
        authorization_endpoint: `${issuer}/authorize`,
        token_endpoint: `${issuer}/token`,
        registration_endpoint: `${issuer}/register`,
        response_types_supported: ["code"],
        grant_types_supported: ["authorization_code", "refresh_token"],
        token_endpoint_auth_methods_supported: ["none", "client_secret_post", "client_secret_basic"],
        code_challenge_methods_supported: ["S256"],
        scopes_supported: ["yachtime"],
      });
      return true;
    }

    // RFC 7591 Dynamic Client Registration
    if (req.method === "POST" && url.pathname === "/register") {
      const body = await readParams(req);
      const redirectUris = Array.isArray(body.redirect_uris) ? body.redirect_uris : [];
      if (redirectUris.length === 0 || !redirectUris.every(isAllowedRedirectUri)) {
        sendJson(res, 400, { error: "invalid_redirect_uri", error_description: "Valid https or localhost redirect_uris required" });
        return true;
      }
      const authMethod = body.token_endpoint_auth_method || "none";
      const client_id = "yt_" + rand(18);
      const client_secret = authMethod === "none" ? undefined : rand(32);
      const record = {
        client_id,
        ...(client_secret ? { client_secret } : {}),
        client_name: String(body.client_name || "MCP Client").slice(0, 120),
        redirect_uris: redirectUris,
        grant_types: Array.isArray(body.grant_types) ? body.grant_types : ["authorization_code", "refresh_token"],
        response_types: Array.isArray(body.response_types) ? body.response_types : ["code"],
        token_endpoint_auth_method: authMethod,
        client_id_issued_at: Math.floor(Date.now() / 1000),
      };
      if (Object.keys(store.clients).length >= MAX_CLIENTS) {
        const evict = evictableClient();
        if (!evict) {
          sendJson(res, 503, { error: "temporarily_unavailable", error_description: "Too many registered clients" });
          return true;
        }
        delete store.clients[evict];
      }
      store.clients[client_id] = record;
      saveStore();
      sendJson(res, 201, record);
      return true;
    }

    // Step 0: GET /authorize — start login flow
    if (req.method === "GET" && url.pathname === "/authorize") {
      const responseType = url.searchParams.get("response_type");
      const clientId = url.searchParams.get("client_id") || "";
      const redirectUri = url.searchParams.get("redirect_uri") || "";
      const state = url.searchParams.get("state") || "";
      const codeChallenge = url.searchParams.get("code_challenge") || "";
      const codeChallengeMethod = url.searchParams.get("code_challenge_method") || "";
      const scope = url.searchParams.get("scope") || "yachtime";

      if (responseType !== "code") {
        sendHtml(res, 400, renderPage({ title: "Error", body: "<h1>Invalid request</h1><p class='sub'>Unsupported response_type.</p>" }));
        return true;
      }
      const client = store.clients[clientId];
      if (!client) {
        sendHtml(res, 400, renderPage({ title: "Error", body: "<h1>Unknown client</h1><p class='sub'>Client is not registered.</p>" }));
        return true;
      }
      if (!isAllowedRedirectUri(redirectUri) || !client.redirect_uris.includes(redirectUri)) {
        sendHtml(res, 400, renderPage({ title: "Error", body: "<h1>Redirect URI mismatch</h1><p class='sub'>The redirect_uri is not registered for this client.</p>" }));
        return true;
      }
      if (!codeChallenge || codeChallengeMethod !== "S256") {
        sendHtml(res, 400, renderPage({ title: "Error", body: "<h1>Invalid PKCE</h1><p class='sub'>A code_challenge with the S256 method is required.</p>" }));
        return true;
      }

      capMap(flows);
      const flowId = rand(24);
      flows.set(flowId, {
        clientId,
        clientName: client.client_name || "",
        returnsTo: new URL(redirectUri).host,
        redirectUri,
        state,
        codeChallenge,
        scope,
        session: { cookies: {} },
        createdAt: Date.now(),
      });
      sendHtml(res, 200, renderEmailStep(flowId, flows.get(flowId)));
      return true;
    }

    // Restart flow (back to email step)
    if (req.method === "GET" && url.pathname === "/authorize/restart") {
      const flowId = url.searchParams.get("flow_id") || "";
      const flow = flows.get(flowId);
      if (!flow) {
        sendHtml(res, 400, renderPage({ title: "Expired", body: "<h1>Session expired</h1><p class='sub'>Please close this window and start connecting again from your app.</p>" }));
        return true;
      }
      flow.session = { cookies: {} };
      sendHtml(res, 200, renderEmailStep(flowId, flow));
      return true;
    }

    // Step 1: POST /authorize/email — send YachTime OTP
    if (req.method === "POST" && url.pathname === "/authorize/email") {
      const params = await readParams(req);
      const flow = flows.get(params.flow_id);
      if (!flow) {
        sendHtml(res, 400, renderPage({ title: "Expired", body: "<h1>Login expired</h1><p class='sub'>Please close this window and start connecting again from your app.</p>" }));
        return true;
      }
      const email = String(params.email || "").trim();
      if (!email || !email.includes("@")) {
        sendHtml(res, 400, renderEmailStep(params.flow_id, { ...flow, email, error: "Please enter a valid email address." }));
        return true;
      }
      try {
        const msg = await yt.runWithSession(flow.session, null, () => yt.requestLoginCode(email));
        sendHtml(res, 200, renderCodeStep(params.flow_id, { email: flow.session.email || email, info: msg }));
      } catch (e) {
        sendHtml(res, 400, renderEmailStep(params.flow_id, { ...flow, email, error: String(e?.message ?? e) }));
      }
      return true;
    }

    // Step 2: POST /authorize/verify — verify YachTime OTP & redirect with OAuth code
    if (req.method === "POST" && url.pathname === "/authorize/verify") {
      const params = await readParams(req);
      const flow = flows.get(params.flow_id);
      if (!flow) {
        sendHtml(res, 400, renderPage({ title: "Expired", body: "<h1>Login expired</h1><p class='sub'>Please close this window and start connecting again from your app.</p>" }));
        return true;
      }
      const otp = String(params.code || "").trim();
      if (!/^\d+$/.test(otp)) {
        sendHtml(res, 400, renderCodeStep(params.flow_id, { email: flow.session.email, error: "Please enter the numeric code from your email." }));
        return true;
      }
      try {
        await yt.runWithSession(flow.session, null, () => yt.verifyLoginCode(otp));
        flows.delete(params.flow_id);

        capMap(codes);
        const authCode = rand(32);
        codes.set(authCode, {
          clientId: flow.clientId,
          redirectUri: flow.redirectUri,
          codeChallenge: flow.codeChallenge,
          scope: flow.scope,
          session: flow.session,
          expiresAt: Date.now() + CODE_TTL_MS,
        });

        const redir = new URL(flow.redirectUri);
        redir.searchParams.set("code", authCode);
        if (flow.state) redir.searchParams.set("state", flow.state);
        res.writeHead(302, { Location: redir.toString(), "Cache-Control": "no-store" });
        res.end();
      } catch (e) {
        if (e?.locked) {
          flows.delete(params.flow_id);
          sendHtml(res, 429, renderPage({ title: "Too many attempts", body: "<h1>Too many wrong codes</h1><p class='sub'>Wait 15 minutes, then start connecting again from your app.</p>" }));
          return true;
        }
        sendHtml(res, 400, renderCodeStep(params.flow_id, { email: flow.session.email, error: String(e?.message ?? e) }));
      }
      return true;
    }

    // Token endpoint: POST /token
    if (req.method === "POST" && url.pathname === "/token") {
      const params = await readParams(req);
      let clientId = params.client_id || "";
      let clientSecret = params.client_secret || "";
      const auth = req.headers.authorization || "";
      if (auth.startsWith("Basic ")) {
        const decoded = Buffer.from(auth.slice(6), "base64").toString("utf8");
        const i = decoded.indexOf(":");
        if (i >= 0) {
          clientId = decodeURIComponent(decoded.slice(0, i));
          clientSecret = decodeURIComponent(decoded.slice(i + 1));
        }
      }

      const client = store.clients[clientId];
      if (!client) {
        sendJson(res, 401, { error: "invalid_client", error_description: "Unknown client" });
        return true;
      }
      if (client.client_secret && !safeEq(clientSecret, client.client_secret)) {
        sendJson(res, 401, { error: "invalid_client", error_description: "Invalid client credentials" });
        return true;
      }

      if (params.grant_type === "authorization_code") {
        const rec = codes.get(params.code);
        codes.delete(params.code);
        if (!rec || Date.now() > rec.expiresAt) {
          sendJson(res, 400, { error: "invalid_grant", error_description: "Authorization code is invalid or expired" });
          return true;
        }
        if (rec.clientId !== clientId) {
          sendJson(res, 400, { error: "invalid_grant", error_description: "client_id mismatch" });
          return true;
        }
        if (params.redirect_uri && params.redirect_uri !== rec.redirectUri) {
          sendJson(res, 400, { error: "invalid_grant", error_description: "redirect_uri mismatch" });
          return true;
        }
        if (!params.code_verifier || !safeEq(sha256b64url(params.code_verifier), rec.codeChallenge)) {
          sendJson(res, 400, { error: "invalid_grant", error_description: "PKCE code_verifier verification failed" });
          return true;
        }

        const sessionId = "s_" + rand(18);
        const access_token = rand(32);
        const refresh_token = rand(32);
        const now = Date.now();
        store.sessions[sessionId] = rec.session;
        store.tokens[tokenKey(access_token)] = {
          email: rec.session.email,
          sessionId,
          clientId: rec.clientId,
          scope: rec.scope,
          expiresAt: now + ACCESS_TTL_SEC * 1000,
        };
        store.refreshes[tokenKey(refresh_token)] = {
          email: rec.session.email,
          sessionId,
          clientId: rec.clientId,
          scope: rec.scope,
          expiresAt: now + REFRESH_TTL_SEC * 1000,
        };
        saveStore();
        sendJson(res, 200, {
          access_token,
          token_type: "Bearer",
          expires_in: ACCESS_TTL_SEC,
          refresh_token,
          scope: rec.scope,
        });
        return true;
      }

      if (params.grant_type === "refresh_token") {
        const rec = store.refreshes[tokenKey(params.refresh_token)];
        if (!rec || Date.now() > rec.expiresAt) {
          sendJson(res, 400, { error: "invalid_grant", error_description: "Refresh token is invalid or expired" });
          return true;
        }
        if (rec.clientId && rec.clientId !== clientId) {
          sendJson(res, 400, { error: "invalid_grant", error_description: "client_id mismatch" });
          return true;
        }
        if (!store.sessions[rec.sessionId]) {
          sendJson(res, 400, { error: "invalid_grant", error_description: "Session no longer available" });
          return true;
        }
        const access_token = rand(32);
        store.tokens[tokenKey(access_token)] = {
          email: rec.email,
          sessionId: rec.sessionId,
          clientId: rec.clientId,
          scope: rec.scope,
          expiresAt: Date.now() + ACCESS_TTL_SEC * 1000,
        };
        saveStore();
        sendJson(res, 200, {
          access_token,
          token_type: "Bearer",
          expires_in: ACCESS_TTL_SEC,
          refresh_token: params.refresh_token,
          scope: rec.scope,
        });
        return true;
      }

      sendJson(res, 400, { error: "unsupported_grant_type" });
      return true;
    }

    return false;
  } catch (e) {
    if (e instanceof HttpError) {
      sendJson(res, e.status, { error: "invalid_request", error_description: e.message });
      return true;
    }
    throw e;
  }
}
