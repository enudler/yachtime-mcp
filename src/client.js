import { AsyncLocalStorage } from "node:async_hooks";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export const BASE = "https://yoman.co.il";
export const SITE_ID = "XCRAbAOVRS"; // YachTime club site id (from login page)
export const SITE_GUID = "55749712-9cdd-47d1-8e4e-06324b6e696d"; // used by service/time/booking endpoints
export const STATE_DIR = process.env.YACHTIME_STATE_DIR || path.join(os.homedir(), ".yachtime");
const STATE_FILE = path.join(STATE_DIR, "session.json");
const UA = "Mozilla/5.0 (yachtime-mcp)";
const FETCH_TIMEOUT_MS = 15_000;

export function atomicWriteJson(filePath, data) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
  const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2), { mode: 0o600 });
  fs.renameSync(tmp, filePath);
}

/** state: { cookies: {name: value}, email, tGuid } */
function loadDefault() {
  try {
    return JSON.parse(fs.readFileSync(STATE_FILE, "utf8"));
  } catch {
    return { cookies: {} };
  }
}

const defaultCtx = { state: loadDefault(), save: () => atomicWriteJson(STATE_FILE, defaultCtx.state) };
const sessionStorage = new AsyncLocalStorage();

function getCtx() {
  return sessionStorage.getStore() ?? defaultCtx;
}

/** The current session's state object: stable for the life of a session, so it can key per-session data. */
export const sessionState = () => getCtx().state;

/** Run fn bound to a specific YachTime session object (e.g. from an OAuth token). */
export function runWithSession(state, onSave, fn) {
  if (!state.cookies) state.cookies = {};
  return sessionStorage.run({ state, save: onSave ?? (() => {}) }, fn);
}

function absorbCookies(res) {
  const ctx = getCtx();
  let changed = false;
  for (const sc of res.headers.getSetCookie?.() ?? []) {
    const [pair] = sc.split(";");
    const i = pair.indexOf("=");
    if (i < 0) continue;
    const name = pair.slice(0, i).trim();
    const value = pair.slice(i + 1).trim();
    if (/expires=Thu, 01 Jan 1970/i.test(sc) || value === "") {
      delete ctx.state.cookies[name];
    } else {
      ctx.state.cookies[name] = value;
    }
    changed = true;
  }
  if (changed) ctx.save();
}

/** jQuery-style form encoding: arrays become key[]=a&key[]=b */
function encodeForm(form) {
  const p = new URLSearchParams();
  for (const [k, v] of Object.entries(form)) {
    if (Array.isArray(v)) v.forEach((x) => p.append(k + "[]", String(x)));
    else p.append(k, String(v));
  }
  return p.toString();
}

export function resolveAllowedUrl(urlPath, baseUrl = BASE) {
  const parsed = new URL(urlPath, baseUrl);
  if (parsed.origin !== BASE) throw new Error("Only yoman.co.il URLs are allowed");
  return parsed.toString();
}

const CLUB_ROOTS = ["yachtime", SITE_ID.toLowerCase(), SITE_GUID];

/** A path inside the club's own pages, after "." and ".." are resolved; anything else on the platform is refused. */
export function clubPath(urlPath) {
  const { pathname, search } = new URL(resolveAllowedUrl(urlPath));
  if (!CLUB_ROOTS.includes(pathname.split("/")[1].toLowerCase())) throw new Error("Only the club's own pages (under /YachTime) can be read");
  // The site may decode these after the check above, landing outside the club's pages.
  if (/%2f|%5c|%25/i.test(pathname)) throw new Error("Encoded slashes are not allowed in the path");
  return pathname + search;
}

export function isAllowedEmail(email) {
  const allowed = (process.env.ALLOWED_EMAILS ?? "").split(",").map((s) => s.trim().toLowerCase()).filter(Boolean);
  return !allowed.length || allowed.includes(email.trim().toLowerCase());
}

function parseJsonResponse(text, context) {
  try {
    return JSON.parse(text);
  } catch {
    throw new Error(`Unexpected non-JSON response from YachTime during ${context}`);
  }
}

async function http(method, urlPath, { form, headers = {} } = {}) {
  const ctx = getCtx();
  let url = resolveAllowedUrl(urlPath);
  // follow redirects manually so cookies are captured at each hop
  for (let hop = 0; hop < 8; hop++) {
    const cookie = Object.entries(ctx.state.cookies).map(([k, v]) => `${k}=${v}`).join("; ");
    const res = await fetch(url, {
      method: hop === 0 ? method : "GET",
      redirect: "manual",
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
      headers: {
        "User-Agent": UA,
        "X-Requested-With": "XMLHttpRequest",
        ...(cookie ? { Cookie: cookie } : {}),
        ...(form && hop === 0 ? { "Content-Type": "application/x-www-form-urlencoded; charset=UTF-8" } : {}),
        ...headers,
      },
      body: form && hop === 0 ? encodeForm(form) : undefined,
    });
    absorbCookies(res);
    if (res.status >= 300 && res.status < 400 && res.headers.get("location")) {
      url = resolveAllowedUrl(res.headers.get("location"), url);
      continue;
    }
    return { status: res.status, url, text: await res.text(), contentType: res.headers.get("content-type") ?? "" };
  }
  throw new Error("Too many redirects");
}

export const notSignedInError = () =>
  Object.assign(
    new Error(
      "Not logged in or session expired. Re-authenticate via OAuth, or call yachtime_request_login_code " +
        "then yachtime_verify_login_code with the code you receive.",
    ),
    { notLoggedIn: true },
  );

function checkAuth(r) {
  if (/\/Login\b/i.test(r.url) || r.status === 401 || r.status === 403) throw notSignedInError();
  if (r.status >= 400) throw new Error(`YachTime is not answering (HTTP ${r.status})`);
  return r;
}
export const get = async (p) => checkAuth(await http("GET", p));
export const post = async (p, form) => checkAuth(await http("POST", p, { form }));

// ---- login flow (email -> one-time code -> session cookie) ----
export async function requestLoginCode(email) {
  if (!isAllowedEmail(email)) throw new Error("This email is not authorized for this server.");
  const ctx = getCtx();
  const r = await http("POST", `/Site/${SITE_ID}/GetLogin`, {
    form: { siteID: SITE_ID, identifier: email, loginType: 2, serviceID: "" },
  });
  const res = parseJsonResponse(r.text, "requestLoginCode");
  if (res.error !== undefined) throw new Error(stripHtml(String(res.error)));
  ctx.state.email = res.success ?? res.hasPass?.loginIdentifier ?? email;
  ctx.state.tGuid = res.tGuid ?? res.hasPass?.tGuid ?? "";
  ctx.state.awaitingCode = true;
  ctx.save();
  return res.hasPass ? "A code was already sent recently; use that one." : "A one-time code was emailed to " + email;
}

const MAX_WRONG_CODES = 5;
const WRONG_CODE_WINDOW_MS = 15 * 60 * 1000;
const MAX_TRACKED_EMAILS = 5000;
// Per email, not per sign-in attempt: the site accepts the same code across attempts.
const wrongCodes = new Map();

function codeAttempt(email) {
  const now = Date.now();
  for (const [k, v] of wrongCodes) if (now > v.resetAt) wrongCodes.delete(k);
  const entry = wrongCodes.get(email) ?? { count: 0, resetAt: now + WRONG_CODE_WINDOW_MS };
  // A full map refuses new emails; evicting one would hand its guesses back.
  if (entry.count >= MAX_WRONG_CODES || (!wrongCodes.has(email) && wrongCodes.size >= MAX_TRACKED_EMAILS)) {
    throw Object.assign(new Error("Too many wrong codes. Wait 15 minutes, then request a new code."), { locked: true });
  }
  wrongCodes.set(email, entry);
  return entry;
}

export async function verifyLoginCode(code) {
  const ctx = getCtx();
  if (!ctx.state.email) throw new Error("Call yachtime_request_login_code first.");
  const attempt = codeAttempt(String(ctx.state.email).toLowerCase());
  // Counted before the request so parallel guesses cannot all slip under the limit.
  attempt.count++;
  let res;
  try {
    const r = await http("POST", `/Site/${SITE_ID}/GoLogin`, {
      form: { tkn: ctx.state.tGuid ?? "", siteID: SITE_ID, identifier: ctx.state.email, tempPass: code, loginType: 2 },
    });
    if (r.status >= 500) throw new Error(`YachTime is not answering (HTTP ${r.status}). Try again.`);
    res = parseJsonResponse(r.text, "verifyLoginCode");
  } catch (e) {
    attempt.count--;
    throw e;
  }
  if (res.error !== undefined) {
    throw Object.assign(new Error(stripHtml(String(res.error))), { locked: attempt.count >= MAX_WRONG_CODES });
  }
  attempt.count--;
  delete ctx.state.awaitingCode;
  ctx.save();
  return "Logged in as " + ctx.state.email;
}

export function logout() {
  const ctx = getCtx();
  ctx.state.cookies = {};
  delete ctx.state.email;
  delete ctx.state.tGuid;
  delete ctx.state.awaitingCode;
  ctx.save();
}

export function isLoggedIn() {
  const ctx = getCtx();
  return Object.keys(ctx.state.cookies).length > 0 && !!ctx.state.email && !ctx.state.awaitingCode;
}

export function currentEmail() {
  return getCtx().state.email ?? null;
}

// ---- helpers ----
export function stripHtml(s) {
  return s
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;|&#160;/gi, " ")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&amp;/gi, "&")
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
    .replace(/\s+/g, " ")
    .trim();
}

/** Compact an HTML page: drop scripts/styles, keep visible text, links and the names of form fields (never their values). */
export function summarizeHtml(html) {
  const links = [...html.matchAll(/<a\b[^>]*href="([^"#][^"]*)"[^>]*>([\s\S]*?)<\/a>/gi)]
    .map((m) => `- ${stripHtml(m[2]) || "(no text)"} -> ${m[1]}`).slice(0, 80);
  const inputs = [...html.matchAll(/<(input|select|textarea)\b[^>]*>/gi)]
    .map((m) => `- ${m[1].toLowerCase()} ${(m[0].match(/\s(?:name|id)="([^"]*)"/i) || [])[1] ?? "(unnamed)"}`).slice(0, 60);
  const scripts = [...html.matchAll(/<script[^>]+src="([^"]+)"/gi)].map((m) => m[1]).filter((s) => !/bundles|jquery|bootstrap/i.test(s));
  const text = stripHtml(html.replace(/<script[\s\S]*?<\/script>/gi, " ").replace(/<style[\s\S]*?<\/style>/gi, " "));
  return `TEXT:\n${text.slice(0, 6000)}\n\nLINKS:\n${links.join("\n")}\n\nINPUTS:\n${inputs.join("\n")}\n\nPAGE SCRIPTS:\n${scripts.join("\n")}`;
}
