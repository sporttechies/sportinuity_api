// Shop team: what each vendor is owed and the payouts we record when we pay them (mounted under /api/shop/admin).
// Customers pay Sportinuity; we pay vendors by bank/M-Pesa ourselves and record it here. Nothing here moves money.
const { z } = require("zod");
const { query } = require("../../config/db");
const { HttpError } = require("../../shared/http-error");
const notify = require("../../shared/mail/notify");
const orders = require("./orders.controller");
const vo = require("./vendor.orders.controller");

const { wrap, tx, uuid, opt } = orders;
const vid = (v) => uuid(v, "Vendor not found");

const payoutOut = (p) => ({
  id: p.id, reference: p.reference, vendorId: p.vendor_id, vendorName: p.vendor_name, currency: String(p.currency).trim(), amountCents: Number(p.amount_cents),
  method: p.method, paymentReference: p.payment_reference, note: p.note, paidOn: p.paid_on, status: p.status, voidReason: p.void_reason, createdAt: p.created_at,
});
const PAYOUT_SQL = `SELECT p.*, p.paid_on::text AS paid_on, v.name AS vendor_name FROM shop_payouts p JOIN shop_vendors v ON v.id = p.vendor_id`;

/** One row per vendor and currency: pending / payable / paid. Vendors with nothing yet are left out. */
const balances = wrap(async (_req, res) => {
  const { rows } = await query(
    `SELECT v.id AS vendor_id, v.name, l.currency, l.status, sum(l.net_cents)::bigint AS total
       FROM shop_vendor_ledger l JOIN shop_vendors v ON v.id = l.vendor_id WHERE l.status <> 'void' GROUP BY v.id, v.name, l.currency, l.status ORDER BY v.name`);
  const map = new Map();
  for (const r of rows) {
    const key = `${r.vendor_id}|${r.currency}`;
    if (!map.has(key)) map.set(key, { vendorId: r.vendor_id, vendorName: r.name, currency: String(r.currency).trim(), pendingCents: 0, payableCents: 0, paidCents: 0 });
    map.get(key)[`${r.status}Cents`] = Number(r.total);
  }
  res.json({ data: [...map.values()] });
});

const ledger = wrap(async (req, res) => {
  const id = vid(req.params.id);
  if (!(await query(`SELECT 1 FROM shop_vendors WHERE id = $1`, [id])).rows.length) throw new HttpError(404, "Vendor not found");
  const [rows, pays] = await Promise.all([
    query(`${vo.LEDGER_SQL} WHERE l.vendor_id = $1 ORDER BY l.created_at DESC, l.id LIMIT 500`, [id]),
    query(`${PAYOUT_SQL} WHERE p.vendor_id = $1 ORDER BY p.created_at DESC LIMIT 200`, [id]),
  ]);
  res.json({ data: rows.rows.map((r) => ({ ...vo.entryOut(r), createdBy: r.created_by })), totals: await vo.totalsFor(id), payouts: pays.rows.map(payoutOut) });
});

const adjustBody = z.object({
  amountCents: z.coerce.number({ error: "Enter an amount" }).int().refine((n) => n !== 0, "The amount can't be zero").refine((n) => Math.abs(n) <= 1_000_000_000, "Too large"),
  currency: z.preprocess((v) => (typeof v === "string" ? v.trim().toUpperCase() : v), z.string().regex(/^[A-Z]{3}$/, "Use a 3-letter currency code")),
  note: z.string().trim().min(3, "Say what this is for").max(500),
});
/** Manual ledger line, e.g. a negative one to take back earnings on an order refunded after it was sent. */
const adjust = wrap(async (req, res) => {
  const id = vid(req.params.id);
  const b = adjustBody.parse(req.body);
  if (!(await query(`SELECT 1 FROM shop_vendors WHERE id = $1`, [id])).rows.length) throw new HttpError(404, "Vendor not found");
  const r = (await query(
    `INSERT INTO shop_vendor_ledger (vendor_id, kind, currency, net_cents, status, note, created_by) VALUES ($1,'adjustment',$2,$3,'payable',$4,$5) RETURNING id`,
    [id, b.currency, b.amountCents, b.note, req.user.id])).rows[0];
  const row = (await query(`${vo.LEDGER_SQL} WHERE l.id = $1`, [r.id])).rows[0];
  res.status(201).json({ data: vo.entryOut(row), totals: await vo.totalsFor(id) });
});

const payoutBody = z.object({
  entryIds: z.array(z.uuid()).min(1).max(500).optional(),
  currency: z.preprocess((v) => (typeof v === "string" && v.trim() ? v.trim().toUpperCase() : undefined), z.string().regex(/^[A-Z]{3}$/).optional()),
  method: opt(80),
  paymentReference: opt(120),
  note: opt(500),
  paidOn: z.preprocess((v) => (v === "" ? undefined : v), z.iso.date().optional()),
});
const createPayout = wrap(async (req, res) => {
  const id = vid(req.params.id);
  const b = payoutBody.parse(req.body ?? {});
  if (b.paidOn && b.paidOn > new Date().toISOString().slice(0, 10)) throw new HttpError(400, "The payout date can't be in the future");
  let pid;
  await tx(async (client) => {
    if (!(await client.query(`SELECT 1 FROM shop_vendors WHERE id = $1 FOR UPDATE`, [id])).rows.length) throw new HttpError(404, "Vendor not found");
    const rows = (await client.query(`SELECT id, currency, net_cents, status FROM shop_vendor_ledger WHERE vendor_id = $1 AND status = 'payable' ${b.entryIds ? "AND id = ANY($2)" : ""} ORDER BY id FOR UPDATE`, b.entryIds ? [id, b.entryIds] : [id])).rows;
    if (b.entryIds && rows.length !== new Set(b.entryIds).size) throw new HttpError(409, "Some of those earnings aren't ready to be paid out (they may already be paid).");
    const currencies = [...new Set(rows.map((r) => String(r.currency).trim()))];
    if (!rows.length) throw new HttpError(409, "Nothing is ready to pay out for this seller yet.");
    const currency = b.currency ?? (currencies.length === 1 ? currencies[0] : null);
    if (!currency) throw new HttpError(400, `This seller is owed in several currencies (${currencies.join(", ")}). Choose which one to pay out.`);
    const picked = rows.filter((r) => String(r.currency).trim() === currency);
    if (!picked.length) throw new HttpError(409, `Nothing is ready to pay out in ${currency}.`);
    if (b.entryIds && picked.length !== rows.length) throw new HttpError(400, "Pick earnings in one currency per payout.");
    const amount = picked.reduce((n, r) => n + Number(r.net_cents), 0);
    if (amount <= 0) throw new HttpError(409, "What's ready to pay out adds up to zero or less (adjustments), so there's nothing to pay.");
    const p = (await client.query(
      `INSERT INTO shop_payouts (reference, vendor_id, currency, amount_cents, method, payment_reference, note, paid_on, created_by)
       VALUES ('PO-' || nextval('public.shop_payout_seq')::text, $1,$2,$3,$4,$5,$6, COALESCE($7::date, CURRENT_DATE), $8) RETURNING id`,
      [id, currency, amount, b.method ?? null, b.paymentReference ?? null, b.note ?? null, b.paidOn ?? null, req.user.id])).rows[0];
    pid = p.id;
    await client.query(`UPDATE shop_vendor_ledger SET status = 'paid', payout_id = $2 WHERE id = ANY($1)`, [picked.map((r) => r.id), pid]);
  });
  const out = payoutOut((await query(`${PAYOUT_SQL} WHERE p.id = $1`, [pid])).rows[0]);
  notify.vendorPayout(out);
  res.status(201).json({ data: out });
});

const list = wrap(async (req, res) => {
  const vals = [], where = [];
  if (req.query.vendorId) { vals.push(vid(req.query.vendorId)); where.push(`p.vendor_id = $${vals.length}`); }
  const rows = (await query(`${PAYOUT_SQL} ${where.length ? "WHERE " + where.join(" AND ") : ""} ORDER BY p.created_at DESC LIMIT 300`, vals)).rows;
  res.json({ data: rows.map(payoutOut) });
});
const get = wrap(async (req, res) => {
  const id = uuid(req.params.payoutId, "Payout not found");
  const p = (await query(`${PAYOUT_SQL} WHERE p.id = $1`, [id])).rows[0];
  if (!p) throw new HttpError(404, "Payout not found");
  const rows = (await query(`${vo.LEDGER_SQL} WHERE l.payout_id = $1 ORDER BY l.created_at, l.id`, [id])).rows;
  res.json({ data: { ...payoutOut(p), entries: rows.map(vo.entryOut) } });
});
/** A payout recorded by mistake: void it and its earnings become payable again. */
const voidPayout = wrap(async (req, res) => {
  const id = uuid(req.params.payoutId, "Payout not found");
  const { reason } = z.object({ reason: z.string().trim().min(3, "Say why").max(500) }).parse(req.body);
  await tx(async (client) => {
    const p = (await client.query(`SELECT status FROM shop_payouts WHERE id = $1 FOR UPDATE`, [id])).rows[0];
    if (!p) throw new HttpError(404, "Payout not found");
    if (p.status === "void") throw new HttpError(409, "This payout is already void");
    await client.query(`UPDATE shop_payouts SET status = 'void', void_reason = $2 WHERE id = $1`, [id, reason]);
    await client.query(`UPDATE shop_vendor_ledger SET status = 'payable', payout_id = NULL WHERE payout_id = $1`, [id]);
  });
  res.json({ data: payoutOut((await query(`${PAYOUT_SQL} WHERE p.id = $1`, [id])).rows[0]) });
});

module.exports = { balances, ledger, adjust, createPayout, list, get, voidPayout };
