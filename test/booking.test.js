import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "yachtime-test-"));
process.env.YACHTIME_STATE_DIR = tmpDir;
test.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

const api = await import("../src/api.js");
const { confirmed } = await import("../src/server.js");

const FIELDS = `<input id="tb_Name" value="Test Member"><input id="tb_Email" value="member@example.com"><input id="tb_Mobile" value="">`;
const item = (ecID, ticked) =>
  `<div class="paymentItem" tati="item-${ecID}" ecID="${ecID}" pTotal="0"><i class="fa ${ticked ? "fa-check-square" : "fa-square"}"></i></div>`;

/** Stands in for the booking site: routes maps a path fragment to a response body or a function that throws. */
function fakeSite(routes) {
  const calls = [];
  globalThis.fetch = async (url, init) => {
    const { pathname } = new URL(url);
    calls.push(pathname);
    const key = Object.keys(routes).find((k) => pathname.includes(k));
    if (!key) throw new Error(`unexpected request to ${pathname}`);
    const body = typeof routes[key] === "function" ? routes[key](init) : routes[key];
    return new Response(typeof body === "string" ? body : JSON.stringify(body), { headers: { "content-type": "text/html" } });
  };
  return calls;
}

const slot = { serviceId: "svc1", date: "2027-01-07", timeMinutes: 420, resourceId: "boat1" };

test("a club-pack booking pays only the ticked items and returns the booking id", async () => {
  let paid;
  const calls = fakeSite({
    GetSiteBookingFields: FIELDS,
    BookEvent: { order: 77 },
    "/Sum/77": item("ec1", true) + item("ec2", false),
    GoPay: (init) => {
      paid = JSON.parse(new URLSearchParams(init.body).get("targetItems"));
      return { success: "/YachTime/Event/00000000-0000-4000-8000-000000000002", noPaymentRequired: true };
    },
  });
  const result = await api.bookSailing(slot);
  assert.equal(result.booked, true);
  assert.equal(result.bookingId, "00000000-0000-4000-8000-000000000002");
  assert.deepEqual(paid.map((it) => it.ecID), ["ec1"]);
  assert.ok(!calls.some((p) => p.includes("RemoveEvents")));
});

test("nothing ticked on the summary: no payment is sent and the hold is released", async () => {
  const calls = fakeSite({ GetSiteBookingFields: FIELDS, BookEvent: { order: 78 }, "/Sum/78": item("ec1", false), RemoveEvents: {} });
  await assert.rejects(api.bookSailing(slot), /no item selected/);
  assert.ok(!calls.some((p) => p.includes("GoPay")));
  assert.ok(calls.some((p) => p.includes("RemoveEvents")));
});

test("a failed or refused payment step releases the hold", async () => {
  for (const goPay of [() => { throw new Error("timeout"); }, { error: "<b>declined</b>" }, { requiredPacks: { description: "pack needed" } }, "<html>oops</html>"]) {
    const calls = fakeSite({ GetSiteBookingFields: FIELDS, BookEvent: { order: 79 }, "/Sum/79": item("ec1", true), GoPay: goPay, RemoveEvents: {} });
    await assert.rejects(api.bookSailing(slot));
    assert.ok(calls.some((p) => p.includes("RemoveEvents")), JSON.stringify(goPay));
  }
});

test("a sailing that needs payment keeps its hold and returns the payment link", async () => {
  const calls = fakeSite({ GetSiteBookingFields: FIELDS, BookEvent: { order: 80 }, "/Sum/80": item("ec1", true), GoPay: { paymentURL: "https://pay.example/1" } });
  const result = await api.bookSailing(slot);
  assert.deepEqual([result.booked, result.paymentRequired, result.paymentUrl], [false, true, "https://pay.example/1"]);
  assert.ok(!calls.some((p) => p.includes("RemoveEvents")));
});

test("booking and cancelling need the switch, then a preview, then its one-time code", async () => {
  const done = [];
  const run = (args, tool = "book") => confirmed(tool, args, async (a) => ({ would: a }), async (a) => (done.push(a), { done: true }));
  const args = { serviceId: "svc1", eventId: "ev1" };

  delete process.env.YACHTIME_ALLOW_BOOKING;
  await assert.rejects(run(args), /turned off/);
  await assert.rejects(run({ ...args, confirmation: "x" }), /turned off/);

  process.env.YACHTIME_ALLOW_BOOKING = "1";
  const first = await run(args);
  assert.equal(first.done, false);
  assert.deepEqual(first.preview, { would: args });
  await assert.rejects(run({ ...args, confirmation: "0000000000000000" }), /unknown or expired/);
  await assert.rejects(run({ ...args, confirmation: first.confirmation }), /unknown or expired/, "a wrong guess spends the code");

  const second = await run(args);
  await assert.rejects(run({ ...args, eventId: "ev2", confirmation: second.confirmation }), /different arguments/);

  const third = await run(args);
  await assert.rejects(run({ ...args, confirmation: third.confirmation }, "cancel"), /different arguments/);

  const stale = await run(args);
  const latest = await run(args);
  await assert.rejects(run({ ...args, confirmation: stale.confirmation }), /unknown or expired/, "only the latest preview counts");

  const fresh = await run(args);
  assert.deepEqual(await run({ ...args, confirmation: fresh.confirmation }), { done: true });
  await assert.rejects(run({ ...args, confirmation: fresh.confirmation }), /unknown or expired/, "single use");
  assert.deepEqual(done, [args]);
  assert.ok(latest.confirmation);

  const realNow = Date.now;
  const expiring = await run(args);
  Date.now = () => realNow() + 11 * 60 * 1000;
  try {
    await assert.rejects(run({ ...args, confirmation: expiring.confirmation }), /unknown or expired/);
  } finally {
    Date.now = realNow;
  }
  assert.equal(done.length, 1);
});
