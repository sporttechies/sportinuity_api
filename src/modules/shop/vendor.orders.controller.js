// Vendor portal: the vendor's shipments (their part of customer orders), earnings and payouts. Everything is scoped to req.vendor.
// A vendor sees a shipment only once the customer's payment is confirmed, and never the customer's email or the order's other sellers.
const { z } = require("zod");
const { query } = require("../../config/db");
const { HttpError } = require("../../shared/http-error");
const orders = require("./orders.controller");

const { wrap, uuid, opt } = orders;

const ship = (r) => ({
  id: r.id, reference: r.reference, orderReference: r.order_reference, status: r.status, deliveryMethod: r.delivery_method,
  customer: { name: r.contact_name, phone: r.contact_phone },
  shipping: { address: r.ship_address, city: r.ship_city, country: r.ship_country, notes: r.ship_notes },
  currency: String(r.currency).trim(), subtotalCents: Number(r.subtotal_cents),
  earning: r.net_cents == null ? null : { grossCents: Number(r.gross_cents), commissionBps: r.commission_bps, commissionCents: Number(r.commission_cents), netCents: Number(r.net_cents), status: r.earning_status },
  trackingInfo: r.tracking_info, orderedAt: r.order_created_at, paidAt: r.paid_at, shippedAt: r.shipped_at, completedAt: r.completed_at,
  itemCount: Number(r.item_count ?? 0),
});
// Cancelled shipments are shown only if the customer had already paid for them.
const SQL = `
  SELECT s.*, o.reference AS order_reference, o.delivery_method, o.contact_name, o.contact_phone, o.ship_address, o.ship_city, o.ship_country, o.ship_notes, o.currency, o.created_at AS order_created_at,
         l.gross_cents, l.commission_bps, l.commission_cents, l.net_cents, l.status AS earning_status,
         (SELECT COALESCE(sum(quantity), 0) FROM shop_order_items i WHERE i.shipment_id = s.id) AS item_count
    FROM shop_shipments s JOIN shop_orders o ON o.id = s.order_id LEFT JOIN shop_vendor_ledger l ON l.shipment_id = s.id AND l.kind = 'sale'
   WHERE s.vendor_id = $1 AND s.paid_at IS NOT NULL`;

const list = wrap(async (req, res) => {
  const vals = [req.vendor.id];
  let extra = "";
  if (req.query.status) {
    const st = String(req.query.status).split(",").filter((x) => ["paid", "shipped", "completed", "cancelled"].includes(x));
    if (st.length) { vals.push(st); extra += ` AND s.status = ANY($${vals.length})`; }
  }
  if (req.query.q) { vals.push(`%${String(req.query.q).trim().slice(0, 80).replace(/[\\%_]/g, "\\$&")}%`); extra += ` AND (s.reference ILIKE $${vals.length} OR o.reference ILIKE $${vals.length} OR o.contact_name ILIKE $${vals.length})`; }
  const [rows, counts] = await Promise.all([
    query(`${SQL}${extra} ORDER BY (s.status = 'paid') DESC, s.created_at DESC LIMIT 200`, vals),
    query(`SELECT s.status, count(*)::int AS n FROM shop_shipments s WHERE s.vendor_id = $1 AND s.paid_at IS NOT NULL GROUP BY s.status`, [req.vendor.id]),
  ]);
  res.json({ data: rows.rows.map(ship), counts: Object.fromEntries(counts.rows.map((c) => [c.status, c.n])) });
});
const get = wrap(async (req, res) => {
  const sid = uuid(req.params.id, "Order not found");
  const r = (await query(`${SQL} AND s.id = $2`, [req.vendor.id, sid])).rows[0];
  if (!r) throw new HttpError(404, "Order not found");
  const items = (await query(`SELECT product_name, variant_name, sku, options, image_url, unit_price_cents, quantity FROM shop_order_items WHERE shipment_id = $1 ORDER BY product_name, variant_name, id`, [sid])).rows;
  res.json({ data: { ...ship(r), items: items.map((i) => ({ productName: i.product_name, variantName: i.variant_name, sku: i.sku, options: i.options, imageUrl: i.image_url, unitPriceCents: i.unit_price_cents, quantity: i.quantity })) } });
});

const shipBody = z.object({ trackingInfo: z.string().trim().min(2, "Add the courier and tracking number").max(500) });
const markShipped = wrap(async (req, res) => {
  const sid = uuid(req.params.id, "Order not found");
  const b = shipBody.parse(req.body);
  const r = (await query(`SELECT s.order_id, s.status FROM shop_shipments s WHERE s.id = $1 AND s.vendor_id = $2 AND s.paid_at IS NOT NULL`, [sid, req.vendor.id])).rows[0];
  if (!r) throw new HttpError(404, "Order not found");
  if (r.status !== "paid") throw new HttpError(409, r.status === "shipped" ? "This order is already marked as sent." : `This order is ${r.status}, so it can't be marked as sent.`);
  await orders.changeShipment({ orderId: r.order_id, shipmentId: sid, to: "shipped", actorId: req.user.id, tracking: b.trackingInfo, vendorId: req.vendor.id });
  res.json({ data: ship((await query(`${SQL} AND s.id = $2`, [req.vendor.id, sid])).rows[0]) });
});
const updateTracking = wrap(async (req, res) => {
  const sid = uuid(req.params.id, "Order not found");
  const b = shipBody.parse(req.body);
  const r = await query(`UPDATE shop_shipments SET tracking_info = $3, updated_at = now() WHERE id = $1 AND vendor_id = $2 AND status = 'shipped' RETURNING id`, [sid, req.vendor.id, b.trackingInfo]);
  if (!r.rows[0]) throw new HttpError(409, "Tracking can only be changed on an order that is marked as sent.");
  res.json({ data: ship((await query(`${SQL} AND s.id = $2`, [req.vendor.id, sid])).rows[0]) });
});

// ---- earnings
const entryOut = (r) => ({
  id: r.id, kind: r.kind, status: r.status, currency: String(r.currency).trim(), grossCents: Number(r.gross_cents), commissionBps: r.commission_bps, commissionCents: Number(r.commission_cents),
  netCents: Number(r.net_cents), note: r.note, shipmentReference: r.shipment_reference ?? null, orderReference: r.order_reference ?? null, payoutReference: r.payout_reference ?? null, createdAt: r.created_at,
});
const LEDGER_SQL = `SELECT l.*, s.reference AS shipment_reference, o.reference AS order_reference, p.reference AS payout_reference
  FROM shop_vendor_ledger l LEFT JOIN shop_shipments s ON s.id = l.shipment_id LEFT JOIN shop_orders o ON o.id = l.order_id LEFT JOIN shop_payouts p ON p.id = l.payout_id`;
/** Totals per currency: pending (not delivered yet), payable (delivered, not yet paid out) and paid out. Void rows are ignored. */
const totalsFor = async (vendorId) => {
  const { rows } = await query(`SELECT currency, status, sum(net_cents)::bigint AS total FROM shop_vendor_ledger WHERE vendor_id = $1 AND status <> 'void' GROUP BY currency, status`, [vendorId]);
  const out = {};
  for (const r of rows) { const c = String(r.currency).trim(); out[c] ??= { pendingCents: 0, payableCents: 0, paidCents: 0 }; out[c][`${r.status}Cents`] = Number(r.total); }
  return out;
};
const earnings = wrap(async (req, res) => {
  const vals = [req.vendor.id];
  let where = "WHERE l.vendor_id = $1";
  if (req.query.status && ["pending", "payable", "paid", "void"].includes(String(req.query.status))) { vals.push(String(req.query.status)); where += ` AND l.status = $2`; }
  const rows = (await query(`${LEDGER_SQL} ${where} ORDER BY l.created_at DESC, l.id LIMIT 300`, vals)).rows;
  res.json({ data: rows.map(entryOut), totals: await totalsFor(req.vendor.id) });
});
const payouts = wrap(async (req, res) => {
  const rows = (await query(`SELECT *, paid_on::text AS paid_on FROM shop_payouts WHERE vendor_id = $1 ORDER BY created_at DESC LIMIT 200`, [req.vendor.id])).rows;
  res.json({ data: rows.map((p) => ({ id: p.id, reference: p.reference, currency: String(p.currency).trim(), amountCents: Number(p.amount_cents), method: p.method, paymentReference: p.payment_reference, paidOn: p.paid_on, status: p.status, createdAt: p.created_at })) });
});

module.exports = { list, get, markShipped, updateTracking, earnings, payouts, entryOut, totalsFor, LEDGER_SQL };
