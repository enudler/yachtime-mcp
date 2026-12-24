import { BASE, SITE_GUID, SITE_ID as SITE, get, notSignedInError, post, stripHtml } from "./client.js";

const clean = (html) => stripHtml(html.replace(/<style[\s\S]*?<\/style>/gi, " ").replace(/<script[\s\S]*?<\/script>/gi, " "));
const attr = (tag, name) => (tag.match(new RegExp(`\\s${name}="([^"]*)"`, "i")) || [])[1];
const inputVal = (html, id) => {
  const m = html.match(new RegExp(`<input[^>]*\\bid="${id}"[^>]*>`, "i"));
  return m ? (m[0].match(/\bvalue="([^"]*)"/i)?.[1] ?? "") : "";
};

// The list reads answer with HTML fragments, so a whole document or a body that is not markup, with nothing
// to parse, is some other answer.
const isNotFragment = (body) => /<html[\s>]/i.test(body) || !body.trim().startsWith("<");
const unexpectedPage = (what) => new Error(`YachTime answered with an unexpected page, so ${what} could not be read`);

export async function listServices() {
  const r = await post(`/${SITE_GUID}/getServices`, {
    siteOrAccountID: SITE_GUID, presetServiceID: "", contactID: "", tagID: "", enableLocations: false,
    orderGroupID: "", recommendedServiceID: "", selectedResource: "", preScheduleTKN: "", bookinRange: "",
    servicesResourceID: "", lowPriorityServices: "",
  });
  const services = [...r.text.matchAll(/<a id="s-titleRef"[^>]*>/g)].map(([t]) => ({
    serviceId: attr(t, "tati"),
    title: attr(t, "s-title")?.trim(),
    durationMinutes: Number(attr(t, "s-duration")),
    price: Number(attr(t, "prc")),
  }));
  if (!services.length && isNotFragment(r.text)) throw unexpectedPage("the services");
  return services;
}

const pad = (n) => String(n).padStart(2, "0");
const DAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
export function siteDate(isoDate) {
  const mMatch = /^(\d{4})-(\d{2})-(\d{2})$/.exec(isoDate);
  if (!mMatch) throw new Error(`Invalid date "${isoDate}" (expected YYYY-MM-DD)`);
  const [, ys, ms, ds] = mMatch;
  const y = Number(ys), m = Number(ms), d = Number(ds);
  const dt = new Date(Date.UTC(y, m - 1, d));
  if (dt.getUTCFullYear() !== y || dt.getUTCMonth() !== m - 1 || dt.getUTCDate() !== d) {
    throw new Error(`Invalid calendar date "${isoDate}"`);
  }
  return `${DAYS[dt.getUTCDay()]}, ${pad(d)} ${MONTHS[m - 1]} ${y} 00:00:00`;
}

export function parsePrivateSlots(html) {
  const slots = [];
  const re = /updateTime\(\s*(\d+)\s*,\s*'([^']+)'\s*,\s*'([^']*)'/g;
  for (const m of html.matchAll(re)) {
    const timeMinutes = Number(m[1]);
    const hh = pad(Math.floor(timeMinutes / 60));
    const mm = pad(timeMinutes % 60);
    slots.push({ time: `${hh}:${mm}`, timeMinutes, resourceId: m[2], boat: m[3] });
  }
  return slots;
}

/**
 * Availability for a service starting at isoDate (YYYY-MM-DD). The site returns the first date >= isoDate
 * that has openings, plus other dates with openings in that month.
 */
export async function listAvailability(serviceId, isoDate) {
  const dt = siteDate(isoDate);
  const r = await post(`/${SITE_GUID}/GetTimeSelection`, {
    siteID: SITE_GUID, dt, services: [serviceId], displayType: 1, specifiedDT: false, hasGooglePixEvent: false,
    isFirstLoad: false, contactID: "", duration: -1, isCalClick: false, isPrevClick: false, locationID: -1,
    packContactID: "", orderGroupID: "", requestedResource: "", mainResourceGroup: -1, preScheduleTKN: "",
    bookinRange: "", overrideRequestedResources: false, isMDSStartDateSearch: true, connectedApps: "[]",
    MDEndResourceID: "", MDEndDate: dt, startDateMin: 0, underLayerID: "", trimLevelID: "",
    resourceGroupTitle: "", useRGPOnly: false,
  });
  const html = r.text;
  const shownRaw = (html.match(/id="timePVsDate" value="([^"]*)"/) || [])[1];
  const us = /^(\d\d)\/(\d\d)\/(\d{4})/.exec(shownRaw ?? "");
  const shownDate = us ? `${us[3]}-${us[1]}-${us[2]}` : shownRaw;
  const otherDates = [...new Set([...html.matchAll(/dayClick\('(\d\d)\/(\d\d)\/(\d{4})'/g)].map((m) => `${m[3]}-${m[1]}-${m[2]}`))].sort();
  const noSlots = /id="noSlots"/.test(html);
  const endIdx = html.indexOf('id="hMultiserviceEnabled"');
  const region = endIdx > 0 ? html.slice(0, endIdx) : html;
  const events = region.split('<div class="clearfix eventItem"').slice(1).map((block) => ({
    eventId: (block.match(/\btati="([^"]+)"/) || [])[1],
    eventTypeId: (block.match(/selectEvent\('[^']+',\s*'(\d+)'/) || [])[1],
    serviceId,
    text: clean(block.slice(block.indexOf(">") + 1)).replace(/\s*בחר\s*/, " ").replace(/\s*כמה קופונים[\s\S]*$/, "").replace(/<input[\s\S]*$/, "").trim(),
  }));
  const slots = parsePrivateSlots(region).map((slot) => ({ date: shownDate, ...slot }));
  if (!events.length && !slots.length && !noSlots && !/id="timePVsDate"/.test(html)) throw unexpectedPage("the availability");
  return {
    serviceId,
    requestedDate: isoDate,
    noSlots,
    datesWithOpenings: otherDates,
    shownDate,
    events,
    slots,
    rawTextIfNoEvents: events.length || slots.length || noSlots ? undefined : clean(html).slice(0, 3000),
  };
}

export function parseBookingsHtml(html) {
  const items = [];
  const blocks = html.split('<div class="clearfix eventItem">').slice(1);
  for (const block of blocks) {
    const bookingId = (block.match(/\/Event\/([0-9a-f-]+)/i) || [])[1] ?? null;
    const text = clean(block);
    items.push({ bookingId, summary: text });
  }
  return items;
}

/** What the site writes in a month without bookings. */
const NO_BOOKINGS = "לא נמצאו פגישות";

/**
 * One month's list as the site sent it. A list has bookings or says there are none; anything else throws,
 * so a failure never reads as "no bookings".
 */
async function readBookings(year, month) {
  const r = await post(`/${SITE}/getContactEvents`, { siteID: SITE, ctati: "", year, month });
  let json;
  try {
    json = JSON.parse(r.text);
  } catch {}
  if (json?.goLogin !== undefined) throw notSignedInError();
  if (r.status !== 200) throw new Error(`Could not read the bookings list (HTTP ${r.status})`);
  const bookings = parseBookingsHtml(r.text);
  if (!bookings.length && !clean(r.text).includes(NO_BOOKINGS)) throw new Error("Could not read the bookings list");
  return { html: r.text, bookings };
}

/** My bookings for a month. month is 1-12 */
export async function myBookings(year, month) {
  const { html, bookings } = await readBookings(year, month);
  return { year, month, bookings, rawText: bookings.length ? undefined : clean(html) };
}

const CANCEL_LOOKAHEAD_MONTHS = 3;

/** The club's calendar month: the server's own zone and UTC are behind it just after midnight on the 1st. */
function israelMonth(now) {
  const parts = new Intl.DateTimeFormat("en-US", { timeZone: "Asia/Jerusalem", year: "numeric", month: "numeric" }).formatToParts(now);
  const value = (type) => Number(parts.find((p) => p.type === type).value);
  return { year: value("year"), month: value("month") };
}

/**
 * The site lists bookings per month and a cancel has only an id, so this looks in the given month (if any),
 * then in this month and the next two. bookings is the whole list of the month the booking was found in.
 */
export async function findBooking(bookingId, { year, month } = {}, now = new Date()) {
  if ((year === undefined) !== (month === undefined)) throw new Error("Give both year and month, or neither.");
  const current = israelMonth(now);
  const months = new Map();
  const add = (y, m) => months.set(`${y}-${pad(m)}`, { year: y, month: m });
  if (year !== undefined) add(year, month);
  for (let i = 0; i < CANCEL_LOOKAHEAD_MONTHS; i++) {
    const m = current.month - 1 + i;
    add(current.year + Math.floor(m / 12), (m % 12) + 1);
  }
  for (const searched of months.values()) {
    const { bookings } = await readBookings(searched.year, searched.month);
    const booking = bookings.find((b) => b.bookingId?.toLowerCase() === bookingId.toLowerCase());
    if (booking) return { ...searched, booking, bookings };
  }
  throw new Error(
    `No booking with this id in ${[...months.keys()].join(", ")}. ` +
      "For a booking in another month, pass year and month (the sailing's date, as used with yachtime_my_bookings).",
  );
}

const signedOut = (message) => Object.assign(new Error(message), { notLoggedIn: true });

/** Whether a list that could be read shows the booking is gone. */
function goneFrom(after, before, bookingId) {
  return (
    // Searched in the raw answer, so a markup change that defeats the parser cannot look like "gone".
    !after.html.toLowerCase().includes(bookingId.toLowerCase()) &&
    // The member's other bookings must not vanish with it.
    (before.bookings.length <= 1 || after.bookings.length > 0)
  );
}

/**
 * Cancel a booking by its bookingId (from yachtime_my_bookings). The site's reply to the cancel does not say
 * reliably whether it worked, so only a fresh list without the booking counts. The cancel is sent once.
 */
export async function cancelBooking(bookingId, { year, month } = {}) {
  if (!/^[0-9a-f-]+$/i.test(bookingId)) throw new Error("Invalid bookingId format");
  // Also proves the booking was listed, so its absence afterwards means something.
  const before = await findBooking(bookingId, { year, month });

  let reply;
  try {
    const r = await post(`/${SITE_GUID}/Event/${bookingId}/CancelEvent`, { siteID: SITE_GUID, ecID: bookingId });
    reply = JSON.parse(r.text);
  } catch (e) {
    // A timeout, network error or non-JSON reply decides nothing: the list does.
    if (e.notLoggedIn) reply = { goLogin: true };
  }
  if (reply?.goLogin !== undefined) {
    throw signedOut("Not signed in, so the cancel is not confirmed. Sign in again, then check yachtime_my_bookings.");
  }

  let after;
  try {
    after = await readBookings(before.year, before.month);
  } catch (e) {
    if (e.notLoggedIn) {
      throw signedOut("Signed out after the cancel was sent, so it may have worked. Sign in again, then check yachtime_my_bookings.");
    }
  }
  if (after && goneFrom(after, before, bookingId)) return { cancelled: true, bookingId };
  return {
    cancelled: null,
    outcomeUnknown: true,
    bookingId,
    ...(reply?.error !== undefined ? { siteMessage: stripHtml(String(reply.error)) } : {}),
    message: "YachTime did not confirm it, so the booking may or may not be cancelled. Check yachtime_my_bookings before trying again.",
  };
}

export function parsePaymentItems(html) {
  const all = [];
  const checked = [];
  const re = /<[^>]*\bclass="[^"]*\bpaymentItem\b[^"]*"[^>]*>/gi;
  const matches = [...html.matchAll(re)];
  for (let i = 0; i < matches.length; i++) {
    const m = matches[i];
    const tag = m[0];
    const nextStart = matches[i + 1]?.index ?? Math.min(html.length, m.index + 2000);
    const block = html.slice(m.index, nextStart);
    const tati = attr(tag, "tati");
    if (!tati) continue;
    const item = {
      itemID: tati,
      typeID: attr(tag, "typeID") ?? "",
      paymentType: attr(tag, "paymentType") ?? "",
      eventCount: attr(tag, "eventCount") ?? "1",
      priceBefore: parseFloat(attr(tag, "pBefore") ?? "0") || 0,
      priceVat: parseFloat(attr(tag, "pVat") ?? "0") || 0,
      priceTotal: parseFloat(attr(tag, "pTotal") ?? "0") || 0,
      ecID: attr(tag, "ecID") ?? "",
      title: attr(tag, "title") ?? "",
      itemCount: 1,
      fieldData: "",
      optionID: -1,
    };
    all.push(item);
    // Only the item's own box counts: the last block runs on past the list, into whatever follows it.
    if (block.match(/fa-(check-)?square/)?.[1]) checked.push(item);
  }
  return { checked, all };
}

/** For a step that may have gone through: a timeout, 5xx or non-JSON reply gives null rather than an error. */
async function postUnclear(urlPath, form) {
  const r = await post(urlPath, form).catch((e) => {
    if (e.notLoggedIn) throw e;
    return null;
  });
  try {
    if (r) return JSON.parse(r.text);
  } catch {}
  return null;
}

const outcomeUnknown = (extra) => ({
  booked: null,
  outcomeUnknown: true,
  bookingId: null,
  orderId: null,
  ...extra,
  message: "YachTime gave no clear answer, so the sailing may or may not be booked. Check yachtime_my_bookings before trying again.",
});

async function releasePendingEvents(ecIds) {
  const ids = ecIds.filter(Boolean);
  if (!ids.length) return;
  try {
    await post("/Sum/RemoveEvents", { siteID: SITE_GUID, eventsContacts: ids });
  } catch {
    // best-effort hold release
  }
}

/**
 * Book either:
 *  - a scheduled group event: { serviceId, eventId, eventTypeId?, comments? }
 *  - a private boat slot:     { serviceId, date, timeMinutes, resourceId, comments? }
 *
 * When YachTime returns a pending order (`{ order }` instead of `{ cid }`), this loads `/Sum/<order>`
 * and submits `/Payment/GoPay` with the items the summary page has ticked, which finalizes
 * zero-price / club-pack bookings. A refusal releases the held slot; a booking or pay step with no clear answer
 * does not, and is reported as unknown, because the booking may have gone through.
 */
export async function bookSailing({ serviceId, date, eventId = "", eventTypeId = "10", timeMinutes = -1, resourceId = "", comments = "" }) {
  if (!eventId && (!date || timeMinutes < 0 || !resourceId)) {
    throw new Error("Provide either eventId (for a scheduled event) or date + timeMinutes + resourceId (for a private boat slot).");
  }
  // Fetch member's prefilled contact fields from the booking form
  const fieldsRes = await post(`/${SITE_GUID}/GetSiteBookingFields`, {
    siteID: SITE_GUID,
    eventType: eventTypeId,
    contactID: "",
    services: [serviceId],
    eventID: eventId,
    preScheduleTKN: "",
  });
  const cName = inputVal(fieldsRes.text, "tb_Name");
  const cMobile = inputVal(fieldsRes.text, "tb_Mobile");
  const cEmail = inputVal(fieldsRes.text, "tb_Email");
  if (!cName || !cEmail) {
    throw new Error("Could not read member profile fields from YachTime booking form.");
  }

  const dt = date && !eventId ? siteDate(date) : "";
  const res = await postUnclear(`/${SITE_GUID}/BookEvent`, {
    siteID: SITE_GUID,
    dt,
    time: eventId ? -1 : timeMinutes,
    _resource: eventId ? "" : resourceId,
    _services: [serviceId],
    cName,
    cMobile,
    cPhone: "",
    cEmail,
    cAddress: "",
    cNID: "",
    cComments: comments,
    eventTati: eventId,
    xFields: "[]",
    rememberMe: false,
    UTMsrc: "",
    UTMcamp: "",
    UTMmedium: "",
    additionalSlots: "",
    loggedInContactID: "",
    duration: -1,
    preSchedulingToken: "",
    packContactID: "",
    orderGroupID: "",
    selectedTimeExternalInfo: "",
    couponsCount: -1,
    bookingRangeToken: "",
    locationID: -1,
    keepDefaultView: false,
    timeRangeDisplay: "",
    timeRangeDisplayStartTime: -1,
    timeRangeDisplayEndTime: -1,
    bookitURLTag: "",
    bookitURLData: "",
    utmData: "{}",
    endDT: "",
    endtime: -1,
    connectedApps: "[]",
    otpTKN: "",
    lowPriorityServices: [],
    forcedTimeMarginBefore: -1,
    forcedTimeMarginAfter: -1,
  });

  if (!res) return outcomeUnknown();
  if (res.Errors?.length) throw new Error(res.Errors.map((e) => stripHtml(String(e))).join("; "));
  if (res.error) throw new Error(stripHtml(String(res.error)));

  // Direct confirmation without summary/payment step
  if (res.cid) {
    return { booked: true, bookingId: res.cid, orderId: null, response: res };
  }

  if (res.order) {
    const orderId = String(res.order);
    const summaryUrl = `${BASE}/${SITE_GUID}/Sum/${orderId}`;
    let ecIds = [];
    try {
      let sumRes;
      try {
        sumRes = await get(`/${SITE_GUID}/Sum/${orderId}`);
      } catch (e) {
        throw new Error(`Could not load order ${orderId}, so nothing was booked; the slot may stay held for a while (${summaryUrl}). ${e.message}`);
      }
      const { checked: items, all } = parsePaymentItems(sumRes.text);
      ecIds = all.map((it) => it.ecID);
      if (!items.length) throw new Error("The order summary has no item selected for payment; nothing was booked.");
      const payRes = await postUnclear("/Payment/GoPay", {
        targetItems: JSON.stringify(items),
        siteID: SITE_GUID,
        name: inputVal(sumRes.text, "tb_Name") || cName,
        mobile: inputVal(sumRes.text, "tb_Mobile") || cMobile,
        phone: "",
        email: inputVal(sumRes.text, "tb_Email") || cEmail,
        address: "",
        nid: "",
        comments,
        orderID: orderId,
        packsSuggested: false,
        contactID: inputVal(sumRes.text, "tati"),
        additionalSlots: 0,
        preScheduleTKN: inputVal(sumRes.text, "hPreScheduleTkn"),
      });
      if (!payRes) return outcomeUnknown({ orderId, summaryUrl });
      if (payRes.goLogin !== undefined) throw new Error("YachTime session expired during checkout — please re-authenticate.");
      if (payRes.error !== undefined) throw new Error(stripHtml(String(payRes.error)));
      if (payRes.requiredPacks) {
        throw new Error(stripHtml(String(payRes.requiredPacks.description ?? "A club package is required for this booking.")));
      }

      if (payRes.success) {
        const successUrl = String(payRes.success);
        return {
          booked: true,
          bookingId: (successUrl.match(/\/Event\/([0-9a-f-]+)/i) || [])[1] ?? null,
          orderId,
          confirmationUrl: new URL(successUrl, BASE).toString(),
        };
      }
      // The slot stays held from here on: the member finishes on the site.
      if (payRes.paymentURL !== undefined) {
        return { booked: false, pending: true, paymentRequired: true, bookingId: null, orderId, paymentUrl: payRes.paymentURL, summaryUrl };
      }
      if (payRes.recommendedPacks !== undefined) {
        return {
          booked: false,
          pending: true,
          bookingId: null,
          orderId,
          message: stripHtml(String(payRes.recommendedPacks?.description ?? "A club package is recommended for this booking.")),
          summaryUrl,
        };
      }
      return { booked: false, pending: true, bookingId: null, orderId, summaryUrl, response: payRes };
    } catch (e) {
      await releasePendingEvents(ecIds);
      throw e;
    }
  }

  return outcomeUnknown({ response: res });
}
