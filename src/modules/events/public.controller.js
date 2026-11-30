// Public (no login) events API: browse events, buy tickets, and look an order up again.
const { z } = require("zod");
const { query } = require("../../config/db");
const { HttpError } = require("../../shared/http-error");
const notify = require("../../shared/mail/notify");
const orders = require("./orders.controller");

const wrap = (fn) => async (req, res, next) => {
  try {
    await fn(req, res);
  } catch (error) {
    next(error);
  }
};
const today = () => new Date().toISOString().slice(0, 10);
const hhmm = (v) => (v ? String(v).slice(0, 5) : null);
const slugParam = (v) => z.string().trim().min(1).max(120).parse(v);

// A ticket type is purchasable when it is switched on, inside its sales window and not sold out.
const TICKETS = `SELECT t.id, t.name, t.description, t.price_cents, t.capacity, t.max_per_order, t.active, t.sales_start::text AS s, t.sales_end::text AS e,
  (SELECT COALESCE(sum(i.quantity), 0)::int FROM event_order_items i JOIN event_orders o ON o.id = i.order_id WHERE i.ticket_type_id = t.id AND o.status IN ('pending','confirmed')) AS sold
  FROM event_ticket_types t WHERE t.event_id = $1 AND t.active ORDER BY t.sort, t.created_at`;

function serializeTicket(t) {
  const left = t.capacity == null ? null : Math.max(t.capacity - t.sold, 0);
  const d = today();
  const inWindow = !((t.s && t.s > d) || (t.e && t.e < d));
  return {
    id: t.id, name: t.name, description: t.description, priceCents: t.price_cents, maxPerOrder: t.max_per_order,
    onSale: inWindow && left !== 0, soldOut: left === 0, notYetOnSale: !!(t.s && t.s > d), saleEnded: !!(t.e && t.e < d),
    // Exact stock is only shown when it is running low.
    available: left !== null && left <= 20 ? left : null,
  };
}

const EVENT_COLUMNS = `e.id, e.slug, e.title, e.category, e.sport, e.venue, e.city, e.country, e.start_date::text AS start_date, e.end_date::text AS end_date,
  e.start_time, e.summary, e.description, e.cover_image_url, e.website_url, e.organiser_name, e.currency, e.services, e.featured, e.status,
  (SELECT min(t.price_cents) FROM event_ticket_types t WHERE t.event_id = e.id AND t.active) AS from_price_cents,
  EXISTS (SELECT 1 FROM event_ticket_types t WHERE t.event_id = e.id AND t.active
            AND (t.sales_start IS NULL OR t.sales_start <= CURRENT_DATE) AND (t.sales_end IS NULL OR t.sales_end >= CURRENT_DATE)
            AND (t.capacity IS NULL OR t.capacity > (SELECT COALESCE(sum(i.quantity), 0) FROM event_order_items i JOIN event_orders o ON o.id = i.order_id WHERE i.ticket_type_id = t.id AND o.status IN ('pending','confirmed')))) AS tickets_open`;

const serializeEvent = (r) => ({
  slug: r.slug, title: r.title, category: r.category, sport: r.sport, venue: r.venue, city: r.city, country: r.country,
  startDate: r.start_date, endDate: r.end_date, startTime: hhmm(r.start_time), summary: r.summary, coverImageUrl: r.cover_image_url,
  websiteUrl: r.website_url, organiserName: r.organiser_name, currency: String(r.currency).trim(), services: r.services, featured: r.featured,
  cancelled: r.status === "cancelled", fromPriceCents: r.from_price_cents, ticketsOpen: r.status === "published" && r.tickets_open,
});

const listEvents = wrap(async (req, res) => {
  const where = [`e.status = 'published'`, `e.end_date >= CURRENT_DATE`];
  const vals = [];
  const category = String(req.query.category || "");
  if (["match", "tournament", "league", "camp", "clinic", "festival", "conference", "other"].includes(category)) { vals.push(category); where.push(`e.category = $${vals.length}`); }
  if (req.query.q) {
    vals.push(`%${String(req.query.q).trim().slice(0, 80).replace(/[\\%_]/g, "\\$&")}%`);
    where.push(`(e.title ILIKE $${vals.length} OR e.city ILIKE $${vals.length} OR e.venue ILIKE $${vals.length} OR e.sport ILIKE $${vals.length})`);
  }
  const { rows } = await query(`SELECT ${EVENT_COLUMNS} FROM events e WHERE ${where.join(" AND ")} ORDER BY e.featured DESC, e.start_date, e.title LIMIT 100`, vals);
  res.json({ data: rows.map(serializeEvent) });
});

const getEvent = wrap(async (req, res) => {
  const { rows } = await query(`SELECT ${EVENT_COLUMNS} FROM events e WHERE e.slug = $1 AND e.status IN ('published','cancelled') AND e.end_date >= CURRENT_DATE`, [slugParam(req.params.slug)]);
  if (!rows.length) throw new HttpError(404, "Event not found");
  const r = rows[0];
  const [tickets, trips] = await Promise.all([
    query(TICKETS, [r.id]),
    query(
      `SELECT p.slug, p.title, p.destination, p.start_date::text AS start_date, p.end_date::text AS end_date, p.price_cents, p.currency, p.capacity,
              p.booking_deadline::text AS booking_deadline, p.summary,
              COALESCE((SELECT sum(b.seats) FROM travel_bookings b WHERE b.package_id = p.id AND b.status IN ('pending','confirmed','completed')), 0)::int AS seats_taken
         FROM event_trip_links l JOIN travel_packages p ON p.id = l.package_id
        WHERE l.event_id = $1 AND p.status = 'published' AND p.end_date >= CURRENT_DATE ORDER BY p.start_date, p.title`, [r.id]),
  ]);
  const d = today();
  res.json({
    data: {
      ...serializeEvent(r), description: r.description,
      tickets: r.status === "published" ? tickets.rows.map(serializeTicket) : [],
      trips: trips.rows.map((p) => {
        const left = p.capacity == null ? null : Math.max(p.capacity - p.seats_taken, 0);
        return {
          slug: p.slug, title: p.title, destination: p.destination, startDate: p.start_date, endDate: p.end_date, summary: p.summary,
          priceCents: p.price_cents, currency: String(p.currency).trim(), seatsLeft: left,
          bookingOpen: (!p.booking_deadline || p.booking_deadline >= d) && (left === null || left > 0),
        };
      }),
    },
  });
});

const order = wrap(async (req, res) => {
  const slug = slugParam(req.params.slug);
  const found = (await query(`SELECT id FROM events WHERE slug = $1`, [slug])).rows[0];
  if (!found) throw new HttpError(404, "Event not found");
  const id = await orders.createOrder(found.id, orders.createBody.parse(req.body), { online: true });
  const full = await orders.load(id);
  notify.eventOrderCreated(full);
  if (full.status === "confirmed") orders.sendConfirmed(full);
  res.status(201).json({ data: { reference: full.reference, status: full.status, totalCents: full.totalCents, currency: full.currency, ticketCount: full.ticketCount } });
});

// Guests prove it's their order with the reference plus the email or phone used.
const lookupBody = z.object({
  reference: z.string().trim().toUpperCase().regex(/^EO-\d{1,10}$/),
  contact: z.string().trim().min(3).max(200),
});
const digits = (v) => String(v || "").replace(/\D/g, "");
async function findOwned(body) {
  const { reference, contact } = lookupBody.parse(body);
  const r = (await query(`SELECT id, contact_email, contact_phone FROM event_orders WHERE reference = $1`, [reference])).rows[0];
  const email = contact.toLowerCase();
  const phone = digits(contact);
  const ok = r && ((r.contact_email && r.contact_email.toLowerCase() === email) || (phone.length >= 6 && digits(r.contact_phone) === phone));
  if (!ok) throw new HttpError(404, "We couldn't find an order with those details");
  return r.id;
}

/** Customer-facing view of an order: no internal notes or ids; entry codes only once confirmed. */
function publicOrder(o) {
  return {
    reference: o.reference, status: o.status, event: { ...o.event }, contactName: o.contactName, contactEmail: o.contactEmail,
    contactPhone: o.contactPhone, organisation: o.organisation, currency: o.currency, totalCents: o.totalCents, ticketCount: o.ticketCount,
    notes: o.notes, cancelReason: o.cancelReason, createdAt: o.createdAt,
    items: o.items.map((i) => ({ name: i.name, unitPriceCents: i.unitPriceCents, quantity: i.quantity })),
    invoice: o.invoice ? { number: o.invoice.number, status: o.invoice.status, issuedAt: o.invoice.issuedAt, dueDate: o.invoice.dueDate, paidAt: o.invoice.paidAt } : null,
    tickets: o.status === "confirmed" ? o.tickets.map((t) => ({ code: t.displayCode, ticketName: t.ticketName, used: !!t.checkedInAt })) : [],
  };
}

const lookup = wrap(async (req, res) => res.json({ data: publicOrder(await orders.load(await findOwned(req.body))) }));
const lookupInvoice = wrap(async (req, res) => {
  const id = await findOwned(req.body);
  if (!(await orders.load(id)).invoice) throw new HttpError(404, "The invoice hasn't been issued yet");
  orders.sendPdf(res, await orders.buildInvoicePdf(id));
});
const lookupTickets = wrap(async (req, res) => orders.sendPdf(res, await orders.buildTicketsPdf(await findOwned(req.body)), "tickets-"));

module.exports = { listEvents, getEvent, order, lookup, lookupInvoice, lookupTickets };
