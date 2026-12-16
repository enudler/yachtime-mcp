import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "yachtime-test-"));
process.env.YACHTIME_STATE_DIR = tmpDir;
process.env.PUBLIC_URL = "https://yachtime.example.com";

const client = await import("../src/client.js");
const api = await import("../src/api.js");
const oauth = await import("../src/oauth.js");

test.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

function makeReq(method, urlPath, { headers = {}, body = "" } = {}) {
  const r = Readable.from(body ? [Buffer.from(body)] : []);
  r.method = method;
  r.url = urlPath;
  r.headers = headers;
  return r;
}

function makeRes() {
  const res = {
    status: 200,
    headers: {},
    body: "",
    writeHead(status, headers = {}) {
      this.status = status;
      this.headers = headers;
      return this;
    },
    end(chunk = "") {
      this.body += chunk;
    },
  };
  return res;
}

test("resolveAllowedUrl enforces strict yoman.co.il origin", () => {
  assert.equal(client.resolveAllowedUrl("/YachTime"), "https://yoman.co.il/YachTime");
  assert.equal(client.resolveAllowedUrl("https://yoman.co.il/foo"), "https://yoman.co.il/foo");
  assert.throws(() => client.resolveAllowedUrl("https://yoman.co.il.evil.com/foo"), /Only yoman\.co\.il/);
  assert.throws(() => client.resolveAllowedUrl("https://evil.com/YachTime"), /Only yoman\.co\.il/);
});

test("stripHtml decodes HTML entities including &#160; and &#39;", () => {
  assert.equal(client.stripHtml("<p>יום&#160;חמישי צ&#39;יפס &amp; &quot;שחף&quot;</p>"), 'יום חמישי צ\'יפס & "שחף"');
});

test("siteDate formats valid dates and rejects impossible calendar dates", () => {
  assert.equal(api.siteDate("2026-12-14"), "Mon, 14 Dec 2026 00:00:00");
  assert.throws(() => api.siteDate("2026-02-31"), /Invalid calendar date/);
  assert.throws(() => api.siteDate("2026-13-01"), /Invalid calendar date/);
  assert.throws(() => api.siteDate("not-a-date"), /Invalid date/);
});

test("clubPath keeps reads inside the club's own pages", () => {
  assert.equal(client.clubPath("/YachTime/Event/abc?x=1"), "/YachTime/Event/abc?x=1");
  assert.equal(client.clubPath(`/${client.SITE_GUID}/Sum/5`), `/${client.SITE_GUID}/Sum/5`);
  assert.throws(() => client.clubPath("/Payment/GoPay"), /club's own pages/);
  assert.throws(() => client.clubPath("/YachTime/../Payment/GoPay"), /club's own pages/);
  assert.throws(() => client.clubPath("/OtherClub"), /club's own pages/);
  for (const sneaky of ["/YachTime/..%2fPayment/GoPay", "/YachTime/..%5CPayment", "/YachTime/..%252fPayment"]) {
    assert.throws(() => client.clubPath(sneaky), /Encoded slashes/, sneaky);
  }
  assert.throws(() => client.clubPath("/YachTime\\..\\Payment/GoPay"), /club's own pages/);
  assert.throws(() => client.clubPath("https://evil.com/YachTime"), /Only yoman\.co\.il/);
});

test("summarizeHtml lists form fields without their values", () => {
  const out = client.summarizeHtml(`<p>hi</p><input id="tb_Mobile" type="text" value="0500000000"><input type="hidden" name="tkn" value="secret-token">`);
  assert.match(out, /- input tb_Mobile/);
  assert.match(out, /- input tkn/);
  assert.doesNotMatch(out, /0500000000|secret-token/);
});

test("ALLOWED_EMAILS also applies to the login-code tool", async () => {
  process.env.ALLOWED_EMAILS = "Member@Example.com";
  try {
    assert.equal(client.isAllowedEmail(" member@example.com "), true);
    await assert.rejects(client.requestLoginCode("other@example.com"), /not authorized/);
  } finally {
    delete process.env.ALLOWED_EMAILS;
  }
});

test("isAllowedRedirectUri allows https and localhost only", () => {
  assert.equal(oauth.isAllowedRedirectUri("https://oauth-redirect.googleusercontent.com/r/abc"), true);
  assert.equal(oauth.isAllowedRedirectUri("http://localhost:8080/cb"), true);
  assert.equal(oauth.isAllowedRedirectUri("http://127.0.0.1:9999/cb"), true);
  assert.equal(oauth.isAllowedRedirectUri("http://evil.com/cb"), false);
  assert.equal(oauth.isAllowedRedirectUri("javascript:alert(1)"), false);
});

test("parsePrivateSlots and parseBookingsHtml extract IDs and boat times", () => {
  const slotHtml = `<button onclick="updateTime(420,'resAAAA111', 'שחף', '',false); return false;">07:00</button>`;
  assert.deepEqual(api.parsePrivateSlots(slotHtml), [
    { time: "07:00", timeMinutes: 420, resourceId: "resAAAA111", boat: "שחף" },
  ]);

  const bookingHtml = `<div class="clearfix eventItem"><a href="/YachTime/Event/00000000-0000-4000-8000-000000000001">01.01 הפלגה פרטית</a></div>`;
  assert.deepEqual(api.parseBookingsHtml(bookingHtml), [
    { bookingId: "00000000-0000-4000-8000-000000000001", summary: "01.01 הפלגה פרטית" },
  ]);

  const payHtml = `
    <div class="paymentItem" tati="itemAAAA11" typeID="1" paymentType="2" eventCount="1" ecID="ec123" pTotal="0" pBefore="0" pVat="0" title="הפלגה פרטית">
      <span><i class="fa fa-check-square"></i></span>
    </div>
    <div class="paymentItem" tati="itemBBBB22" ecID="ec456" pTotal="250" title="חבילה"><span><i class="fa fa-square"></i></span></div>`;
  const { checked, all } = api.parsePaymentItems(payHtml);
  assert.deepEqual(all.map((it) => it.ecID), ["ec123", "ec456"]);
  assert.deepEqual(checked, [
    {
      itemID: "itemAAAA11",
      typeID: "1",
      paymentType: "2",
      eventCount: "1",
      priceBefore: 0,
      priceVat: 0,
      priceTotal: 0,
      ecID: "ec123",
      title: "הפלגה פרטית",
      itemCount: 1,
      fieldData: "",
      optionID: -1,
    },
  ]);
});

test("OAuth discovery, DCR, and strict client_id validation on /authorize & /token", async () => {
  // Discovery
  {
    const req = makeReq("GET", "/.well-known/oauth-protected-resource");
    const res = makeRes();
    assert.equal(await oauth.handleOAuthRequest(req, res, new URL(req.url, "http://x")), true);
    assert.equal(res.status, 200);
    assert.equal(JSON.parse(res.body).resource, "https://yachtime.example.com/mcp");
  }

  // Unregistered client rejected on /authorize
  {
    const req = makeReq("GET", "/authorize?response_type=code&client_id=fake&redirect_uri=https://evil.com/cb");
    const res = makeRes();
    assert.equal(await oauth.handleOAuthRequest(req, res, new URL(req.url, "http://x")), true);
    assert.equal(res.status, 400);
    assert.match(res.body, /Unknown client/);
  }

  // Register a client
  let registered;
  {
    const body = JSON.stringify({
      client_name: "TestClient",
      redirect_uris: ["https://oauth-redirect.googleusercontent.com/r/test"],
      token_endpoint_auth_method: "client_secret_post",
    });
    const req = makeReq("POST", "/register", { headers: { "content-type": "application/json" }, body });
    const res = makeRes();
    assert.equal(await oauth.handleOAuthRequest(req, res, new URL(req.url, "http://x")), true);
    assert.equal(res.status, 201);
    registered = JSON.parse(res.body);
    assert.ok(registered.client_id.startsWith("yt_"));
    assert.ok(registered.client_secret);
  }

  // Registered client with mismatched redirect_uri rejected
  {
    const req = makeReq("GET", `/authorize?response_type=code&client_id=${registered.client_id}&redirect_uri=https://evil.com/cb`);
    const res = makeRes();
    assert.equal(await oauth.handleOAuthRequest(req, res, new URL(req.url, "http://x")), true);
    assert.equal(res.status, 400);
    assert.match(res.body, /Redirect URI mismatch/);
  }

  // Registered client with valid redirect_uri renders sign-in page
  {
    const req = makeReq("GET", `/authorize?response_type=code&client_id=${registered.client_id}&redirect_uri=https://oauth-redirect.googleusercontent.com/r/test&code_challenge=abc&code_challenge_method=S256`);
    const res = makeRes();
    assert.equal(await oauth.handleOAuthRequest(req, res, new URL(req.url, "http://x")), true);
    assert.equal(res.status, 200);
    assert.match(res.body, /YachTime Sign In/);
  }

  // Token endpoint rejects bad client secret
  {
    const body = new URLSearchParams({
      grant_type: "authorization_code",
      code: "nope",
      client_id: registered.client_id,
      client_secret: "wrong",
    }).toString();
    const req = makeReq("POST", "/token", { headers: { "content-type": "application/x-www-form-urlencoded" }, body });
    const res = makeRes();
    assert.equal(await oauth.handleOAuthRequest(req, res, new URL(req.url, "http://x")), true);
    assert.equal(res.status, 401);
  }
});
