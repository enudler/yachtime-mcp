import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "yachtime-test-"));
process.env.YACHTIME_STATE_DIR = tmpDir;
test.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

const api = await import("../src/api.js");
const { runWithSession } = await import("../src/client.js");
const { confirmed, bookingPreview, cancelPreview } = await import("../src/server.js");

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
    if (body instanceof Response) return body;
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
    "/Sum/77": item("ec1", true) + item("ec2", false) + `<label><i class="fa fa-check-square"></i> I agree to the terms</label>`,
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
  for (const goPay of [{ error: "<b>declined</b>" }, { requiredPacks: { description: "pack needed" } }]) {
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

test("a pay step with no clear answer is reported as unknown and keeps the hold", async () => {
  const timeout = () => { throw new DOMException("The operation timed out", "TimeoutError"); };
  for (const goPay of [timeout, "<html>oops</html>"]) {
    const calls = fakeSite({ GetSiteBookingFields: FIELDS, BookEvent: { order: 81 }, "/Sum/81": item("ec1", true), GoPay: goPay, RemoveEvents: {} });
    const result = await api.bookSailing(slot);
    assert.deepEqual([result.booked, result.outcomeUnknown, result.orderId], [null, true, "81"]);
    assert.match(result.message, /yachtime_my_bookings/);
    assert.ok(!calls.some((p) => p.includes("RemoveEvents")));
  }
});

test("a booking step with no clear answer is reported as unknown, not as a failure", async () => {
  const timeout = () => { throw new DOMException("The operation timed out", "TimeoutError"); };
  for (const bookEvent of [timeout, "<html>oops</html>", { unexpected: true }]) {
    fakeSite({ GetSiteBookingFields: FIELDS, BookEvent: bookEvent });
    const result = await api.bookSailing(slot);
    assert.deepEqual([result.booked, result.outcomeUnknown], [null, true]);
    assert.match(result.message, /yachtime_my_bookings/);
  }
});

test("a success reply without the no-payment flag still counts as booked", async () => {
  fakeSite({ GetSiteBookingFields: FIELDS, BookEvent: { order: 82 }, "/Sum/82": item("ec1", true), GoPay: { success: "/YachTime/Event/00000000-0000-4000-8000-000000000003" } });
  const result = await api.bookSailing(slot);
  assert.deepEqual([result.booked, result.bookingId], [true, "00000000-0000-4000-8000-000000000003"]);
});

test("an order summary that fails to load names the order and sends no payment", async () => {
  const calls = fakeSite({ GetSiteBookingFields: FIELDS, BookEvent: { order: 83 }, "/Sum/83": () => { throw new Error("socket hang up"); } });
  await assert.rejects(api.bookSailing(slot), /order 83.*may stay held.*Sum\/83/);
  assert.ok(!calls.some((p) => p.includes("GoPay")));
});

const SERVICES = `<a id="s-titleRef" tati="svc1" s-title="Private sail" s-duration="180" prc="250">`;
const OPENINGS = `<input id="timePVsDate" value="01/07/2027">
  <div class="clearfix eventItem" tati="ev1"><a onclick="selectEvent('ev1', '10')">Guided sail 10:00</a></div>
  <button onclick="updateTime(420,'boat1', 'Seagull', '',false)">07:00</button>`;

test("the booking preview shows the boat, date and time, and fails when the sailing is not open", async () => {
  fakeSite({ getServices: SERVICES, GetTimeSelection: OPENINGS });
  const preview = await bookingPreview(slot);
  assert.deepEqual([preview.service, preview.date, preview.time, preview.boat], ["Private sail", "2027-01-07", "07:00", "Seagull"]);
  assert.match((await bookingPreview({ serviceId: "svc1", date: "2027-01-07", eventId: "ev1" })).event, /Guided sail 10:00/);

  await assert.rejects(bookingPreview({ ...slot, resourceId: "boat2" }), /No such open sailing/);
  await assert.rejects(bookingPreview({ ...slot, timeMinutes: 480 }), /No such open sailing/);
  await assert.rejects(bookingPreview({ serviceId: "svc1", date: "2027-01-07", eventId: "ev9" }), /No such open sailing/);
  await assert.rejects(bookingPreview({ ...slot, date: "2027-01-06" }), /No such open sailing/, "the site showed a later day");
  await assert.rejects(bookingPreview({ serviceId: "svc1", eventId: "ev1" }), /date .* is required/);

  fakeSite({ getServices: SERVICES, GetTimeSelection: OPENINGS.replace(/<input[^>]*>/, "") });
  assert.match((await bookingPreview({ serviceId: "svc1", date: "2027-01-07", eventId: "ev1" })).event, /Guided sail/, "events are matched by id alone");
  await assert.rejects(bookingPreview({ ...slot, serviceId: "nope" }), /Unknown serviceId/);
});

test("the cancel preview shows the booking, and fails when the id is not one of the member's bookings", async () => {
  const id = "00000000-0000-4000-8000-000000000001";
  const months = [];
  fakeSite({
    getContactEvents: (init) => {
      months.push(new URLSearchParams(init.body).get("month"));
      return months.length === 2 ? `<div class="clearfix eventItem"><a href="/YachTime/Event/${id}">07.01 Private sail Seagull</a></div>` : "<div>none</div>";
    },
  });
  assert.deepEqual(await cancelPreview({ bookingId: id.toUpperCase() }), { action: "cancel", bookingId: id.toUpperCase(), booking: "07.01 Private sail Seagull" });
  assert.equal(months.length, 2);

  fakeSite({ getContactEvents: "<div>none</div>" });
  await assert.rejects(cancelPreview({ bookingId: "00000000-0000-4000-8000-00000000dead" }), /No booking with this id/);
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

  const member = { cookies: { sid: "1" }, email: "a@example.com" };
  await runWithSession(member, null, async () => {
    const asA = await run(args);
    member.email = "b@example.com";
    await assert.rejects(run({ ...args, confirmation: asA.confirmation }), /another member/, "a code is spent by a sign-in change");
  });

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

const down = (status = 503, body = "") => () => new Response(body, { status });
const notAnswering = /YachTime is not answering \(HTTP 503\)/;
const someId = "00000000-0000-4000-8000-000000000001";

test("an outage is an error, not an empty list or a missing id", async () => {
  fakeSite({ "/": down() });
  for (const read of [
    () => api.listServices(),
    () => api.listAvailability("svc1", "2027-01-07"),
    () => api.myBookings(2027, 1),
    () => bookingPreview(slot),
    () => cancelPreview({ bookingId: someId }),
    () => api.cancelBooking(someId),
  ]) {
    await assert.rejects(read(), notAnswering);
  }

  fakeSite({ getServices: SERVICES, GetTimeSelection: down() });
  await assert.rejects(bookingPreview(slot), notAnswering);

  let months = 0;
  fakeSite({ getContactEvents: () => (++months === 1 ? "<div>none</div>" : new Response("", { status: 503 })) });
  await assert.rejects(cancelPreview({ bookingId: someId }), notAnswering);
  assert.equal(months, 2);

  fakeSite({ getServices: down(404) });
  await assert.rejects(api.listServices(), /YachTime is not answering \(HTTP 404\)/);
  for (const status of [401, 403]) {
    fakeSite({ getServices: down(status) });
    await assert.rejects(api.listServices(), /Not logged in/);
  }
});

test("a 503 at the booking or pay step is unknown and keeps the hold", async () => {
  // The body of a failed reply is not read as a refusal.
  for (const body of ["", JSON.stringify({ error: "declined" })]) {
    fakeSite({ GetSiteBookingFields: FIELDS, BookEvent: down(503, body) });
    const booked = await api.bookSailing(slot);
    assert.deepEqual([booked.booked, booked.outcomeUnknown], [null, true]);

    const calls = fakeSite({ GetSiteBookingFields: FIELDS, BookEvent: { order: 84 }, "/Sum/84": item("ec1", true), GoPay: down(503, body), RemoveEvents: {} });
    const paid = await api.bookSailing(slot);
    assert.deepEqual([paid.booked, paid.outcomeUnknown, paid.orderId], [null, true, "84"]);
    assert.ok(!calls.some((p) => p.includes("RemoveEvents")));
  }
});

test("a 503 before the booking or pay step fails without sending it", async () => {
  let calls = fakeSite({ GetSiteBookingFields: down() });
  await assert.rejects(api.bookSailing(slot), notAnswering);
  assert.ok(!calls.some((p) => p.includes("BookEvent")));

  calls = fakeSite({ GetSiteBookingFields: FIELDS, BookEvent: { order: 85 }, "/Sum/85": down() });
  await assert.rejects(api.bookSailing(slot), /order 85.*HTTP 503/);
  assert.ok(!calls.some((p) => p.includes("GoPay")));
});

test("a 200 that is not the expected page is an error, not an empty list", async () => {
  const page = "<html>oops</html>";
  fakeSite({ getServices: page, GetTimeSelection: page, getContactEvents: page });
  for (const read of [
    () => api.listServices(),
    () => api.listAvailability("svc1", "2027-01-07"),
    () => api.myBookings(2027, 1),
    () => bookingPreview(slot),
    () => cancelPreview({ bookingId: someId }),
  ]) {
    await assert.rejects(read(), /unexpected page/);
  }

  fakeSite({ GetTimeSelection: "<div>none</div>" });
  await assert.rejects(api.listAvailability("svc1", "2027-01-07"), /unexpected page/);
});

test("a real empty answer is still empty", async () => {
  fakeSite({ getServices: "<div>none</div>", getContactEvents: "<div>none</div>" });
  assert.deepEqual(await api.listServices(), []);
  assert.deepEqual((await api.myBookings(2027, 1)).bookings, []);

  fakeSite({ GetTimeSelection: `<input id="timePVsDate" value="01/07/2027">` });
  const open = await api.listAvailability("svc1", "2027-01-07");
  assert.deepEqual([open.events, open.slots], [[], []]);

  fakeSite({ GetTimeSelection: `<div id="noSlots"></div>` });
  assert.equal((await api.listAvailability("svc1", "2027-01-07")).noSlots, true);
});

test("a 200 with an empty, plain text or JSON body is an error, not an empty list", async () => {
  for (const body of ["", "Service Unavailable", JSON.stringify({ goLogin: true })]) {
    fakeSite({ getServices: body, getContactEvents: body });
    await assert.rejects(api.listServices(), /unexpected page/, JSON.stringify(body));
    await assert.rejects(api.myBookings(2027, 1), /unexpected page/, JSON.stringify(body));
  }
});

test("an empty month that starts with a style block stays an empty list", async () => {
  fakeSite({ getContactEvents: "<style>.eventItem { margin: 0 }</style>\n<div>none</div>" });
  assert.deepEqual((await api.myBookings(2027, 1)).bookings, []);
});
