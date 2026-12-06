// Custom travel itinerary requests.
//   Public:  send a request, look it up (reference + email/phone), accept or decline the quote.
//   Manager: list, edit the quote (price + day-by-day itinerary), send it, close the request.
// Accepting creates a private "custom" package from the quote and a normal travel booking on it,
// so invoices, travellers and status all work exactly like every other booking.
const { z } = require("zod");
const { pool, query } = require("../../config/db");
const { HttpError } = require("../../shared/http-error");
const notify = require("../../shared/mail/notify");
const bookings = require("./bookings.controller");

const blank = (v) => (v === "" ? null : v);
const opt = (max) => z.preprocess(blank, z.string().trim().max(max).nullable().optional());
const optDate = z.preprocess(blank, z.iso.date().nullable().optional());
const wrap = (fn) => async (req, res, next) => { try { await fn(req, res); } catch (e) { next(e); } };
const uuid = (v) => z.uuid({ error: "Request not found" }).parse(v);
const today = () => new Date().toISOString().slice(0, 10);
const hhmm = (v) => (v ? String(v).slice(0, 5) : null);
const KINDS = ["flight", "accommodation", "transfer", "meal", "activity", "event", "free_time", "other"];

const COLS = `r.*, r.start_date::text AS start_d, r.end_date::text AS end_d, r.quote_start_date::text AS q_start, r.quote_end_date::text AS q_end, r.quote_valid_until::text AS q_valid`;

async function load(id, { forCustomer = false } = {}) {
  const r = (await query(`SELECT ${COLS}, b.reference AS booking_reference FROM travel_custom_requests r LEFT JOIN travel_bookings b ON b.id = r.booking_id WHERE r.id = $1`, [id])).rows[0];
  if (!r) throw new HttpError(404, "Request not found");
  const items = (await query(`SELECT id, day_number, kind, title, details, start_time FROM travel_custom_quote_items WHERE request_id = $1 ORDER BY day_number, start_time NULLS LAST, sort, id`, [id])).rows;
  const showQuote = !forCustomer || ["quoted", "accepted", "declined"].includes(r.status);
  const out = {
    id: r.id, reference: r.reference, status: r.status, customerType: r.customer_type, contactName: r.contact_name, contactEmail: r.contact_email, contactPhone: r.contact_phone,
    organisation: r.organisation, destination: r.destination, startDate: r.start_d, endDate: r.end_d, flexibleDates: r.flexible_dates, travellers: r.travellers,
    budgetCents: r.budget_cents === null ? null : Number(r.budget_cents), currency: String(r.currency).trim(), purpose: r.purpose, wishes: r.wishes,
    closeReason: r.close_reason, declineReason: r.decline_reason, createdAt: r.created_at, acceptedAt: r.accepted_at, bookingReference: r.booking_reference,
    quote: showQuote && (r.quote_price_cents || r.quote_title) ? {
      title: r.quote_title, summary: r.quote_summary, pricePerTravellerCents: r.quote_price_cents, singleSupplementCents: r.quote_single_supplement_cents,
      startDate: r.q_start, endDate: r.q_end, validUntil: r.q_valid, inclusions: r.quote_inclusions, exclusions: r.quote_exclusions, version: r.quote_version, sentAt: r.quote_sent_at,
      totalCents: r.quote_price_cents ? r.quote_price_cents * r.travellers : null,
      expired: r.status === "quoted" && !!r.q_valid && r.q_valid < today(),
      items: items.map((i) => ({ id: i.id, day: i.day_number, kind: i.kind, title: i.title, details: i.details, startTime: hhmm(i.start_time) })),
    } : null,
  };
  if (!forCustomer) {
    out.managerNotes = r.manager_notes;
    out.packageId = r.package_id; out.bookingId = r.booking_id;
    out.events = (await query(`SELECT e.id, e.action, e.note, e.created_at, a.display_name AS actor FROM travel_custom_request_events e LEFT JOIN auth_accounts a ON a.id = e.actor_account_id WHERE e.request_id = $1 ORDER BY e.created_at, e.id`, [id])).rows
      .map((e) => ({ id: e.id, action: e.action, note: e.note, actorName: e.actor, createdAt: e.created_at }));
  }
  return out;
}
const event = (client, id, actor, action, note) => client.query(`INSERT INTO travel_custom_request_events (request_id, actor_account_id, action, note) VALUES ($1,$2,$3,$4)`, [id, actor ?? null, action, note ?? null]);

// ---- public ------------------------------------------------------------------------------
const createBody = z.object({
  customerType: z.enum(["fan", "group", "organiser"], { error: "Choose the customer type" }),
  contactName: z.string().trim().min(2, "Enter your name").max(120),
  contactEmail: z.preprocess(blank, z.string().trim().toLowerCase().email("Enter a valid email").max(200).nullable().optional()),
  contactPhone: opt(40),
  organisation: opt(160),
  destination: z.string().trim().min(2, "Where would you like to go?").max(200),
  startDate: optDate, endDate: optDate,
  flexibleDates: z.boolean().optional(),
  travellers: z.coerce.number().int().min(1, "How many people are travelling?").max(500),
  budget: z.preprocess((v) => (v === "" || v === null ? undefined : v), z.coerce.number().min(0).max(100000000).optional()),
  currency: z.preprocess((v) => (v === "" ? undefined : v), z.string().trim().toUpperCase().regex(/^[A-Z]{3}$/, "Choose a currency").optional()),
  purpose: opt(200),
  wishes: opt(4000),
});

async function create(req, res) {
  const b = createBody.parse(req.body);
  if (!b.contactEmail && !b.contactPhone) throw new HttpError(400, "Enter an email or a phone number so we can reach you");
  if (b.customerType !== "fan" && !b.organisation) throw new HttpError(400, "Enter the group or organisation name");
  if (b.startDate && b.endDate && b.endDate < b.startDate) throw new HttpError(400, "The trip can't end before it starts");
  if (b.startDate && b.startDate < today()) throw new HttpError(400, "Choose a start date in the future");
  const id = (await query(
    `INSERT INTO travel_custom_requests (reference, customer_type, contact_name, contact_email, contact_phone, organisation, destination, start_date, end_date, flexible_dates, travellers, budget_cents, currency, purpose, wishes)
     VALUES ('CT-' || nextval('public.travel_custom_seq')::text, $1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14) RETURNING id`,
    [b.customerType, b.contactName, b.contactEmail ?? null, b.contactPhone ?? null, b.organisation ?? null, b.destination, b.startDate ?? null, b.endDate ?? null, !!b.flexibleDates,
      b.travellers, b.budget === undefined ? null : Math.round(b.budget * 100), b.currency ?? "USD", b.purpose ?? null, b.wishes ?? null])).rows[0].id;
  await query(`INSERT INTO travel_custom_request_events (request_id, action, note) VALUES ($1,'created','Sent online by the customer')`, [id]);
  const r = await load(id);
  notify.customTripCreated(r);
  res.status(201).json({ data: { reference: r.reference } });
}

const lookupBody = z.object({ reference: z.string().trim().toUpperCase().regex(/^CT-\d{1,10}$/, "Enter a reference like CT-1001"), contact: z.string().trim().min(3).max(200) });
const digits = (v) => String(v || "").replace(/\D/g, "");
async function findOwned(body) {
  const { reference, contact } = lookupBody.parse(body);
  const r = (await query(`SELECT id, contact_email, contact_phone FROM travel_custom_requests WHERE reference = $1`, [reference])).rows[0];
  const email = contact.toLowerCase(); const phone = digits(contact);
  const ok = r && ((r.contact_email && r.contact_email.toLowerCase() === email) || (phone.length >= 6 && digits(r.contact_phone) === phone));
  if (!ok) throw new HttpError(404, "We couldn't find a request with those details");
  return r.id;
}
const lookup = async (req, res) => res.json({ data: await load(await findOwned(req.body), { forCustomer: true }) });

const acceptBody = lookupBody.extend({
  travellers: z.array(z.object({
    firstName: z.string().trim().min(1, "Enter every traveller's first name").max(80),
    lastName: z.string().trim().min(1, "Enter every traveller's last name").max(80),
    category: z.enum(["adult", "child"]).optional(), singleRoom: z.boolean().optional(),
  })).min(1, "Add the travellers' names").max(500),
});
const slugify = (s) => s.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 60);

async function accept(req, res) {
  const b = acceptBody.parse(req.body);
  const rid = await findOwned(b);
  const AUD = { fan: "fans", group: "groups", organiser: "organisers" };
  let packageId, r;
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    r = (await client.query(`SELECT *, quote_start_date::text AS q_start, quote_end_date::text AS q_end, quote_valid_until::text AS q_valid FROM travel_custom_requests WHERE id = $1 FOR UPDATE`, [rid])).rows[0];
    if (r.status === "accepted") throw new HttpError(409, "This quote has already been accepted.");
    if (r.status !== "quoted") throw new HttpError(409, "There's no quote to accept right now.");
    if (r.q_valid && r.q_valid < today()) throw new HttpError(409, "This quote has expired. Please ask us to refresh it.");
    if (b.travellers.length !== r.travellers) throw new HttpError(400, `This quote is for ${r.travellers} traveller${r.travellers === 1 ? "" : "s"}. Please list exactly that many names, or ask us to change the quote.`);
    const slug = `custom-${r.reference.toLowerCase()}`;
    packageId = (await client.query(
      `INSERT INTO travel_packages (slug, title, destination, start_date, end_date, summary, audiences, price_cents, single_supplement_cents, currency, inclusions, exclusions, status, is_custom)
       VALUES ($1,$2,$3,$4,$5,$6,ARRAY[$7]::text[],$8,$9,$10,$11,$12,'closed',true) RETURNING id`,
      [slug, r.quote_title || `Custom trip to ${r.destination}`, r.destination, r.q_start, r.q_end, r.quote_summary, AUD[r.customer_type], r.quote_price_cents, r.quote_single_supplement_cents, r.currency, r.quote_inclusions, r.quote_exclusions])).rows[0].id;
    await client.query(
      `INSERT INTO travel_itinerary_items (package_id, day_number, kind, title, details, start_time, sort)
         SELECT $1, day_number, kind, title, details, start_time, sort FROM travel_custom_quote_items WHERE request_id = $2`, [packageId, rid]);
    await client.query(`UPDATE travel_custom_requests SET status = 'accepted', accepted_at = now(), package_id = $2, updated_at = now() WHERE id = $1`, [rid, packageId]);
    await client.query("COMMIT");
  } catch (e) { await client.query("ROLLBACK"); throw e; } finally { client.release(); }

  let bookingId;
  try {
    bookingId = await bookings.createBooking(packageId, {
      customerType: r.customer_type, contactName: r.contact_name, contactEmail: r.contact_email, contactPhone: r.contact_phone, organisation: r.organisation,
      notes: `From custom request ${r.reference}`, travellers: b.travellers,
    }, { online: false });
  } catch (e) {
    // Put everything back so the customer can try again.
    await query(`UPDATE travel_custom_requests SET status = 'quoted', accepted_at = NULL, package_id = NULL WHERE id = $1`, [rid]);
    await query(`DELETE FROM travel_packages WHERE id = $1`, [packageId]);
    throw e;
  }
  await query(`UPDATE travel_custom_requests SET booking_id = $2, updated_at = now() WHERE id = $1`, [rid, bookingId]);
  const c = await pool.connect();
  try { await event(c, rid, null, "accepted", "Quote accepted by the customer"); } finally { c.release(); }
  const booking = await bookings.load(bookingId);
  notify.travelBookingCreated(booking);
  res.json({ data: { reference: r.reference, bookingReference: booking.reference, totalCents: booking.totalCents, currency: booking.currency } });
}

async function decline(req, res) {
  const b = lookupBody.extend({ reason: opt(1000) }).parse(req.body);
  const rid = await findOwned(b);
  const done = (await query(`UPDATE travel_custom_requests SET status = 'declined', decline_reason = $2, updated_at = now() WHERE id = $1 AND status = 'quoted' RETURNING id`, [rid, b.reason ?? null])).rows[0];
  if (!done) throw new HttpError(409, "There's no open quote to decline.");
  await query(`INSERT INTO travel_custom_request_events (request_id, action, note) VALUES ($1,'declined',$2)`, [rid, b.reason ?? null]);
  notify.customTripDeclined(await load(rid));
  res.json({ ok: true });
}

// ---- manager -----------------------------------------------------------------------------
const list = async (req, res) => {
  const where = []; const vals = [];
  if (req.query.status) { vals.push(String(req.query.status)); where.push(`r.status = $${vals.length}`); }
  if (req.query.q) { vals.push(`%${String(req.query.q).trim()}%`); where.push(`(r.reference ILIKE $${vals.length} OR r.contact_name ILIKE $${vals.length} OR r.organisation ILIKE $${vals.length} OR r.destination ILIKE $${vals.length})`); }
  const rows = (await query(`SELECT r.id, r.reference, r.status, r.customer_type, r.contact_name, r.organisation, r.destination, r.travellers, r.start_date::text AS start_d, r.flexible_dates, r.quote_price_cents, r.currency, r.created_at
    FROM travel_custom_requests r ${where.length ? "WHERE " + where.join(" AND ") : ""} ORDER BY (r.status = 'new') DESC, r.created_at DESC LIMIT 200`, vals)).rows;
  const counts = (await query(`SELECT status, count(*)::int AS n FROM travel_custom_requests GROUP BY status`)).rows;
  res.json({
    data: rows.map((r) => ({ id: r.id, reference: r.reference, status: r.status, customerType: r.customer_type, contactName: r.contact_name, organisation: r.organisation, destination: r.destination, travellers: r.travellers, startDate: r.start_d, flexibleDates: r.flexible_dates, pricePerTravellerCents: r.quote_price_cents, currency: String(r.currency).trim(), createdAt: r.created_at })),
    counts: Object.fromEntries(counts.map((c) => [c.status, c.n])),
  });
};
const get = async (req, res) => res.json({ data: await load(uuid(req.params.id)) });

const patch = async (req, res) => {
  const id = uuid(req.params.id);
  const b = z.object({ managerNotes: opt(4000) }).parse(req.body);
  await query(`UPDATE travel_custom_requests SET manager_notes = $2, updated_at = now() WHERE id = $1`, [id, b.managerNotes ?? null]);
  res.json({ data: await load(id) });
};

const itemBody = z.object({
  day: z.coerce.number().int().min(1).max(60),
  kind: z.enum(KINDS), title: z.string().trim().min(1, "Every itinerary item needs a title").max(200),
  details: opt(2000), startTime: z.preprocess(blank, z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, "Use a time like 09:30").nullable().optional()),
});
const quoteBody = z.object({
  title: z.string().trim().min(3, "Give the trip a title").max(200),
  summary: opt(2000),
  pricePerTraveller: z.coerce.number().positive("Enter the price per traveller").max(100000000),
  singleSupplement: z.coerce.number().min(0).max(100000000).optional(),
  currency: z.string().trim().toUpperCase().regex(/^[A-Z]{3}$/, "Choose a currency").optional(),
  startDate: z.iso.date("Enter the trip's start date"), endDate: z.iso.date("Enter the trip's end date"),
  validUntil: z.iso.date("Enter how long the quote is valid"),
  inclusions: z.array(z.string().trim().min(1).max(200)).max(40).optional(),
  exclusions: opt(2000),
  items: z.array(itemBody).max(300),
});

const putQuote = async (req, res) => {
  const id = uuid(req.params.id);
  const q = quoteBody.parse(req.body);
  if (q.endDate < q.startDate) throw new HttpError(400, "The trip can't end before it starts");
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const cur = (await client.query(`SELECT status, currency FROM travel_custom_requests WHERE id = $1 FOR UPDATE`, [id])).rows[0];
    if (!cur) throw new HttpError(404, "Request not found");
    if (!["new", "quoted"].includes(cur.status)) throw new HttpError(409, `A ${cur.status} request's quote can't be changed`);
    await client.query(
      `UPDATE travel_custom_requests SET quote_title=$2, quote_summary=$3, quote_price_cents=$4, quote_single_supplement_cents=$5, currency=$6, quote_start_date=$7, quote_end_date=$8,
              quote_valid_until=$9, quote_inclusions=$10, quote_exclusions=$11, quote_version = quote_version + 1, updated_at = now() WHERE id = $1`,
      [id, q.title, q.summary ?? null, Math.round(q.pricePerTraveller * 100), Math.round((q.singleSupplement ?? 0) * 100), q.currency ?? String(cur.currency).trim(), q.startDate, q.endDate, q.validUntil, q.inclusions ?? [], q.exclusions ?? null]);
    await client.query(`DELETE FROM travel_custom_quote_items WHERE request_id = $1`, [id]);
    for (let i = 0; i < q.items.length; i++) {
      const it = q.items[i];
      await client.query(`INSERT INTO travel_custom_quote_items (request_id, day_number, kind, title, details, start_time, sort) VALUES ($1,$2,$3,$4,$5,$6,$7)`, [id, it.day, it.kind, it.title, it.details ?? null, it.startTime ?? null, i]);
    }
    await event(client, id, req.user.id, "quote_saved", cur.status === "quoted" ? "Quote revised (not yet re-sent)" : "Quote drafted");
    await client.query("COMMIT");
  } catch (e) { await client.query("ROLLBACK"); throw e; } finally { client.release(); }
  res.json({ data: await load(id) });
};

const sendQuote = async (req, res) => {
  const id = uuid(req.params.id);
  const r = await load(id);
  if (!["new", "quoted"].includes(r.status)) throw new HttpError(409, `A ${r.status} request can't be quoted`);
  if (!r.quote || !r.quote.pricePerTravellerCents) throw new HttpError(400, "Save the quote (title, price, dates) first");
  if (!r.quote.items.length) throw new HttpError(400, "Add at least one day to the itinerary before sending");
  if (r.quote.validUntil < today()) throw new HttpError(400, "The quote's valid-until date has already passed");
  if (!r.contactEmail) throw new HttpError(400, "This customer gave no email. Call them on " + (r.contactPhone || "their phone") + " and share the reference.");
  await query(`UPDATE travel_custom_requests SET status = 'quoted', quote_sent_at = now(), updated_at = now() WHERE id = $1`, [id]);
  await query(`INSERT INTO travel_custom_request_events (request_id, actor_account_id, action, note) VALUES ($1,$2,'quote_sent',$3)`, [id, req.user.id, `Version ${r.quote.version}`]);
  const out = await load(id);
  notify.customTripQuote(out);
  res.json({ data: out });
};

const close = async (req, res) => {
  const id = uuid(req.params.id);
  const { reason, notify: tell } = z.object({ reason: opt(1000), notify: z.boolean().optional() }).parse(req.body);
  const done = (await query(`UPDATE travel_custom_requests SET status = 'closed', close_reason = $2, updated_at = now() WHERE id = $1 AND status IN ('new','quoted') RETURNING id`, [id, reason ?? null])).rows[0];
  if (!done) throw new HttpError(409, "Only open requests can be closed");
  await query(`INSERT INTO travel_custom_request_events (request_id, actor_account_id, action, note) VALUES ($1,$2,'closed',$3)`, [id, req.user.id, reason ?? null]);
  const out = await load(id);
  if (tell) notify.customTripClosed(out);
  res.json({ data: out });
};

module.exports = { create, lookup, accept, decline, list, get, patch, putQuote, sendQuote, close };
