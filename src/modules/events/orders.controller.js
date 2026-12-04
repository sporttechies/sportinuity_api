// Event ticket orders (manager side): create for a customer, edit, status, invoice, e-tickets, door check-in.
const crypto = require("crypto");
const { z } = require("zod");
const { pool, query } = require("../../config/db");
const { HttpError } = require("../../shared/http-error");
const invoiceRepo = require("../invoices/invoices.repository");
const { renderInvoice } = require("../invoices/invoices.pdf");
const { renderTickets } = require("./tickets.pdf");
const notify = require("../../shared/mail/notify");

const blank = (v) => (v === "" ? null : v);
const opt = (max) => z.preprocess(blank, z.string().trim().max(max).nullable().optional());
const HELD = ["pending", "confirmed"]; // statuses that hold tickets

const createBody = z.object({
  contactName: z.string().trim().min(2, "Enter the buyer's name").max(120),
  contactEmail: z.preprocess(blank, z.string().trim().toLowerCase().email("Enter a valid email").max(200).nullable().optional()),
  contactPhone: opt(40),
  organisation: opt(160),
  notes: opt(2000),
  items: z.array(z.object({
    ticketTypeId: z.uuid({ error: "Choose a ticket type" }),
    quantity: z.coerce.number({ error: "Enter how many tickets" }).int().min(1, "Choose at least one ticket").max(100),
  })).min(1, "Choose at least one ticket").max(20),
});
const patchBody = z.object({
  contactName: createBody.shape.contactName.optional(),
  contactEmail: createBody.shape.contactEmail.optional(),
  contactPhone: createBody.shape.contactPhone.optional(),
  organisation: createBody.shape.organisation.optional(),
  notes: createBody.shape.notes.optional(),
  managerNotes: opt(2000),
});
const needsContact = (b) => {
  if (!b.contactEmail && !b.contactPhone) throw new HttpError(400, "Enter an email or a phone number for the buyer");
};

const wrap = (fn) => async (req, res, next) => {
  try {
    await fn(req, res);
  } catch (error) {
    next(error);
  }
};
const uuid = (v, msg = "Order not found") => z.uuid({ error: msg }).parse(v);

async function tx(fn) {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const out = await fn(client);
    await client.query("COMMIT");
    return out;
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}

const SELECT = `o.*, e.title AS event_title, e.slug AS event_slug, e.venue AS event_venue, e.city AS event_city,
  e.start_date::text AS event_start, e.end_date::text AS event_end, e.start_time AS event_time, o.invoice_due_date::text AS due_date,
  (SELECT COALESCE(sum(quantity), 0)::int FROM event_order_items i WHERE i.order_id = o.id) AS ticket_count`;
const FROM = `FROM event_orders o JOIN events e ON e.id = o.event_id`;

const invoiceOf = (r) =>
  r.invoice_number
    ? { number: r.invoice_number, status: r.invoice_voided_at ? "void" : r.invoice_paid_at ? "paid" : "issued", issuedAt: r.invoice_issued_at, dueDate: r.due_date, paidAt: r.invoice_paid_at, voidedAt: r.invoice_voided_at }
    : null;

const serialize = (r, extra = {}) => ({
  id: r.id, reference: r.reference, status: r.status, eventId: r.event_id,
  event: { title: r.event_title, slug: r.event_slug, venue: r.event_venue, city: r.event_city, startDate: r.event_start, endDate: r.event_end, startTime: r.event_time ? String(r.event_time).slice(0, 5) : null },
  contactName: r.contact_name, contactEmail: r.contact_email, contactPhone: r.contact_phone, organisation: r.organisation,
  currency: String(r.currency).trim(), totalCents: Number(r.total_cents), ticketCount: r.ticket_count,
  notes: r.notes, managerNotes: r.manager_notes, cancelReason: r.cancel_reason, invoice: invoiceOf(r), createdAt: r.created_at, updatedAt: r.updated_at, ...extra,
});

const pretty = (code) => `${code.slice(0, 5)}-${code.slice(5)}`;

async function load(orderId) {
  const { rows } = await query(`SELECT ${SELECT} ${FROM} WHERE o.id = $1`, [orderId]);
  if (!rows.length) throw new HttpError(404, "Order not found");
  const [items, tickets, events] = await Promise.all([
    query(`SELECT id, ticket_type_id, name, unit_price_cents, quantity FROM event_order_items WHERE order_id = $1 ORDER BY name, id`, [orderId]),
    query(`SELECT t.id, t.code, t.checked_in_at, i.name FROM event_tickets t JOIN event_order_items i ON i.id = t.item_id WHERE t.order_id = $1 ORDER BY i.name, t.code`, [orderId]),
    query(`SELECT e.id, e.action, e.note, e.created_at, a.display_name AS actor FROM event_order_events e LEFT JOIN auth_accounts a ON a.id = e.actor_account_id WHERE e.order_id = $1 ORDER BY e.created_at, e.id`, [orderId]),
  ]);
  return serialize(rows[0], {
    items: items.rows.map((x) => ({ id: x.id, ticketTypeId: x.ticket_type_id, name: x.name, unitPriceCents: x.unit_price_cents, quantity: x.quantity })),
    // Entry codes are only meaningful once the order is confirmed.
    tickets: tickets.rows.map((x) => ({ id: x.id, code: x.code, displayCode: pretty(x.code), ticketName: x.name, checkedInAt: x.checked_in_at })),
    events: events.rows.map((x) => ({ id: x.id, action: x.action, note: x.note, actorName: x.actor, createdAt: x.created_at })),
  });
}

const logEvent = (client, orderId, actorId, action, note) =>
  client.query(`INSERT INTO event_order_events (order_id, actor_account_id, action, note, created_at) VALUES ($1,$2,$3,$4, clock_timestamp())`, [orderId, actorId, action, note ?? null]);

const ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"; // no 0/O/1/I
const newCode = () => Array.from(crypto.randomBytes(10), (b) => ALPHABET[b % ALPHABET.length]).join("");

// ---- list / get ------------------------------------------------------------------
const list = wrap(async (req, res) => {
  const where = [];
  const vals = [];
  if (req.query.status) {
    const s = String(req.query.status).split(",").filter((x) => ["pending", "confirmed", "cancelled"].includes(x));
    if (s.length) { vals.push(s); where.push(`o.status = ANY($${vals.length})`); }
  }
  if (req.query.eventId) { vals.push(uuid(req.query.eventId, "Event not found")); where.push(`o.event_id = $${vals.length}`); }
  if (req.query.q) {
    vals.push(`%${String(req.query.q).trim().replace(/[\\%_]/g, "\\$&")}%`);
    where.push(`(o.reference ILIKE $${vals.length} OR o.contact_name ILIKE $${vals.length} OR o.contact_email ILIKE $${vals.length} OR o.organisation ILIKE $${vals.length} OR o.invoice_number ILIKE $${vals.length})`);
  }
  const clause = where.length ? `WHERE ${where.join(" AND ")}` : "";
  const limit = Math.min(Math.max(Number(req.query.limit) || 25, 1), 200);
  const offset = Math.max(Number(req.query.offset) || 0, 0);
  const [rows, total, counts] = await Promise.all([
    query(`SELECT ${SELECT} ${FROM} ${clause} ORDER BY o.created_at DESC LIMIT ${limit} OFFSET ${offset}`, vals),
    query(`SELECT count(*)::int AS n ${FROM} ${clause}`, vals),
    query(`SELECT status, count(*)::int AS n FROM event_orders GROUP BY status`),
  ]);
  res.json({ data: rows.rows.map((r) => serialize(r)), total: total.rows[0].n, counts: Object.fromEntries(counts.rows.map((c) => [c.status, c.n])) });
});
const get = wrap(async (req, res) => res.json({ data: await load(uuid(req.params.id)) }));

// ---- create ----------------------------------------------------------------------
/**
 * Creates an order and its tickets, returning the order id. `online` applies the public rules (sales window,
 * per-order limit, event still to come). Free orders are confirmed at once; paid ones wait for payment.
 */
async function createOrder(eventId, b, { actorId = null, online = false } = {}) {
  needsContact(b);
  return tx(async (client) => {
    const ev = (await client.query(`SELECT id, status, currency, end_date::text AS end_date FROM events WHERE id = $1 FOR UPDATE`, [eventId])).rows[0];
    if (!ev) throw new HttpError(404, "Event not found");
    if (ev.status !== "published") throw new HttpError(409, "Tickets can only be sold for a published event");
    const today = new Date().toISOString().slice(0, 10);
    if (online && ev.end_date < today) throw new HttpError(409, "This event has ended");

    const wanted = new Map();
    for (const it of b.items) wanted.set(it.ticketTypeId, (wanted.get(it.ticketTypeId) ?? 0) + it.quantity);
    const types = (await client.query(
      `SELECT t.id, t.name, t.price_cents, t.capacity, t.max_per_order, t.active, t.sales_start::text AS s, t.sales_end::text AS e,
              (SELECT COALESCE(sum(i.quantity), 0)::int FROM event_order_items i JOIN event_orders o ON o.id = i.order_id WHERE i.ticket_type_id = t.id AND o.status = ANY($2)) AS sold
         FROM event_ticket_types t WHERE t.event_id = $1 AND t.id = ANY($3)`,
      [eventId, HELD, [...wanted.keys()]],
    )).rows;
    if (types.length !== wanted.size) throw new HttpError(400, "One of those ticket types isn't part of this event");

    let total = 0;
    let count = 0;
    for (const t of types) {
      const qty = wanted.get(t.id);
      if (!t.active) throw new HttpError(409, `"${t.name}" isn't on sale`);
      if (online) {
        if ((t.s && t.s > today) || (t.e && t.e < today)) throw new HttpError(409, `"${t.name}" isn't on sale right now`);
        if (qty > t.max_per_order) throw new HttpError(400, `You can buy up to ${t.max_per_order} "${t.name}" tickets per order`);
      }
      if (t.capacity != null && qty > t.capacity - t.sold) {
        const left = Math.max(t.capacity - t.sold, 0);
        throw new HttpError(409, left === 0 ? `"${t.name}" is sold out` : `Only ${left} "${t.name}" ticket${left === 1 ? "" : "s"} left`);
      }
      total += qty * t.price_cents;
      count += qty;
    }
    if (count > 100) throw new HttpError(400, "An order can have up to 100 tickets");

    const status = total === 0 ? "confirmed" : "pending";
    const { rows } = await client.query(
      `INSERT INTO event_orders (reference, event_id, contact_name, contact_email, contact_phone, organisation, status, currency, total_cents, notes, created_by)
       VALUES ('EO-' || nextval('public.event_order_seq')::text, $1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING id`,
      [eventId, b.contactName, b.contactEmail ?? null, b.contactPhone ?? null, b.organisation ?? null, status, ev.currency, total, b.notes ?? null, actorId],
    );
    const orderId = rows[0].id;
    for (const t of types) {
      const qty = wanted.get(t.id);
      const item = (await client.query(
        `INSERT INTO event_order_items (order_id, ticket_type_id, name, unit_price_cents, quantity) VALUES ($1,$2,$3,$4,$5) RETURNING id`,
        [orderId, t.id, t.name, t.price_cents, qty],
      )).rows[0];
      for (let n = 0; n < qty; n++) await client.query(`INSERT INTO event_tickets (order_id, item_id, code) VALUES ($1,$2,$3)`, [orderId, item.id, newCode()]);
    }
    await logEvent(client, orderId, actorId, "created", online ? "Ordered online by the customer" : "Order created by STL");
    if (status === "confirmed") await logEvent(client, orderId, actorId, "confirmed", "Free tickets are confirmed automatically");
    return orderId;
  });
}

const create = wrap(async (req, res) => {
  const eventId = uuid(req.params.id, "Event not found");
  const id = await createOrder(eventId, createBody.parse(req.body), { actorId: req.user.id });
  const order = await load(id);
  if (order.status === "confirmed") sendConfirmed(order);
  res.status(201).json({ data: order });
});

// ---- edit ------------------------------------------------------------------------
const COLS = { contactName: "contact_name", contactEmail: "contact_email", contactPhone: "contact_phone", organisation: "organisation", notes: "notes", managerNotes: "manager_notes" };
const update = wrap(async (req, res) => {
  const oid = uuid(req.params.id);
  const cur = (await query(`SELECT contact_email, contact_phone FROM event_orders WHERE id = $1`, [oid])).rows[0];
  if (!cur) throw new HttpError(404, "Order not found");
  const p = patchBody.parse(req.body);
  const sets = [];
  const vals = [oid];
  for (const [k, col] of Object.entries(COLS)) {
    if (p[k] === undefined) continue;
    vals.push(p[k] ?? null);
    sets.push(`${col} = $${vals.length}`);
  }
  if (!sets.length) throw new HttpError(400, "Nothing to update");
  needsContact({
    contactEmail: p.contactEmail === undefined ? cur.contact_email : p.contactEmail,
    contactPhone: p.contactPhone === undefined ? cur.contact_phone : p.contactPhone,
  });
  await query(`UPDATE event_orders SET ${sets.join(", ")}, updated_at = now() WHERE id = $1`, vals);
  res.json({ data: await load(oid) });
});

// ---- status ----------------------------------------------------------------------
const MOVES = { pending: ["confirmed", "cancelled"], confirmed: ["cancelled"], cancelled: [] };
const setStatus = wrap(async (req, res) => {
  const oid = uuid(req.params.id);
  const { status, reason } = z.object({ status: z.enum(["confirmed", "cancelled"]), reason: opt(500) }).parse(req.body);
  await tx(async (client) => {
    const cur = (await client.query(`SELECT status, invoice_number, invoice_paid_at, invoice_voided_at FROM event_orders WHERE id = $1 FOR UPDATE`, [oid])).rows[0];
    if (!cur) throw new HttpError(404, "Order not found");
    if (!MOVES[cur.status].includes(status)) throw new HttpError(409, `A ${cur.status} order can't become ${status}`);
    let voided = false;
    if (status === "cancelled") {
      if (cur.invoice_paid_at) throw new HttpError(409, "This order's invoice is paid. Mark it unpaid (after any refund) before cancelling.");
      const used = (await client.query(`SELECT 1 FROM event_tickets WHERE order_id = $1 AND checked_in_at IS NOT NULL LIMIT 1`, [oid])).rows.length;
      if (used) throw new HttpError(409, "Some of these tickets have already been used at the door");
      voided = !!cur.invoice_number && !cur.invoice_voided_at;
    }
    await client.query(
      `UPDATE event_orders SET status = $2, cancel_reason = CASE WHEN $2 = 'cancelled' THEN $3 ELSE cancel_reason END,
              invoice_voided_at = CASE WHEN $4 THEN now() ELSE invoice_voided_at END, updated_at = now() WHERE id = $1`,
      [oid, status, reason ?? null, voided],
    );
    await logEvent(client, oid, req.user.id, status, reason);
    if (voided) await logEvent(client, oid, req.user.id, "invoice_voided", `Invoice ${cur.invoice_number} voided with the cancellation`);
  });
  const done = await load(oid);
  if (status === "confirmed") sendConfirmed(done);
  else notify.eventOrderCancelled(done, reason);
  res.json({ data: done });
});

// ---- invoice ---------------------------------------------------------------------
const issueInvoice = wrap(async (req, res) => {
  const oid = uuid(req.params.id);
  const { dueDate } = z.object({ dueDate: z.preprocess(blank, z.iso.date().nullable().optional()) }).parse(req.body ?? {});
  const settings = await invoiceRepo.getSettings();
  await tx(async (client) => {
    const cur = (await client.query(`SELECT status, total_cents, invoice_number, contact_name, contact_email, organisation FROM event_orders WHERE id = $1 FOR UPDATE`, [oid])).rows[0];
    if (!cur) throw new HttpError(404, "Order not found");
    if (!["pending", "confirmed"].includes(cur.status)) throw new HttpError(409, `A ${cur.status} order can't be invoiced`);
    if (cur.invoice_number) throw new HttpError(409, "An invoice has already been issued for this order");
    if (Number(cur.total_cents) <= 0) throw new HttpError(400, "Free orders don't need an invoice");
    if (dueDate && dueDate < new Date().toISOString().slice(0, 10)) throw new HttpError(400, "The due date can't be in the past");
    const year = new Date().getUTCFullYear();
    const counter = await client.query(
      `INSERT INTO invoice_counters (year, last_number) VALUES ($1, 1) ON CONFLICT (year) DO UPDATE SET last_number = invoice_counters.last_number + 1 RETURNING last_number`, [year],
    );
    const number = `INV-${year}-${String(counter.rows[0].last_number).padStart(4, "0")}`;
    const snapshot = {
      issuer: {
        companyName: settings.company_name, companyAddress: settings.company_address, companyEmail: settings.company_email,
        companyPhone: settings.company_phone, taxNumber: settings.tax_number, paymentInstructions: settings.payment_instructions,
        invoiceFooter: settings.invoice_footer, bankName: settings.bank_name, bankAccountName: settings.bank_account_name,
        bankAccountNumber: settings.bank_account_number, bankSwiftCode: settings.bank_swift_code,
      },
      billTo: { teamName: cur.organisation || cur.contact_name, contactName: cur.organisation ? cur.contact_name : null, contactEmail: cur.contact_email },
    };
    await client.query(
      `UPDATE event_orders SET invoice_number = $2, invoice_issued_at = now(), invoice_due_date = COALESCE($3::date, CURRENT_DATE + $4::int),
              invoice_snapshot = $5, updated_at = now() WHERE id = $1`,
      [oid, number, dueDate ?? null, settings.payment_terms_days, JSON.stringify(snapshot)],
    );
    await logEvent(client, oid, req.user.id, "invoice_issued", `Invoice ${number} issued`);
  });
  const done = await load(oid);
  if (done.contactEmail) buildInvoicePdf(oid).then(({ pdf }) => notify.eventOrderInvoice(done, pdf)).catch((e) => console.error("[notify] order invoice failed:", e.message));
  res.json({ data: done });
});

/** Paying the invoice confirms a pending order, which releases the e-tickets. */
const markPaid = (paid) => wrap(async (req, res) => {
  const oid = uuid(req.params.id);
  let confirmedNow = false;
  await tx(async (client) => {
    const cur = (await client.query(`SELECT status, invoice_number, invoice_paid_at, invoice_voided_at FROM event_orders WHERE id = $1 FOR UPDATE`, [oid])).rows[0];
    if (!cur) throw new HttpError(404, "Order not found");
    if (!cur.invoice_number || cur.invoice_voided_at) throw new HttpError(409, "There's no open invoice on this order");
    if (paid && cur.invoice_paid_at) throw new HttpError(409, "The invoice is already marked paid");
    if (!paid && !cur.invoice_paid_at) throw new HttpError(409, "The invoice isn't marked paid");
    await client.query(`UPDATE event_orders SET invoice_paid_at = ${paid ? "now()" : "NULL"}, updated_at = now() WHERE id = $1`, [oid]);
    await logEvent(client, oid, req.user.id, paid ? "invoice_paid" : "invoice_unpaid", `Invoice ${cur.invoice_number} ${paid ? "marked paid" : "marked unpaid"}`);
    if (paid && cur.status === "pending") {
      await client.query(`UPDATE event_orders SET status = 'confirmed' WHERE id = $1`, [oid]);
      await logEvent(client, oid, req.user.id, "confirmed", "Confirmed on payment");
      confirmedNow = true;
    }
  });
  const done = await load(oid);
  if (confirmedNow) sendConfirmed(done);
  res.json({ data: done });
});

async function buildInvoicePdf(oid) {
  const { rows } = await query(`SELECT ${SELECT} ${FROM} WHERE o.id = $1`, [oid]);
  const r = rows[0];
  if (!r) throw new HttpError(404, "Order not found");
  if (!r.invoice_number) throw new HttpError(404, "The invoice hasn't been issued yet");
  const items = (await query(`SELECT name, unit_price_cents, quantity FROM event_order_items WHERE order_id = $1 ORDER BY name, id`, [oid])).rows.map((i) => ({
    description: `${i.name} - ${r.event_title}`, quantity: i.quantity, unit_price: i.unit_price_cents / 100, line_total: (i.quantity * i.unit_price_cents) / 100,
  }));
  const total = Number(r.total_cents) / 100;
  const pdf = await renderInvoice({
    invoice_number: r.invoice_number, status: r.invoice_voided_at ? "void" : r.invoice_paid_at ? "paid" : "issued",
    reference: r.reference, event_name: r.event_title, origin: null, destination: r.event_city,
    departure_date: r.event_start, return_date: r.event_end, issue_date: r.invoice_issued_at ? new Date(r.invoice_issued_at).toISOString().slice(0, 10) : null,
    due_date: r.due_date, currency: String(r.currency).trim(), items, subtotal: total, tax_rate: 0, tax_amount: 0, total, notes: null,
    void_reason: r.cancel_reason, snapshot: r.invoice_snapshot,
  }, null);
  return { pdf, number: r.invoice_number };
}

async function buildTicketsPdf(oid) {
  const o = await load(oid);
  if (o.status !== "confirmed") throw new HttpError(409, o.status === "pending" ? "Tickets are released once the order is confirmed" : "This order was cancelled");
  const pdf = await renderTickets({
    reference: o.reference, contactName: o.contactName, event: o.event,
    tickets: o.tickets.map((t) => ({ code: t.code, name: t.ticketName })),
  });
  return { pdf, number: o.reference };
}

const sendPdf = (res, { pdf, number }, prefix = "") => {
  res.set({ "Content-Type": "application/pdf", "Content-Disposition": `inline; filename="${prefix}${number}.pdf"`, "Cache-Control": "private, no-store", "Content-Length": pdf.length });
  res.send(pdf);
};
const invoicePdf = wrap(async (req, res) => sendPdf(res, await buildInvoicePdf(uuid(req.params.id))));
const ticketsPdf = wrap(async (req, res) => sendPdf(res, await buildTicketsPdf(uuid(req.params.id)), "tickets-"));

/** Emails the customer their e-tickets once an order is confirmed. */
function sendConfirmed(order) {
  if (!order.contactEmail) return;
  buildTicketsPdf(order.id).then(({ pdf }) => notify.eventOrderConfirmed(order, pdf)).catch((e) => console.error("[notify] order tickets failed:", e.message));
}

// ---- door check-in ---------------------------------------------------------------
const checkIn = wrap(async (req, res) => {
  const { code, eventId } = z.object({
    code: z.string().trim().min(6, "Enter the ticket code").max(30).transform((s) => s.toUpperCase().replace(/[^A-Z0-9]/g, "")),
    eventId: z.preprocess(blank, z.uuid().nullable().optional()),
  }).parse(req.body);
  const out = await tx(async (client) => {
    const t = (await client.query(
      `SELECT t.id, t.checked_in_at, i.name AS ticket_name, o.reference, o.status, o.contact_name, o.event_id, e.title AS event_title
         FROM event_tickets t JOIN event_order_items i ON i.id = t.item_id JOIN event_orders o ON o.id = t.order_id JOIN events e ON e.id = o.event_id
        WHERE t.code = $1 FOR UPDATE OF t`, [code],
    )).rows[0];
    if (!t) throw new HttpError(404, "No ticket has that code");
    const info = { ticketName: t.ticket_name, orderReference: t.reference, holderName: t.contact_name, eventTitle: t.event_title };
    if (eventId && t.event_id !== eventId) throw new HttpError(409, `This ticket is for ${t.event_title}`);
    if (t.status !== "confirmed") throw new HttpError(409, t.status === "pending" ? "This order isn't confirmed yet (awaiting payment)" : "This order was cancelled");
    if (t.checked_in_at) {
      const err = new HttpError(409, "This ticket has already been used");
      err.details = { ...info, checkedInAt: t.checked_in_at };
      throw err;
    }
    const upd = await client.query(`UPDATE event_tickets SET checked_in_at = now(), checked_in_by = $2 WHERE id = $1 RETURNING checked_in_at`, [t.id, req.user.id]);
    return { ...info, checkedInAt: upd.rows[0].checked_in_at };
  });
  res.json({ data: out });
});

module.exports = { sendConfirmed, createOrder, createBody, load, buildInvoicePdf, buildTicketsPdf, sendPdf, serialize, list, get, create, update, setStatus, issueInvoice, paid: markPaid(true), unpaid: markPaid(false), invoicePdf, ticketsPdf, checkIn };
