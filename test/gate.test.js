import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "yachtime-test-"));
process.env.YACHTIME_STATE_DIR = tmpDir;
process.env.CLIENT_IP_HEADER = "cf-connecting-ip";
const { createHttpHandler } = await import("../src/server.js");

const TOKEN = "static-token-0123456789";
const server = http.createServer(createHttpHandler({ MCP_AUTH_TOKEN: TOKEN, PUBLIC_URL: "https://yachtime.example.com" }));
await new Promise((done) => server.listen(0, "127.0.0.1", done));
const base = `http://127.0.0.1:${server.address().port}`;
test.after(() => {
  server.close();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

const realFetch = globalThis.fetch;
const call = (urlPath, { method = "POST", headers = {}, body, ip = "10.0.0.1" } = {}) =>
  realFetch(base + urlPath, { method, redirect: "manual", headers: { "cf-connecting-ip": ip, ...headers }, body });
const rpc = (authorization, urlPath = "/mcp", method = "tools/list", params) =>
  call(urlPath, {
    headers: { ...(authorization ? { authorization } : {}), "content-type": "application/json", accept: "application/json, text/event-stream" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
const form = (fields) => ({ headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams(fields).toString() });

async function rpcResult(method, params) {
  const text = await (await rpc(`Bearer ${TOKEN}`, "/mcp", method, params)).text();
  return JSON.parse(text.startsWith("{") ? text : text.split("\n").find((l) => l.startsWith("data:")).slice(5)).result;
}
const toolNames = async () => (await rpcResult("tools/list")).tools.map((t) => t.name);
const callTool = (name, args) => rpcResult("tools/call", { name, arguments: args });

/** Stands in for the club's sign-in: any email gets a code sent; goLogin decides what a code check answers. */
function fakeClub(goLogin) {
  const checked = [];
  globalThis.fetch = async (url, init) => {
    const sent = new URLSearchParams(init.body);
    if (String(url).includes("GetLogin")) return new Response(JSON.stringify({ success: sent.get("identifier"), tGuid: "t" }), { headers: { "set-cookie": "sid=1" } });
    checked.push(sent.get("identifier"));
    return goLogin(sent.get("tempPass"));
  };
  return checked;
}
const wrongCode = () => new Response(JSON.stringify({ error: "wrong code" }));

async function startFlow(ip, email, clientId, challenge = "abc") {
  clientId ??= await register(ip);
  const html = await (await call(authorizeUrl(clientId, `&code_challenge=${challenge}&code_challenge_method=S256`), { method: "GET", ip })).text();
  const flow_id = html.match(/name="flow_id" value="([^"]+)"/)[1];
  assert.equal((await call("/authorize/email", { ip, ...form({ flow_id, email }) })).status, 200);
  return flow_id;
}
const verify = async (ip, flow_id, code) => call("/authorize/verify", { ip, ...form({ flow_id, code }) });

async function register(ip) {
  const res = await call("/register", {
    ip,
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ client_name: "Test App", redirect_uris: ["https://app.example.com/cb"] }),
  });
  return (await res.json()).client_id;
}

const authorizeUrl = (clientId, extra = "&code_challenge=abc&code_challenge_method=S256") =>
  `/authorize?response_type=code&client_id=${clientId}&redirect_uri=${encodeURIComponent("https://app.example.com/cb")}${extra}`;

test("/mcp answers only to the static token or a real OAuth token", async () => {
  assert.equal((await rpc()).status, 401);
  for (const bad of ["Bearer wrong-token-0123456789x", `Bearer ${TOKEN}x`, TOKEN, "Bearer constructor", "Bearer __proto__", "Bearer toString"]) {
    assert.equal((await rpc(bad)).status, 401, bad);
  }
  assert.equal((await rpc(null, "/mcp/wrong-token-0123456789x")).status, 404);
  assert.equal((await rpc(`Bearer ${TOKEN}`)).status, 200);
  assert.equal((await rpc(null, `/mcp/${TOKEN}`)).status, 200);
  assert.equal((await call("/mcp", { method: "GET", headers: { authorization: `Bearer ${TOKEN}` } })).status, 405);
});

test("a static token under 16 characters is ignored, not accepted", async () => {
  const weak = http.createServer(createHttpHandler({ MCP_AUTH_TOKEN: "short", PUBLIC_URL: "https://x.example" }));
  await new Promise((done) => weak.listen(0, "127.0.0.1", done));
  try {
    const res = await realFetch(`http://127.0.0.1:${weak.address().port}/mcp`, { method: "POST", headers: { authorization: "Bearer short" }, body: "{}" });
    assert.equal(res.status, 401);
  } finally {
    weak.close();
  }
});

test("the raw page and POST tools exist only when switched on", async () => {
  delete process.env.YACHTIME_ALLOW_RAW;
  const names = await toolNames();
  assert.ok(names.includes("yachtime_book_sailing"));
  assert.ok(!names.includes("yachtime_post") && !names.includes("yachtime_get_page"));
  process.env.YACHTIME_ALLOW_RAW = "1";
  try {
    const raw = await toolNames();
    assert.ok(raw.includes("yachtime_post") && raw.includes("yachtime_get_page"));
  } finally {
    delete process.env.YACHTIME_ALLOW_RAW;
  }
});

test("sign-in needs an S256 challenge and shows where the user is sent back", async () => {
  const clientId = await register("10.0.0.2");
  assert.equal((await call(authorizeUrl(clientId, ""), { method: "GET", ip: "10.0.0.2" })).status, 400);
  assert.equal((await call(authorizeUrl(clientId, "&code_challenge=abc&code_challenge_method=plain"), { method: "GET", ip: "10.0.0.2" })).status, 400);
  const page = await call(authorizeUrl(clientId), { method: "GET", ip: "10.0.0.2" });
  assert.equal(page.status, 200);
  assert.match(await page.text(), /app\.example\.com/);
  assert.equal((await call("/authorize?response_type=code&client_id=constructor&redirect_uri=https://app.example.com/cb", { method: "GET", ip: "10.0.0.2" })).status, 400);
});

test("five wrong codes for an email lock it, across sign-in attempts, address floods and the login tool", async () => {
  const victim = "victim@example.com";
  const checked = fakeClub(wrongCode);
  try {
    const first = await startFlow("10.0.1.1", victim);
    for (let i = 0; i < 2; i++) assert.equal((await verify("10.0.1.1", first, "1111")).status, 400);
    const second = await startFlow("10.0.1.2", victim);
    for (let i = 0; i < 2; i++) assert.equal((await verify("10.0.1.2", second, "2222")).status, 400);
    assert.equal((await verify("10.0.1.2", second, "3333")).status, 429);
    assert.equal((await verify("10.0.1.2", second, "4444")).status, 400, "the attempt is gone");

    for (let i = 0; i < 600; i++) await call("/authorize?response_type=token", { method: "GET", ip: `10.9.${i >> 8}.${i & 255}` });
    const third = await startFlow("10.0.1.3", victim);
    assert.equal((await verify("10.0.1.3", third, "5555")).status, 429);

    await callTool("yachtime_request_login_code", { email: victim });
    const viaTool = await callTool("yachtime_verify_login_code", { code: "6666" });
    assert.equal(viaTool.isError, true);
    assert.match(viaTool.content[0].text, /Too many wrong codes/);
    assert.equal(checked.length, 5, "a locked email is refused without asking the site");
  } finally {
    globalThis.fetch = realFetch;
  }
});

test("a site failure during the code check is not counted as a wrong code", async () => {
  let reply = () => { throw new TypeError("fetch failed"); };
  fakeClub((code) => reply(code));
  try {
    const flow = await startFlow("10.0.3.1", "flaky@example.com");
    for (let i = 0; i < 4; i++) assert.equal((await verify("10.0.3.1", flow, "1111")).status, 400);
    reply = () => new Response("<html>bad gateway</html>", { status: 502 });
    for (let i = 0; i < 4; i++) assert.equal((await verify("10.0.3.1", flow, "1111")).status, 400);
    reply = wrongCode;
    for (let i = 0; i < 4; i++) assert.equal((await verify("10.0.3.1", flow, "1111")).status, 400);
    assert.equal((await verify("10.0.3.1", flow, "1111")).status, 429);
  } finally {
    globalThis.fetch = realFetch;
  }
});

test("registering many clients does not push out one that is signed in", async () => {
  fakeClub(() => new Response(JSON.stringify({ success: true }), { headers: { "set-cookie": "auth=1" } }));
  try {
    const verifier = "v".repeat(43);
    const client_id = await register("10.0.4.1");
    const flow = await startFlow("10.0.4.1", "member@example.com", client_id, crypto.createHash("sha256").update(verifier).digest("base64url"));
    const code = new URL((await verify("10.0.4.1", flow, "1234")).headers.get("location")).searchParams.get("code");
    const token = (grant) => call("/token", { ip: "10.0.4.1", ...form({ client_id, ...grant }) });
    const issued = await (await token({ grant_type: "authorization_code", code, code_verifier: verifier })).json();
    assert.equal((await rpc(`Bearer ${issued.access_token}`)).status, 200);

    for (let i = 0; i < 210; i++) await register(`10.8.0.${i}`);
    assert.equal((await token({ grant_type: "refresh_token", refresh_token: issued.refresh_token })).status, 200);
  } finally {
    globalThis.fetch = realFetch;
  }
});

test("one address cannot hammer registration and sign-in", async () => {
  const statuses = [];
  for (let i = 0; i < 32; i++) statuses.push((await call("/authorize?response_type=token", { method: "GET", ip: "10.0.2.1" })).status);
  assert.equal(statuses[29], 400);
  assert.equal(statuses[30], 429);
  assert.equal((await call("/authorize?response_type=token", { method: "GET", ip: "10.0.2.2" })).status, 400);
});

test("a token file from before hashing keeps working and is rewritten without the tokens", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "yachtime-old-"));
  const file = path.join(dir, "oauth.json");
  const live = { email: "a@example.com", sessionId: "s1", clientId: "c1", scope: "mcp", expiresAt: Date.now() + 60_000 };
  fs.writeFileSync(file, JSON.stringify({ clients: {}, sessions: { s1: { email: "a@example.com" } }, tokens: { "old-access-token": live }, refreshes: { "old-refresh-token": live } }));
  const script = `const o = await import(${JSON.stringify(path.resolve("src/oauth.js"))}); process.stdout.write(String(Boolean(o.lookupAccessToken("old-access-token"))));`;
  const run = () => execFileSync(process.execPath, ["--input-type=module", "-e", script], { env: { ...process.env, YACHTIME_STATE_DIR: dir }, encoding: "utf8" });
  assert.equal(run(), "true");
  assert.doesNotMatch(fs.readFileSync(file, "utf8"), /old-(access|refresh)-token/);
  assert.equal(run(), "true");
  fs.rmSync(dir, { recursive: true, force: true });
});
