// Events marketplace: event listings, ticket types and trip links (manager side).
const { z } = require("zod");
const { query, pool } = require("../../config/db");
const { HttpError } = require("../../shared/http-error");
const notify = require("../../shared/mail/notify");

const CATEGORIES = ["match", "tournament", "league", "camp", "clinic", "festival", "conference", "other"];
const SERVICES = ["accommodation", "transport", "meals", "guides", "insurance", "merchandise"];
const STATUSES = ["draft", "pending_review", "published", "cancelled", "archived"];
const blank = (v) => (v === "" ? null : v);
const opt = (max) => z.preprocess(blank, z.string().trim().max(max).nullable().optional());
const date = z.iso.date({ error: "Choose a date" });
// Only http(s) links: z.url() alone also accepts javascript: and data: URLs, which would run if rendered as a link.
const url = z.preprocess(blank, z.string().trim().url("Enter a full link starting with https://").max(500).refine((u) => /^https?:\/\//i.test(u), "Enter a full link starting with https://").nullable().optional());
const cents = z.preprocess((v) => (v === "" || v == null ? undefined : Number(v)), z.number({ error: "Enter a price" }).int().min(0).max(1_000_000_000));
const intOrNull = (max) => z.preprocess((v) => (v === "" || v == null ? null : Number(v)), z.number().int().min(1).max(max).nullable().optional());

const eventFields = {
  title: z.string().trim().min(3, "Give the event a title").max(160),
  category: z.enum(CATEGORIES, { error: "Choose a category" }),
  sport: opt(60),
  venue: opt(160),
  city: z.string().trim().min(2, "Enter the city").max(120),
  country: z.preprocess(blank, z.string().trim().length(2).toUpperCase().nullable().optional()),
  startDate: date,
  endDate: date,
  startTime: z.preprocess(blank, z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, "Use a time like 19:30").nullable().optional()),
  summary: opt(300),
  description: opt(8000),
  coverImageUrl: url,
  websiteUrl: url,
  organiserName: opt(160),
  organiserEmail: z.preprocess(blank, z.string().trim().toLowerCase().email("Enter a valid email").max(200).nullable().optional()),
  currency: z.preprocess((v) => (typeof v === "string" ? v.trim().toUpperCase() : v), z.string().regex(/^[A-Z]{3}$/, "Use a 3-letter currency code")).optional(),
  services: z.array(z.enum(SERVICES)).max(SERVICES.length).optional(),
  featured: z.boolean().optional(),
};
const createBody = z.object(eventFields);
// No defaults in the patch schema: zod 4 keeps them under .optional().
const patchBody = z.object(Object.fromEntries(Object.entries(eventFields).map(([k, v]) => [k, v.optional()])));
const COLUMNS = {
  title: "title", category: "category", sport: "sport", venue: "venue", city: "city", country: "country", startDate: "start_date", endDate: "end_date",
  startTime: "start_time", summary: "summary", description: "description", coverImageUrl: "cover_image_url", websiteUrl: "website_url",
  organiserName: "organiser_name", organiserEmail: "organiser_email", currency: "currency", services: "services", featured: "featured",
};

const ticketFields = {
  name: z.string().trim().min(2, "Name the ticket").max(120),
  description: opt(500),
  priceCents: cents,
  capacity: intOrNull(1_000_000),
  maxPerOrder: z.preprocess((v) => (v === "" || v == null ? undefined : Number(v)), z.number().int().min(1).max(100).optional()),
  salesStart: z.preprocess(blank, date.nullable().optional()),
  salesEnd: z.preprocess(blank, date.nullable().optional()),
  active: z.boolean().optional(),
};
const ticketBody = z.object(ticketFields);
const ticketPatch = z.object(Object.fromEntries(Object.entries(ticketFields).map(([k, v]) => [k, v.optional()])));
const TICKET_COLUMNS = { name: "name", description: "description", priceCents: "price_cents", capacity: "capacity", maxPerOrder: "max_per_order", salesStart: "sales_start", salesEnd: "sales_end", active: "active" };

const wrap = (fn) => async (req, res, next) => {
  try {
    await fn(req, res);
  } catch (error) {
    next(error);
  }
};
const id = (v, msg = "Event not found") => z.uuid({ error: msg }).parse(v);

const SELECT = `e.id, e.slug, e.title, e.category, e.sport, e.venue, e.city, e.country, e.start_date::text AS start_date, e.end_date::text AS end_date,
  e.start_time, e.summary, e.description, e.cover_image_url, e.website_url, e.organiser_name, e.organiser_email, e.currency, e.services, e.featured,
  e.status, e.review_note, e.published_at, e.submitted_by, e.created_at, e.updated_at,
  (SELECT count(*)::int FROM event_ticket_types t WHERE t.event_id = e.id AND t.active) AS ticket_type_count,
  (SELECT min(t.price_cents) FROM event_ticket_types t WHERE t.event_id = e.id AND t.active) AS from_price_cents,
  (SELECT COALESCE(sum(i.quantity), 0)::int FROM event_order_items i JOIN event_orders o ON o.id = i.order_id WHERE o.event_id = e.id AND o.status IN ('pending','confirmed')) AS tickets_sold`;

const serialize = (r, extra = {}) => ({
  id: r.id, slug: r.slug, title: r.title, category: r.category, sport: r.sport, venue: r.venue, city: r.city, country: r.country,
  startDate: r.start_date, endDate: r.end_date, startTime: r.start_time ? String(r.start_time).slice(0, 5) : null,
  summary: r.summary, description: r.description, coverImageUrl: r.cover_image_url, websiteUrl: r.website_url,
  organiserName: r.organiser_name, organiserEmail: r.organiser_email, currency: String(r.currency).trim(), services: r.services, featured: r.featured,
  status: r.status, reviewNote: r.review_note, publishedAt: r.published_at, submittedBy: r.submitted_by, createdAt: r.created_at, updatedAt: r.updated_at,
  ticketTypeCount: r.ticket_type_count, fromPriceCents: r.from_price_cents, ticketsSold: r.tickets_sold, ...extra,
});
const serializeTicket = (t) => ({
  id: t.id, name: t.name, description: t.description, priceCents: t.price_cents, capacity: t.capacity, maxPerOrder: t.max_per_order,
  salesStart: t.sales_start, salesEnd: t.sales_end, active: t.active, sold: t.sold,
});

async function load(eventId) {
  const { rows } = await query(`SELECT ${SELECT} FROM events e WHERE e.id = $1`, [eventId]);
  if (!rows.length) throw new HttpError(404, "Event not found");
  const [tickets, trips] = await Promise.all([
    query(`SELECT id, name, description, price_cents, capacity, max_per_order, sales_start::text AS sales_start, sales_end::text AS sales_end, active,
      (SELECT COALESCE(sum(i.quantity), 0)::int FROM event_order_items i JOIN event_orders o ON o.id = i.order_id WHERE i.ticket_type_id = event_ticket_types.id AND o.status IN ('pending','confirmed')) AS sold
      FROM event_ticket_types WHERE event_id = $1 ORDER BY sort, created_at`, [eventId]),
    query(
      `SELECT p.id, p.slug, p.title, p.status, p.start_date::text AS start_date, p.end_date::text AS end_date, p.price_cents, p.currency
         FROM event_trip_links l JOIN travel_packages p ON p.id = l.package_id WHERE l.event_id = $1 ORDER BY p.start_date, p.title`, [eventId]),
  ]);
  return serialize(rows[0], {
    tickets: tickets.rows.map(serializeTicket),
    trips: trips.rows.map((p) => ({ id: p.id, slug: p.slug, title: p.title, status: p.status, startDate: p.start_date, endDate: p.end_date, priceCents: p.price_cents, currency: String(p.currency).trim() })),
  });
}

const slugify = (s) => s.toLowerCase().normalize("NFKD").replace(/[̀-ͯ]/g, "").replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 60) || "event";
async function uniqueSlug(title, startDate) {
  const base = `${slugify(title)}-${String(startDate).slice(0, 4)}`;
  for (let n = 0; n < 50; n++) {
    const slug = n === 0 ? base : `${base}-${n + 1}`;
    if (!(await query(`SELECT 1 FROM events WHERE slug = $1`, [slug])).rows.length) return slug;
  }
  throw new HttpError(500, "Could not create a unique event address");
}
const checkDates = (s, e) => {
  if (s && e && e < s) throw new HttpError(400, "The event can't end before it starts");
};

const list = wrap(async (req, res) => {
  const where = [];
  const vals = [];
  if (req.query.status) {
    const s = String(req.query.status).split(",").filter((x) => STATUSES.includes(x));
    if (s.length) { vals.push(s); where.push(`e.status = ANY($${vals.length})`); }
  }
  if (req.query.category && CATEGORIES.includes(String(req.query.category))) { vals.push(req.query.category); where.push(`e.category = $${vals.length}`); }
  if (req.query.q) {
    vals.push(`%${String(req.query.q).trim().replace(/[\\%_]/g, "\\$&")}%`);
    where.push(`(e.title ILIKE $${vals.length} OR e.city ILIKE $${vals.length} OR e.venue ILIKE $${vals.length} OR e.sport ILIKE $${vals.length} OR e.organiser_name ILIKE $${vals.length})`);
  }
  const [rows, counts] = await Promise.all([
    query(`SELECT ${SELECT} FROM events e ${where.length ? "WHERE " + where.join(" AND ") : ""} ORDER BY e.start_date DESC, e.title LIMIT 200`, vals),
    query(`SELECT status, count(*)::int AS n FROM events GROUP BY status`),
  ]);
  res.json({ data: rows.rows.map((r) => serialize(r)), counts: Object.fromEntries(counts.rows.map((c) => [c.status, c.n])) });
});

const get = wrap(async (req, res) => res.json({ data: await load(id(req.params.id)) }));

const create = wrap(async (req, res) => {
  const b = createBody.parse(req.body);
  checkDates(b.startDate, b.endDate);
  const slug = await uniqueSlug(b.title, b.startDate);
  const { rows } = await query(
    `INSERT INTO events (slug, title, category, sport, venue, city, country, start_date, end_date, start_time, summary, description, cover_image_url,
        website_url, organiser_name, organiser_email, currency, services, featured, created_by)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20) RETURNING id`,
    [slug, b.title, b.category, b.sport ?? null, b.venue ?? null, b.city, b.country ?? null, b.startDate, b.endDate, b.startTime ?? null, b.summary ?? null,
      b.description ?? null, b.coverImageUrl ?? null, b.websiteUrl ?? null, b.organiserName ?? null, b.organiserEmail ?? null, b.currency ?? "USD",
      [...new Set(b.services ?? [])], b.featured ?? false, req.user.id],
  );
  res.status(201).json({ data: await load(rows[0].id) });
});

const update = wrap(async (req, res) => {
  const eid = id(req.params.id);
  const cur = (await query(`SELECT start_date::text AS s, end_date::text AS e FROM events WHERE id = $1`, [eid])).rows[0];
  if (!cur) throw new HttpError(404, "Event not found");
  const p = patchBody.parse(req.body);
  const sets = [];
  const vals = [eid];
  for (const [key, column] of Object.entries(COLUMNS)) {
    if (p[key] === undefined) continue;
    vals.push(key === "services" ? [...new Set(p[key])] : p[key] ?? null);
    sets.push(`${column} = $${vals.length}`);
  }
  if (!sets.length) throw new HttpError(400, "Nothing to update");
  checkDates(p.startDate ?? cur.s, p.endDate ?? cur.e);
  await query(`UPDATE events SET ${sets.join(", ")}, updated_at = now() WHERE id = $1`, vals);
  res.json({ data: await load(eid) });
});

const TRANSITIONS = {
  draft: ["published", "archived"],
  pending_review: ["published", "draft", "archived"],
  published: ["draft", "cancelled", "archived"],
  cancelled: ["published", "archived"],
  archived: ["draft"],
};
const setStatus = wrap(async (req, res) => {
  const eid = id(req.params.id);
  const { status, note } = z.object({ status: z.enum(["draft", "published", "cancelled", "archived"]), note: opt(1000) }).parse(req.body);
  const ev = await load(eid);
  if (!TRANSITIONS[ev.status].includes(status)) throw new HttpError(409, `A ${ev.status.replace("_", " ")} event can't become ${status}`);
  if (status === "draft" && ev.ticketsSold > 0 && ev.status === "published")
    throw new HttpError(409, "This event has ticket orders, so it can't go back to draft. Cancel the event instead.");
  if (status === "published") {
    const missing = [];
    if (!ev.summary) missing.push("a short summary");
    if (ev.endDate < new Date().toISOString().slice(0, 10)) missing.push("dates in the future");
    if (missing.length) throw new HttpError(400, `Before publishing, add ${missing.join(" and ")}.`);
  }
  // Sending a submitted event back to draft keeps the reviewer's note so the organiser can see what to fix.
  const sendBack = ev.status === "pending_review" && status === "draft";
  await query(
    `UPDATE events SET status = $2, updated_at = now(),
            published_at = CASE WHEN $2 = 'published' AND published_at IS NULL THEN now() ELSE published_at END,
            review_note = CASE WHEN $3 THEN $4 WHEN $2 = 'published' THEN NULL ELSE review_note END
      WHERE id = $1`,
    [eid, status, sendBack, note ?? null],
  );
  const updated = await load(eid);
  if (ev.status === "pending_review" && (status === "published" || status === "draft"))
    notify.eventReviewed(updated, status === "published" ? "published" : "changes", note ?? null);
  res.json({ data: updated });
});

const duplicate = wrap(async (req, res) => {
  const src = await load(id(req.params.id));
  const title = `${src.title} (copy)`;
  const slug = await uniqueSlug(title, src.startDate);
  const { rows } = await query(
    `INSERT INTO events (slug, title, category, sport, venue, city, country, start_date, end_date, start_time, summary, description, cover_image_url,
        website_url, organiser_name, organiser_email, currency, services, featured, created_by)
     SELECT $2, $3, category, sport, venue, city, country, start_date, end_date, start_time, summary, description, cover_image_url,
        website_url, organiser_name, organiser_email, currency, services, false, $4 FROM events WHERE id = $1 RETURNING id`,
    [src.id, slug, title, req.user.id],
  );
  await query(
    `INSERT INTO event_ticket_types (event_id, name, description, price_cents, capacity, max_per_order, sales_start, sales_end, active, sort)
     SELECT $2, name, description, price_cents, capacity, max_per_order, sales_start, sales_end, active, sort FROM event_ticket_types WHERE event_id = $1`,
    [src.id, rows[0].id],
  );
  await query(`INSERT INTO event_trip_links (event_id, package_id) SELECT $2, package_id FROM event_trip_links WHERE event_id = $1`, [src.id, rows[0].id]);
  res.status(201).json({ data: await load(rows[0].id) });
});

const remove = wrap(async (req, res) => {
  const eid = id(req.params.id);
  const ev = await load(eid);
  if (ev.status !== "draft" && ev.status !== "archived") throw new HttpError(409, "Only draft or archived events can be deleted. Archive it instead.");
  if ((await query(`SELECT 1 FROM event_orders WHERE event_id = $1 LIMIT 1`, [eid])).rows.length)
    throw new HttpError(409, "This event has ticket orders, so it can't be deleted. Archive it instead.");
  await query(`DELETE FROM events WHERE id = $1`, [eid]);
  res.json({ ok: true });
});

// ---- ticket types
const checkSales = (s, e) => {
  if (s && e && e < s) throw new HttpError(400, "Ticket sales can't end before they start");
};
const addTicket = wrap(async (req, res) => {
  const eid = id(req.params.id);
  await load(eid);
  const b = ticketBody.parse(req.body);
  checkSales(b.salesStart, b.salesEnd);
  const next = (await query(`SELECT COALESCE(max(sort), 0) + 1 AS n FROM event_ticket_types WHERE event_id = $1`, [eid])).rows[0].n;
  await query(
    `INSERT INTO event_ticket_types (event_id, name, description, price_cents, capacity, max_per_order, sales_start, sales_end, active, sort) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
    [eid, b.name, b.description ?? null, b.priceCents, b.capacity ?? null, b.maxPerOrder ?? 10, b.salesStart ?? null, b.salesEnd ?? null, b.active ?? true, next],
  );
  res.status(201).json({ data: await load(eid) });
});

async function ticketEvent(ticketId) {
  const { rows } = await query(`SELECT event_id, sales_start::text AS s, sales_end::text AS e,
      (SELECT COALESCE(sum(i.quantity), 0)::int FROM event_order_items i JOIN event_orders o ON o.id = i.order_id WHERE i.ticket_type_id = event_ticket_types.id AND o.status IN ('pending','confirmed')) AS sold
      FROM event_ticket_types WHERE id = $1`, [id(ticketId, "Ticket type not found")]);
  if (!rows.length) throw new HttpError(404, "Ticket type not found");
  return rows[0];
}
const updateTicket = wrap(async (req, res) => {
  const cur = await ticketEvent(req.params.ticketId);
  const p = ticketPatch.parse(req.body);
  const sets = [];
  const vals = [req.params.ticketId];
  for (const [k, col] of Object.entries(TICKET_COLUMNS)) {
    if (p[k] === undefined) continue;
    vals.push(p[k] ?? null);
    sets.push(`${col} = $${vals.length}`);
  }
  if (!sets.length) throw new HttpError(400, "Nothing to update");
  checkSales(p.salesStart === undefined ? cur.s : p.salesStart, p.salesEnd === undefined ? cur.e : p.salesEnd);
  if (p.capacity != null && p.capacity < cur.sold) throw new HttpError(409, `${cur.sold} tickets are already sold. The number can't go below that.`);
  await query(`UPDATE event_ticket_types SET ${sets.join(", ")} WHERE id = $1`, vals);
  res.json({ data: await load(cur.event_id) });
});
const removeTicket = wrap(async (req, res) => {
  const cur = await ticketEvent(req.params.ticketId);
  if ((await query(`SELECT 1 FROM event_order_items WHERE ticket_type_id = $1 LIMIT 1`, [req.params.ticketId])).rows.length)
    throw new HttpError(409, "This ticket type has orders, so it can't be removed. Switch it off instead.");
  await query(`DELETE FROM event_ticket_types WHERE id = $1`, [req.params.ticketId]);
  res.json({ data: await load(cur.event_id) });
});

// ---- linked trips (replaces the whole set)
const setTrips = wrap(async (req, res) => {
  const eid = id(req.params.id);
  await load(eid);
  const { packageIds } = z.object({ packageIds: z.array(z.uuid({ error: "Trip not found" })).max(20) }).parse(req.body);
  const unique = [...new Set(packageIds)];
  if (unique.length) {
    const found = (await query(`SELECT id FROM travel_packages WHERE id = ANY($1)`, [unique])).rows.length;
    if (found !== unique.length) throw new HttpError(404, "One of those trips no longer exists");
  }
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query(`DELETE FROM event_trip_links WHERE event_id = $1`, [eid]);
    for (const pid of unique) await client.query(`INSERT INTO event_trip_links (event_id, package_id) VALUES ($1,$2)`, [eid, pid]);
    await client.query("COMMIT");
  } catch (e) {
    await client.query("ROLLBACK");
    throw e;
  } finally {
    client.release();
  }
  res.json({ data: await load(eid) });
});

module.exports = { createBody, patchBody, ticketBody, ticketPatch, COLUMNS, SELECT, serialize, uniqueSlug, checkDates, wrap, id, list, get, create, update, setStatus, duplicate, remove, addTicket, updateTicket, removeTicket, setTrips, load };
