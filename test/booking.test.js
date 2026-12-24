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
const { confirmed, bookingPreview, cancelPreview, createServer } = await import("../src/server.js");
const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
const { InMemoryTransport } = await import("@modelcontextprotocol/sdk/inMemory.js");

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

const EMPTY_MONTH = `<div class="alert alert-warning" style="font-size: medium;"> לא נמצאו פגישות בפברואר 2020 </div>`;
// Replies that are neither a list of bookings nor the site saying there are none.
const NOT_A_LIST = ["Service Unavailable", "OK", `{"success":fal`, "<div>An error occurred</div>"];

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
      return months.length === 2 ? `<div class="clearfix eventItem"><a href="/YachTime/Event/${id}">07.01 Private sail Seagull</a></div>` : EMPTY_MONTH;
    },
  });
  assert.deepEqual(await cancelPreview({ bookingId: id.toUpperCase() }), { action: "cancel", bookingId: id.toUpperCase(), booking: "07.01 Private sail Seagull" });
  assert.equal(months.length, 2);

  fakeSite({ getContactEvents: EMPTY_MONTH });
  await assert.rejects(cancelPreview({ bookingId: "00000000-0000-4000-8000-00000000dead" }), /No booking with this id/);
});

const timedOut = () => { throw new DOMException("The operation timed out", "TimeoutError"); };
const status = (code, body) => () => new Response(body, { status: code });

test("a bookings list that cannot be read is an error, never an empty month", async () => {
  const failures = [
    status(500, EMPTY_MONTH), status(500, `{"success":false}`), {}, { success: false }, "", "<div>שגיאה</div>", timedOut,
    ...NOT_A_LIST,
  ];
  for (const reply of failures) {
    fakeSite({ getContactEvents: reply });
    await assert.rejects(api.myBookings(2027, 1), undefined, String(JSON.stringify(reply) ?? reply));
  }
  fakeSite({ getContactEvents: { goLogin: true } });
  await assert.rejects(api.myBookings(2027, 1), { notLoggedIn: true });

  fakeSite({ getContactEvents: EMPTY_MONTH });
  assert.deepEqual((await api.myBookings(2027, 1)).bookings, []);
});

const BOOKING = "00000000-0000-4000-8000-000000000001";
const OTHER = "00000000-0000-4000-8000-000000000009";
const row = (id, label = "07.01 Private sail Seagull") => `<div class="clearfix eventItem"><a href="/YachTime/Event/${id}">${label}</a></div>`;
const askedMonth = (init) => {
  const form = new URLSearchParams(init.body);
  return `${form.get("year")}-${form.get("month").padStart(2, "0")}`;
};
/** A bookings list with rows only in the months given; records the months asked for. */
function listSite(byMonth = {}) {
  const asked = [];
  const calls = fakeSite({
    getContactEvents: (init) => {
      asked.push(askedMonth(init));
      return byMonth[asked.at(-1)] ?? EMPTY_MONTH;
    },
  });
  return { asked, calls };
}
const search = (now, opts) => api.findBooking(BOOKING, opts, new Date(now));

test("the search starts from the month in Israel, winter and summer", async () => {
  for (const [now, months] of [
    ["2026-12-31T22:30:00Z", ["2027-01", "2027-02", "2027-03"]],
    ["2027-06-30T21:30:00Z", ["2027-07", "2027-08", "2027-09"]],
    ["2027-06-30T20:30:00Z", ["2027-06", "2027-07", "2027-08"]],
    ["2027-11-15T12:00:00Z", ["2027-11", "2027-12", "2028-01"]],
  ]) {
    const { asked } = listSite();
    await assert.rejects(search(now), /No booking with this id/);
    assert.deepEqual(asked, months, now);
  }
});

test("a booking further ahead is found with year and month, which are looked at first", async () => {
  const now = "2027-01-10T12:00:00Z";
  let site = listSite({ "2027-04": row(BOOKING) });
  await assert.rejects(search(now), /No booking with this id in 2027-01, 2027-02, 2027-03\..*year and month/);

  site = listSite({ "2027-04": row(BOOKING) });
  const found = await search(now, { year: 2027, month: 4 });
  assert.deepEqual([found.year, found.month, found.booking.bookingId], [2027, 4, BOOKING]);
  assert.deepEqual(site.asked, ["2027-04"]);

  site = listSite();
  await assert.rejects(search(now, { year: 2027, month: 2 }), /2027-02, 2027-01, 2027-03\./);
  assert.deepEqual(site.asked, ["2027-02", "2027-01", "2027-03"], "read once");

  site = listSite({ "2027-03": row(BOOKING) });
  assert.equal((await search(now, { year: 2027, month: 8 })).month, 3, "a wrong month falls through");
  assert.deepEqual(site.asked, ["2027-08", "2027-01", "2027-02", "2027-03"]);
});

test("year without month, or month without year, is refused before any request", async () => {
  for (const opts of [{ year: 2027 }, { month: 4 }]) {
    const { calls } = listSite();
    await assert.rejects(api.findBooking(BOOKING, opts), /both year and month/);
    assert.equal(calls.length, 0);
  }
});

/** The list answers `before` until the cancel is sent and `after` from then on. */
function cancelSite({ before = row(BOOKING), reply = {}, after = before } = {}) {
  const asked = [];
  let cancels = 0;
  const calls = fakeSite({
    CancelEvent: (init) => {
      cancels++;
      return typeof reply === "function" ? reply(init) : reply;
    },
    getContactEvents: (init) => {
      asked.push(askedMonth(init));
      const body = cancels ? after : before;
      return typeof body === "function" ? body(init) : body;
    },
  });
  return { asked, calls, cancels: () => cancels };
}
/** Runs a cancel against the site and checks the request went out exactly once. */
async function cancelOnce(routes) {
  const site = cancelSite(routes);
  try {
    return await api.cancelBooking(BOOKING);
  } finally {
    assert.equal(site.cancels(), 1, "CancelEvent is sent once");
  }
}
const assertUnknown = (result, note) => {
  assert.deepEqual([result.cancelled, result.outcomeUnknown, result.bookingId], [null, true, BOOKING], note);
  assert.match(result.message, /yachtime_my_bookings/);
};
const GONE = EMPTY_MONTH;
const UNCLEAR = [{ success: false }, {}, status(500, `{"success":true}`), "<html>oops</html>", timedOut, { error: "<b>no</b>" }];

test("a booking still listed is never reported as cancelled, whatever the cancel replied", async () => {
  for (const [i, reply] of UNCLEAR.entries()) assertUnknown(await cancelOnce({ reply }), `reply ${i}`);
  assert.equal((await cancelOnce({ reply: { error: "<b>too late</b>" } })).siteMessage, "too late");
  assert.ok(!("siteMessage" in (await cancelOnce({ reply: {} }))));
  await assert.rejects(cancelOnce({ reply: { goLogin: true } }), { notLoggedIn: true, message: /not confirmed.*yachtime_my_bookings/ });
  await assert.rejects(cancelOnce({ reply: status(401, ""), after: GONE }), { notLoggedIn: true, message: /not confirmed/ });
});

test("a fresh list without the booking means cancelled, whatever the cancel replied", async () => {
  for (const reply of UNCLEAR) assert.deepEqual(await cancelOnce({ reply, after: GONE }), { cancelled: true, bookingId: BOOKING });
});

test("a list that cannot be trusted after the cancel leaves the outcome unknown", async () => {
  const unreadable = [
    status(500, GONE), {}, "", "  \n", `<!DOCTYPE html><p>none</p>`, `<html><body>none</body></html>`, "<div>שגיאה</div>",
    row(OTHER) + `<div data-event="${BOOKING.toUpperCase()}">new markup</div>`, timedOut,
    ...NOT_A_LIST,
  ];
  for (const [i, after] of unreadable.entries()) assertUnknown(await cancelOnce({ after }), `list ${i}`);
  assertUnknown(await cancelOnce({ reply: timedOut, after: timedOut }));
});

test("the other bookings must still be listed for the cancelled one to count as gone", async () => {
  const two = row(BOOKING) + row(OTHER);
  assertUnknown(await cancelOnce({ before: two, after: GONE }));
  assert.equal((await cancelOnce({ before: two, after: row(OTHER) })).cancelled, true);
});

test("signed out when reading the list back is reported as signed out", async () => {
  for (const after of [{ goLogin: true }, status(401, "")]) {
    await assert.rejects(cancelOnce({ after }), { notLoggedIn: true, message: /may have worked.*yachtime_my_bookings/ });
  }
});

test("no cancel is sent for an unlisted booking, an unreadable list or a bad id", async () => {
  for (const before of [GONE, {}, { goLogin: true }, status(500, GONE), timedOut]) {
    const site = cancelSite({ before });
    await assert.rejects(api.cancelBooking(BOOKING));
    assert.equal(site.cancels(), 0);
  }
  const site = cancelSite();
  await assert.rejects(api.cancelBooking("../x"), /Invalid bookingId/);
  assert.equal(site.calls.length, 0);
});

test("a cancel further ahead reads that month again", async () => {
  const site = cancelSite({ after: GONE });
  assert.equal((await api.cancelBooking(BOOKING, { year: 2099, month: 4 })).cancelled, true);
  assert.deepEqual(site.asked, ["2099-04", "2099-04"]);
});

test("the first cancel call only previews, and the code is tied to the month given", async () => {
  process.env.YACHTIME_ALLOW_BOOKING = "1";
  const run = (args) =>
    confirmed("yachtime_cancel_booking", args, cancelPreview, ({ bookingId, year, month }) => api.cancelBooking(bookingId, { year, month }));
  const args = { bookingId: BOOKING, year: 2099, month: 4 };
  const site = cancelSite({ after: GONE });

  const first = await run(args);
  assert.deepEqual(first.preview, { action: "cancel", bookingId: BOOKING, booking: "07.01 Private sail Seagull" });
  await assert.rejects(run({ ...args, month: 5, confirmation: first.confirmation }), /different arguments/);
  assert.equal(site.cancels(), 0);

  const second = await run(args);
  assert.equal((await run({ ...args, confirmation: second.confirmation })).cancelled, true);
  assert.equal(site.cancels(), 1);
});

test("the cancel tool forwards year and month to the search and the cancel", async (t) => {
  process.env.YACHTIME_ALLOW_BOOKING = "1";
  const server = createServer();
  const client = new Client({ name: "test", version: "1" });
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await server.connect(serverSide);
  await client.connect(clientSide);
  t.after(() => client.close());
  const call = async (args) => {
    const result = await client.callTool({ name: "yachtime_cancel_booking", arguments: args });
    assert.ok(!result.isError, result.content[0].text);
    return JSON.parse(result.content[0].text);
  };

  const site = cancelSite({ after: GONE });
  const args = { bookingId: BOOKING, year: 2099, month: 4 };
  const { confirmation } = await call(args);
  assert.equal((await call({ ...args, confirmation })).cancelled, true);
  assert.equal(site.cancels(), 1);
  // Preview, the look before the cancel, and the read after it.
  assert.deepEqual(site.asked, ["2099-04", "2099-04", "2099-04"]);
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
  fakeSite({ getContactEvents: () => (++months === 1 ? EMPTY_MONTH : new Response("", { status: 503 })) });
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
    () => bookingPreview(slot),
  ]) {
    await assert.rejects(read(), /unexpected page/);
  }
  for (const read of [() => api.myBookings(2027, 1), () => cancelPreview({ bookingId: someId })]) {
    await assert.rejects(read(), /Could not read the bookings list/);
  }

  fakeSite({ GetTimeSelection: "<div>none</div>" });
  await assert.rejects(api.listAvailability("svc1", "2027-01-07"), /unexpected page/);
});

test("a real empty answer is still empty", async () => {
  fakeSite({ getServices: "<div>none</div>", getContactEvents: EMPTY_MONTH });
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
    // A JSON sign-in request is reported as signed out.
    const bookingsError = body.includes("goLogin") ? /Not logged in/ : /Could not read the bookings list/;
    await assert.rejects(api.myBookings(2027, 1), bookingsError, JSON.stringify(body));
  }
});

test("an empty month that starts with a style block stays an empty list", async () => {
  fakeSite({ getContactEvents: `<style>.eventItem { margin: 0 }</style>\n${EMPTY_MONTH}` });
  assert.deepEqual((await api.myBookings(2027, 1)).bookings, []);
});
