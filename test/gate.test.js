import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "yachtime-test-"));
process.env.YACHTIME_STATE_DIR = tmpDir;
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
const rpc = (authorization, urlPath = "/mcp") =>
  call(urlPath, {
    headers: { ...(authorization ? { authorization } : {}), "content-type": "application/json", accept: "application/json, text/event-stream" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
  });
const form = (fields) => ({ headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams(fields).toString() });

async function toolNames() {
  const text = await (await rpc(`Bearer ${TOKEN}`)).text();
  const payload = JSON.parse(text.startsWith("{") ? text : text.split("\n").find((l) => l.startsWith("data:")).slice(5));
  return payload.result.tools.map((t) => t.name);
}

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

test("the raw POST tool exists only when switched on", async () => {
  delete process.env.YACHTIME_ALLOW_RAW_POST;
  const names = await toolNames();
  assert.ok(names.includes("yachtime_book_sailing") && names.includes("yachtime_get_page"));
  assert.ok(!names.includes("yachtime_post"));
  process.env.YACHTIME_ALLOW_RAW_POST = "1";
  try {
    assert.ok((await toolNames()).includes("yachtime_post"));
  } finally {
    delete process.env.YACHTIME_ALLOW_RAW_POST;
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

test("five wrong codes for an email lock it, across sign-in attempts", async () => {
  globalThis.fetch = async (url) => {
    const body = String(url).includes("GetLogin") ? { success: "victim@example.com", tGuid: "t" } : { error: "wrong code" };
    return new Response(JSON.stringify(body), { headers: { "set-cookie": "sid=1" } });
  };
  try {
    const startFlow = async (ip) => {
      const html = await (await call(authorizeUrl(await register(ip)), { method: "GET", ip })).text();
      const flow_id = html.match(/name="flow_id" value="([^"]+)"/)[1];
      assert.equal((await call("/authorize/email", { ip, ...form({ flow_id, email: "victim@example.com" }) })).status, 200);
      return flow_id;
    };
    const first = await startFlow("10.0.1.1");
    for (let i = 0; i < 2; i++) assert.equal((await call("/authorize/verify", { ip: "10.0.1.1", ...form({ flow_id: first, code: "1111" }) })).status, 400);
    const second = await startFlow("10.0.1.2");
    for (let i = 0; i < 2; i++) assert.equal((await call("/authorize/verify", { ip: "10.0.1.2", ...form({ flow_id: second, code: "2222" }) })).status, 400);
    assert.equal((await call("/authorize/verify", { ip: "10.0.1.2", ...form({ flow_id: second, code: "3333" }) })).status, 429);
    assert.equal((await call("/authorize/verify", { ip: "10.0.1.2", ...form({ flow_id: second, code: "4444" }) })).status, 400, "the attempt is gone");
    const third = await startFlow("10.0.1.3");
    assert.equal((await call("/authorize/verify", { ip: "10.0.1.3", ...form({ flow_id: third, code: "5555" }) })).status, 429);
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
