// Shop orders. Used by the shop manager API (/api/shop/admin/orders) and the public checkout (/api/shop/orders).
// Stock is taken when an order is placed and given back if it is cancelled. Payment is by invoice, paid offline.
const { z } = require("zod");
const { pool, query } = require("../../config/db");
const { HttpError } = require("../../shared/http-error");
const invoiceRepo = require("../invoices/invoices.repository");
const { renderInvoice } = require("../invoices/invoices.pdf");
const notify = require("../../shared/mail/notify");

const blank = (v) => (v === "" ? null : v);
const opt = (max) => z.preprocess(blank, z.string().trim().max(max).nullable().optional());
const wrap = (fn) => async (req, res, next) => {
  try { await fn(req, res); } catch (e) { next(e); }
};
const uuid = (v, msg = "Order not found") => z.uuid({ error: msg }).parse(v);
async function tx(fn) {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const out = await fn(client);
    await client.query("COMMIT");
    return out;
  } catch (e) {
    await client.query("ROLLBACK");
    throw e;
  } finally {
    client.release();
  }
}

// ---- settings
const settingsOut = (r) => ({
  currency: String(r.currency).trim(), deliveryEnabled: r.delivery_enabled, deliveryFeeCents: Number(r.delivery_fee_cents),
  freeDeliveryOverCents: r.free_delivery_over_cents == null ? null : Number(r.free_delivery_over_cents), deliveryInfo: r.delivery_info,
  pickupEnabled: r.pickup_enabled, pickupAddress: r.pickup_address, pickupInstructions: r.pickup_instructions,
});
async function getSettings(db = { query }) {
  return settingsOut((await db.query(`SELECT * FROM shop_settings WHERE id`)).rows[0]);
}
const settingsBody = z.object({
  currency: z.preprocess((v) => (typeof v === "string" ? v.trim().toUpperCase() : v), z.string().regex(/^[A-Z]{3}$/, "Use a 3-letter currency code")),
  deliveryEnabled: z.boolean(),
  deliveryFeeCents: z.coerce.number().int().min(0).max(100_000_000),
  freeDeliveryOverCents: z.preprocess((v) => (v === "" || v == null ? null : Number(v)), z.number().int().min(0).max(1_000_000_000).nullable()),
  deliveryInfo: opt(1000),
  pickupEnabled: z.boolean(),
  pickupAddress: opt(500),
  pickupInstructions: opt(1000),
}).refine((b) => b.deliveryEnabled || b.pickupEnabled, { message: "Turn on delivery, pickup or both" })
  .refine((b) => !b.pickupEnabled || !!b.pickupAddress, { message: "Enter the pickup address", path: ["pickupAddress"] });
const getSettingsH = wrap(async (_req, res) => res.json({ data: await getSettings() }));
const putSettings = wrap(async (req, res) => {
  const b = settingsBody.parse(req.body);
  await query(
    `UPDATE shop_settings SET currency=$1, delivery_enabled=$2, delivery_fee_cents=$3, free_delivery_over_cents=$4, delivery_info=$5,
            pickup_enabled=$6, pickup_address=$7, pickup_instructions=$8, updated_at=now() WHERE id`,
    [b.currency, b.deliveryEnabled, b.deliveryFeeCents, b.freeDeliveryOverCents, b.deliveryInfo ?? null, b.pickupEnabled, b.pickupAddress ?? null, b.pickupInstructions ?? null]);
  res.json({ data: await getSettings() });
});

// ---- serialising
const invoiceOf = (r) =>
  r.invoice_number
    ? { number: r.invoice_number, status: r.invoice_voided_at ? "void" : r.invoice_paid_at ? "paid" : "issued", issuedAt: r.invoice_issued_at, dueDate: r.due_date, paidAt: r.invoice_paid_at, voidedAt: r.invoice_voided_at }
    : null;
const SELECT = `o.*, o.invoice_due_date::text AS due_date, (SELECT COALESCE(sum(quantity), 0)::int FROM shop_order_items i WHERE i.order_id = o.id) AS item_count`;
const serialize = (r, extra = {}) => ({
  id: r.id, reference: r.reference, status: r.status, deliveryMethod: r.delivery_method,
  contactName: r.contact_name, contactEmail: r.contact_email, contactPhone: r.contact_phone,
  shipping: r.delivery_method === "delivery" ? { address: r.ship_address, city: r.ship_city, country: r.ship_country, notes: r.ship_notes } : null,
  currency: String(r.currency).trim(), subtotalCents: Number(r.subtotal_cents), deliveryFeeCents: Number(r.delivery_fee_cents), totalCents: Number(r.total_cents),
  itemCount: r.item_count, notes: r.notes, managerNotes: r.manager_notes, cancelReason: r.cancel_reason, trackingInfo: r.tracking_info,
  shippedAt: r.shipped_at, completedAt: r.completed_at, invoice: invoiceOf(r), customerId: r.customer_id, createdAt: r.created_at, updatedAt: r.updated_at, ...extra,
});

const shipmentOut = (x) => ({
  id: x.id, reference: x.reference, vendorId: x.vendor_id, sellerName: x.vendor_name ?? "Sportinuity", status: x.status, subtotalCents: Number(x.subtotal_cents),
  trackingInfo: x.tracking_info, paidAt: x.paid_at, shippedAt: x.shipped_at, completedAt: x.completed_at, cancelReason: x.cancel_reason,
  earning: x.vendor_id && x.net_cents != null ? { grossCents: Number(x.gross_cents), commissionBps: x.commission_bps, commissionCents: Number(x.commission_cents), netCents: Number(x.net_cents), status: x.earning_status } : null,
});

async function load(orderId, db = { query }) {
  const { rows } = await db.query(`SELECT ${SELECT} FROM shop_orders o WHERE o.id = $1`, [orderId]);
  if (!rows.length) throw new HttpError(404, "Order not found");
  const [items, events, shipments] = await Promise.all([
    db.query(`SELECT * FROM shop_order_items WHERE order_id = $1 ORDER BY product_name, variant_name, id`, [orderId]),
    db.query(`SELECT e.id, e.action, e.note, e.created_at, a.display_name AS actor FROM shop_order_events e LEFT JOIN auth_accounts a ON a.id = e.actor_account_id WHERE e.order_id = $1 ORDER BY e.created_at, e.id`, [orderId]),
    db.query(`SELECT s.*, v.name AS vendor_name, l.gross_cents, l.commission_bps, l.commission_cents, l.net_cents, l.status AS earning_status
                FROM shop_shipments s LEFT JOIN shop_vendors v ON v.id = s.vendor_id LEFT JOIN shop_vendor_ledger l ON l.shipment_id = s.id AND l.kind = 'sale'
               WHERE s.order_id = $1 ORDER BY s.reference`, [orderId]),
  ]);
  return serialize(rows[0], {
    items: items.rows.map((x) => ({
      id: x.id, productId: x.product_id, variantId: x.variant_id, productName: x.product_name, variantName: x.variant_name, sku: x.sku,
      options: x.options, imageUrl: x.image_url, unitPriceCents: x.unit_price_cents, quantity: x.quantity, shipmentId: x.shipment_id, vendorName: x.vendor_name,
    })),
    shipments: shipments.rows.map(shipmentOut),
    events: events.rows.map((x) => ({ id: x.id, action: x.action, note: x.note, actorName: x.actor, createdAt: x.created_at })),
  });
}
// clock_timestamp() (not now()) so several events in one transaction keep their order in the timeline.
const logEvent = (db, orderId, actorId, action, note) =>
  db.query(`INSERT INTO shop_order_events (order_id, actor_account_id, action, note, created_at) VALUES ($1,$2,$3,$4, clock_timestamp())`, [orderId, actorId, action, note ?? null]);

// ---- cart pricing (shared by the cart view and checkout)
const lineSchema = z.object({
  variantId: z.uuid({ error: "Choose a product option" }),
  quantity: z.coerce.number({ error: "Enter a quantity" }).int().min(1, "Quantity must be at least 1").max(100),
});
const MAX_LINES = 30;
const mergeLines = (items) => {
  const m = new Map();
  for (const it of items) m.set(it.variantId, (m.get(it.variantId) ?? 0) + it.quantity);
  return m;
};
const VARIANT_ROWS = `
  SELECT v.id, v.sku, v.name AS variant_name, v.options, v.price_cents, v.stock, v.track_stock, v.active,
         p.id AS product_id, p.name AS product_name, p.slug AS product_slug, p.status AS product_status, p.currency,
         (c.id IS NOT NULL AND NOT c.active) AS category_hidden,
         (vd.id IS NOT NULL AND vd.status <> 'approved') AS vendor_hidden,
         p.vendor_id, vd.name AS vendor_name, vd.commission_bps,
         (SELECT url FROM shop_product_images i WHERE i.product_id = p.id ORDER BY i.sort_order, i.created_at LIMIT 1) AS image_url
    FROM shop_variants v JOIN shop_products p ON p.id = v.product_id LEFT JOIN shop_categories c ON c.id = p.category_id LEFT JOIN shop_vendors vd ON vd.id = p.vendor_id`;

/** Works out what a delivery or pickup choice costs for a given subtotal. Throws if that choice isn't offered. */
function shippingFor(settings, method, subtotal, currency) {
  if (method === "pickup") {
    if (!settings.pickupEnabled) throw new HttpError(409, "Pickup isn't available. Please choose delivery.");
    return 0;
  }
  if (!settings.deliveryEnabled) throw new HttpError(409, "Delivery isn't available. Please choose pickup.");
  if (settings.currency !== currency) throw new HttpError(409, `Delivery isn't available for orders in ${currency}. Please choose pickup or contact us.`);
  return settings.freeDeliveryOverCents != null && subtotal >= settings.freeDeliveryOverCents ? 0 : settings.deliveryFeeCents;
}

const PICKUP_VENDOR_MSG = "Pickup is only available for items sold by Sportinuity. Please choose delivery.";

/** Prices a cart without changing anything. Lines that can't be bought come back with an `issue`. */
async function priceCart(items, method = null) {
  const wanted = mergeLines(items);
  const { rows } = await query(`${VARIANT_ROWS} WHERE v.id = ANY($1)`, [[...wanted.keys()]]);
  const byId = new Map(rows.map((r) => [r.id, r]));
  const lines = [...wanted].map(([variantId, quantity]) => {
    const r = byId.get(variantId);
    if (!r || !r.active || r.product_status !== "published" || r.category_hidden || r.vendor_hidden) return { variantId, quantity, issue: "This item isn't available any more" };
    const left = r.track_stock ? r.stock : null;
    const issue = left !== null && left === 0 ? "Out of stock" : left !== null && quantity > left ? `Only ${left} left` : null;
    return {
      variantId, quantity, issue, productName: r.product_name, productSlug: r.product_slug, variantName: r.variant_name, options: r.options, imageUrl: r.image_url,
      unitPriceCents: r.price_cents, lineTotalCents: r.price_cents * quantity, currency: String(r.currency).trim(), maxQuantity: left === null ? 100 : Math.min(left, 100),
      sellerName: r.vendor_name ?? null, vendorId: r.vendor_id ?? null,
    };
  });
  const good = lines.filter((l) => !l.issue);
  const currencies = [...new Set(good.map((l) => l.currency))];
  const subtotal = good.reduce((n, l) => n + l.lineTotalCents, 0);
  let deliveryFeeCents = null;
  let shippingIssue = null;
  if (method === "pickup" && good.some((l) => l.vendorId)) shippingIssue = PICKUP_VENDOR_MSG;
  else if (method && currencies.length === 1) {
    try { deliveryFeeCents = shippingFor(await getSettings(), method, subtotal, currencies[0]); } catch (e) { shippingIssue = e.message; }
  }
  return {
    lines, currency: currencies[0] ?? null, mixedCurrencies: currencies.length > 1, subtotalCents: subtotal, deliveryFeeCents, shippingIssue,
    totalCents: deliveryFeeCents === null ? subtotal : subtotal + deliveryFeeCents, ok: lines.length > 0 && lines.every((l) => !l.issue) && currencies.length === 1,
  };
}

/** Sportinuity's cut of a sale, rounded to the nearest cent. */
const commissionOf = (grossCents, bps) => Math.floor((Number(grossCents) * bps + 5000) / 10000);

// ---- create
const createBody = z.object({
  contactName: z.string().trim().min(2, "Enter your name").max(120),
  contactEmail: z.preprocess(blank, z.string().trim().toLowerCase().email("Enter a valid email").max(200).nullable().optional()),
  contactPhone: opt(40),
  deliveryMethod: z.enum(["delivery", "pickup"], { error: "Choose delivery or pickup" }),
  shipAddress: opt(300),
  shipCity: opt(120),
  shipCountry: opt(2),
  shipNotes: opt(500),
  notes: opt(2000),
  items: z.array(lineSchema).min(1, "Your cart is empty").max(MAX_LINES),
});

/** Creates an order, takes the stock and returns the order id. Everything happens in one transaction. */
async function createOrder(b, { actorId = null, customerId = null, online = false } = {}) {
  if (!b.contactEmail && !b.contactPhone) throw new HttpError(400, "Enter an email or a phone number so we can reach you");
  if (b.deliveryMethod === "delivery" && (!b.shipAddress || !b.shipCity)) throw new HttpError(400, "Enter the delivery address and city");
  return tx(async (client) => {
    const settings = await getSettings(client);
    const wanted = mergeLines(b.items);
    // Lock the variants in a fixed order so two checkouts can never deadlock or oversell.
    const rows = (await client.query(`${VARIANT_ROWS} WHERE v.id = ANY($1) ORDER BY v.id FOR UPDATE OF v`, [[...wanted.keys()]])).rows;
    if (rows.length !== wanted.size) throw new HttpError(409, "One of the items in your cart isn't available any more");
    const currencies = new Set(rows.map((r) => String(r.currency).trim()));
    if (currencies.size > 1) throw new HttpError(400, "Items priced in different currencies can't be ordered together");
    const currency = [...currencies][0];
    let subtotal = 0;
    for (const r of rows) {
      const qty = wanted.get(r.id);
      if (!r.active || r.product_status !== "published" || r.category_hidden || r.vendor_hidden) throw new HttpError(409, `"${r.product_name}" isn't available any more`);
      if (r.track_stock && qty > r.stock) {
        throw new HttpError(409, r.stock === 0 ? `"${r.product_name} (${r.variant_name})" is out of stock` : `Only ${r.stock} of "${r.product_name} (${r.variant_name})" left`);
      }
      subtotal += qty * r.price_cents;
    }
    if (b.deliveryMethod === "pickup" && rows.some((r) => r.vendor_id)) throw new HttpError(409, PICKUP_VENDOR_MSG);
    const fee = shippingFor(settings, b.deliveryMethod, subtotal, currency);
    const total = subtotal + fee;
    const delivery = b.deliveryMethod === "delivery";
    const { rows: created } = await client.query(
      `INSERT INTO shop_orders (reference, status, delivery_method, contact_name, contact_email, contact_phone, ship_address, ship_city, ship_country, ship_notes,
                                currency, subtotal_cents, delivery_fee_cents, total_cents, notes, customer_id, created_by)
       VALUES ('SO-' || nextval('public.shop_order_seq')::text, $1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16) RETURNING id, reference`,
      [total === 0 ? "paid" : "pending", b.deliveryMethod, b.contactName, b.contactEmail ?? null, b.contactPhone ?? null, delivery ? b.shipAddress : null, delivery ? b.shipCity : null,
        delivery ? (b.shipCountry ?? null) : null, delivery ? (b.shipNotes ?? null) : null, currency, subtotal, fee, total, b.notes ?? null, customerId, actorId],
    );
    const { id: orderId, reference } = created[0];
    // One shipment per seller (Sportinuity's own items first): each is sent, tracked and paid out on its own.
    const groups = new Map();
    for (const r of rows) {
      const key = r.vendor_id ?? "";
      if (!groups.has(key)) groups.set(key, { vendorId: r.vendor_id ?? null, vendorName: r.vendor_name ?? null, bps: r.commission_bps ?? 0, rows: [] });
      groups.get(key).rows.push(r);
    }
    const ordered = [...groups.values()].sort((a, b) => (a.vendorId ? 1 : 0) - (b.vendorId ? 1 : 0) || String(a.vendorName).localeCompare(String(b.vendorName)));
    for (const [n, g] of ordered.entries()) {
      const gross = g.rows.reduce((sum, r) => sum + wanted.get(r.id) * r.price_cents, 0);
      const shipmentStatus = total === 0 ? "paid" : "pending";
      const sh = (await client.query(
        `INSERT INTO shop_shipments (order_id, vendor_id, reference, status, subtotal_cents, paid_at) VALUES ($1,$2,$3,$4,$5, CASE WHEN $4 = 'paid' THEN now() END) RETURNING id`,
        [orderId, g.vendorId, `${reference}-S${n + 1}`, shipmentStatus, gross])).rows[0];
      if (g.vendorId) {
        const commission = commissionOf(gross, g.bps);
        await client.query(
          `INSERT INTO shop_vendor_ledger (vendor_id, kind, shipment_id, order_id, currency, gross_cents, commission_bps, commission_cents, net_cents, status)
           VALUES ($1,'sale',$2,$3,$4,$5,$6,$7,$8,'pending')`,
          [g.vendorId, sh.id, orderId, currency, gross, g.bps, commission, gross - commission]);
      }
      for (const r of g.rows) {
        const qty = wanted.get(r.id);
        await client.query(
          `INSERT INTO shop_order_items (order_id, shipment_id, vendor_id, vendor_name, product_id, variant_id, product_name, variant_name, sku, options, image_url, unit_price_cents, quantity)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)`,
          [orderId, sh.id, g.vendorId, g.vendorName, r.product_id, r.id, r.product_name, r.variant_name, r.sku, r.options, r.image_url, r.price_cents, qty]);
        if (r.track_stock) {
          const next = r.stock - qty;
          await client.query(`UPDATE shop_variants SET stock = $2, updated_at = now() WHERE id = $1`, [r.id, next]);
          await client.query(`INSERT INTO shop_stock_movements (variant_id, delta, balance_after, reason, note, order_id, created_by) VALUES ($1,$2,$3,'sale',$4,$5,$6)`, [r.id, -qty, next, `Order ${reference}`, orderId, actorId]);
        }
      }
    }
    if (ordered.length > 1) await logEvent(client, orderId, actorId, "split", `Order split into ${ordered.length} shipments, one per seller`);
    await logEvent(client, orderId, actorId, "created", online ? "Ordered online by the customer" : "Order created by the shop team");
    if (total === 0) await logEvent(client, orderId, actorId, "paid", "Nothing to pay, so the order is paid automatically");
    return orderId;
  });
}

// ---- manager list / get / create / edit
const list = wrap(async (req, res) => {
  const where = [], vals = [];
  if (req.query.status) {
    const s = String(req.query.status).split(",").filter((x) => ["pending", "paid", "shipped", "completed", "cancelled"].includes(x));
    if (s.length) { vals.push(s); where.push(`o.status = ANY($${vals.length})`); }
  }
  if (req.query.vendorId) { vals.push(uuid(req.query.vendorId, "Vendor not found")); where.push(`EXISTS (SELECT 1 FROM shop_shipments s WHERE s.order_id = o.id AND s.vendor_id = $${vals.length})`); }
  if (req.query.deliveryMethod && ["delivery", "pickup"].includes(String(req.query.deliveryMethod))) { vals.push(String(req.query.deliveryMethod)); where.push(`o.delivery_method = $${vals.length}`); }
  if (req.query.q) {
    vals.push(`%${String(req.query.q).trim().slice(0, 80).replace(/[\\%_]/g, "\\$&")}%`);
    where.push(`(o.reference ILIKE $${vals.length} OR o.contact_name ILIKE $${vals.length} OR o.contact_email ILIKE $${vals.length} OR o.contact_phone ILIKE $${vals.length} OR o.invoice_number ILIKE $${vals.length})`);
  }
  const clause = where.length ? `WHERE ${where.join(" AND ")}` : "";
  const limit = Math.min(Math.max(Number(req.query.limit) || 25, 1), 200);
  const offset = Math.max(Number(req.query.offset) || 0, 0);
  const [rows, total, counts] = await Promise.all([
    query(`SELECT ${SELECT} FROM shop_orders o ${clause} ORDER BY o.created_at DESC LIMIT ${limit} OFFSET ${offset}`, vals),
    query(`SELECT count(*)::int AS n FROM shop_orders o ${clause}`, vals),
    query(`SELECT status, count(*)::int AS n FROM shop_orders GROUP BY status`),
  ]);
  res.json({ data: rows.rows.map((r) => serialize(r)), total: total.rows[0].n, counts: Object.fromEntries(counts.rows.map((c) => [c.status, c.n])) });
});
const get = wrap(async (req, res) => res.json({ data: await load(uuid(req.params.id)) }));

const create = wrap(async (req, res) => {
  const id = await createOrder(createBody.parse(req.body), { actorId: req.user.id });
  const order = await load(id);
  notify.shopOrderCreated(order);
  if (order.status === "paid") notify.vendorShipmentsPaid(order);
  res.status(201).json({ data: order });
});

const COLS = {
  contactName: "contact_name", contactEmail: "contact_email", contactPhone: "contact_phone", shipAddress: "ship_address", shipCity: "ship_city",
  shipCountry: "ship_country", shipNotes: "ship_notes", notes: "notes", managerNotes: "manager_notes", trackingInfo: "tracking_info",
};
const patchBody = z.object({
  contactName: createBody.shape.contactName.optional(), contactEmail: createBody.shape.contactEmail.optional(), contactPhone: createBody.shape.contactPhone.optional(),
  shipAddress: opt(300), shipCity: opt(120), shipCountry: opt(2), shipNotes: opt(500), notes: opt(2000), managerNotes: opt(2000), trackingInfo: opt(500),
});
const update = wrap(async (req, res) => {
  const oid = uuid(req.params.id);
  const cur = (await query(`SELECT status, delivery_method, contact_email, contact_phone, ship_address, ship_city FROM shop_orders WHERE id = $1`, [oid])).rows[0];
  if (!cur) throw new HttpError(404, "Order not found");
  if (["cancelled", "completed"].includes(cur.status)) throw new HttpError(409, `A ${cur.status} order can't be edited`);
  const p = patchBody.parse(req.body);
  const pick = (k, col) => (p[k] === undefined ? cur[col] : p[k]);
  if (!pick("contactEmail", "contact_email") && !pick("contactPhone", "contact_phone")) throw new HttpError(400, "Keep an email or a phone number on the order");
  if (cur.delivery_method === "delivery" && (!pick("shipAddress", "ship_address") || !pick("shipCity", "ship_city"))) throw new HttpError(400, "A delivery order needs an address and city");
  if (cur.delivery_method === "pickup" && (p.shipAddress || p.shipCity)) throw new HttpError(400, "This is a pickup order, so it has no delivery address");
  const sets = [], vals = [oid];
  for (const [k, col] of Object.entries(COLS)) {
    if (p[k] === undefined) continue;
    vals.push(p[k] ?? null);
    sets.push(`${col} = $${vals.length}`);
  }
  if (!sets.length) throw new HttpError(400, "Nothing to update");
  await query(`UPDATE shop_orders SET ${sets.join(", ")}, updated_at = now() WHERE id = $1`, vals);
  res.json({ data: await load(oid) });
});

// ---- status
// An order's status follows its shipments: paid until everything non-cancelled has been sent, then shipped, then completed.
const MOVES = { pending: ["paid", "cancelled"], paid: ["shipped", "cancelled"], shipped: ["completed", "paid"], completed: [], cancelled: [] };
const SHIP_MOVES = { pending: ["paid", "cancelled"], paid: ["shipped", "cancelled"], shipped: ["completed", "paid"], completed: [], cancelled: [] };

/** Gives the stock of cancelled items back (a whole order, or one shipment). Rows are locked in id order, like checkout. */
async function restock(client, orderId, reference, actorId, shipmentId = null) {
  const items = (await client.query(
    `SELECT variant_id, sum(quantity)::int AS qty FROM shop_order_items WHERE order_id = $1 AND variant_id IS NOT NULL ${shipmentId ? "AND shipment_id = $2" : ""} GROUP BY variant_id ORDER BY variant_id`,
    shipmentId ? [orderId, shipmentId] : [orderId])).rows;
  for (const it of items) {
    const v = (await client.query(`SELECT stock, track_stock FROM shop_variants WHERE id = $1 FOR UPDATE`, [it.variant_id])).rows[0];
    if (!v || !v.track_stock) continue;
    const next = v.stock + it.qty;
    await client.query(`UPDATE shop_variants SET stock = $2, updated_at = now() WHERE id = $1`, [it.variant_id, next]);
    await client.query(`INSERT INTO shop_stock_movements (variant_id, delta, balance_after, reason, note, order_id, created_by) VALUES ($1,$2,$3,'return',$4,$5,$6)`, [it.variant_id, it.qty, next, `Order ${reference} cancelled`, orderId, actorId]);
  }
}

/** Moves one shipment (already locked and checked by the caller) and keeps stock and the vendor's earnings in step. */
async function moveShipment(client, ship, to, { orderId, reference, actorId, tracking = null, reason = null }) {
  if (!SHIP_MOVES[ship.status].includes(to)) throw new HttpError(409, `A ${ship.status} shipment can't become ${to}`);
  await client.query(
    `UPDATE shop_shipments SET status = $2,
            paid_at = CASE WHEN $2 = 'paid' AND paid_at IS NULL THEN now() ELSE paid_at END,
            shipped_at = CASE WHEN $2 = 'shipped' THEN now() WHEN $2 = 'paid' THEN NULL ELSE shipped_at END,
            completed_at = CASE WHEN $2 = 'completed' THEN now() ELSE completed_at END,
            tracking_info = CASE WHEN $2 = 'shipped' AND $3::text IS NOT NULL THEN $3 ELSE tracking_info END,
            cancel_reason = CASE WHEN $2 = 'cancelled' THEN $4 ELSE cancel_reason END, updated_at = now() WHERE id = $1`,
    [ship.id, to, tracking, reason]);
  if (to === "cancelled") {
    await restock(client, orderId, reference, actorId, ship.id);
    await client.query(`UPDATE shop_vendor_ledger SET status = 'void' WHERE shipment_id = $1 AND kind = 'sale' AND status = 'pending'`, [ship.id]);
  }
  if (to === "completed") await client.query(`UPDATE shop_vendor_ledger SET status = 'payable' WHERE shipment_id = $1 AND kind = 'sale' AND status = 'pending'`, [ship.id]);
}
const lockShipments = async (client, orderId) => (await client.query(`SELECT * FROM shop_shipments WHERE order_id = $1 ORDER BY id FOR UPDATE`, [orderId])).rows;

/** After a shipment changes, bring the order's own status in line. Returns the new status if it changed. */
async function syncOrder(client, orderId, actorId) {
  const o = (await client.query(`SELECT status FROM shop_orders WHERE id = $1 FOR UPDATE`, [orderId])).rows[0];
  if (!o || !["paid", "shipped", "completed"].includes(o.status)) return null;
  const live = (await client.query(`SELECT status FROM shop_shipments WHERE order_id = $1 AND status <> 'cancelled'`, [orderId])).rows;
  if (!live.length) return null;
  const next = live.every((x) => x.status === "completed") ? "completed" : live.every((x) => ["shipped", "completed"].includes(x.status)) ? "shipped" : "paid";
  if (next === o.status) return null;
  await client.query(
    `UPDATE shop_orders SET status = $2, shipped_at = CASE WHEN $2 = 'shipped' THEN now() WHEN $2 = 'paid' THEN NULL ELSE shipped_at END,
            completed_at = CASE WHEN $2 = 'completed' THEN now() ELSE completed_at END, updated_at = now() WHERE id = $1`, [orderId, next]);
  await logEvent(client, orderId, actorId, next, next === "paid" ? "Not every shipment has been sent yet" : "All shipments " + (next === "completed" ? "completed" : "sent"));
  return next;
}

const statusBody = z.object({ status: z.enum(["paid", "shipped", "completed", "cancelled"]), reason: opt(500), trackingInfo: opt(500) });
const setStatus = wrap(async (req, res) => {
  const oid = uuid(req.params.id);
  const b = statusBody.parse(req.body);
  let wasPending = false;
  await tx(async (client) => {
    const cur = (await client.query(`SELECT * FROM shop_orders WHERE id = $1 FOR UPDATE`, [oid])).rows[0];
    if (!cur) throw new HttpError(404, "Order not found");
    wasPending = cur.status === "pending";
    if (!MOVES[cur.status].includes(b.status)) throw new HttpError(409, `A ${cur.status} order can't become ${b.status}`);
    const ships = await lockShipments(client, oid);
    const live = ships.filter((x) => x.status !== "cancelled");
    let voided = false;
    let paidInvoice = false;
    const ctx = { orderId: oid, reference: cur.reference, actorId: req.user.id, tracking: b.trackingInfo ?? null, reason: b.reason ?? null };
    if (b.status === "cancelled") {
      if (cur.invoice_paid_at) throw new HttpError(409, "This order's invoice is paid. Mark it unpaid (after any refund) before cancelling.");
      if (live.some((x) => ["shipped", "completed"].includes(x.status))) throw new HttpError(409, "Part of this order has already been sent. Cancel the unsent shipments one by one instead.");
      voided = !!cur.invoice_number && !cur.invoice_voided_at;
      for (const sh of live) await moveShipment(client, sh, "cancelled", ctx);
    } else if (b.status === "paid" && cur.status === "pending") {
      for (const sh of live) await moveShipment(client, sh, "paid", ctx);
      if (cur.invoice_number && !cur.invoice_voided_at && !cur.invoice_paid_at) paidInvoice = true;
    } else if (b.status === "paid") { // shipped -> paid: take back the "sent" mark
      if (live.some((x) => x.status === "completed")) throw new HttpError(409, "Some shipments are already completed, so this order can't go back.");
      for (const sh of live.filter((x) => x.status === "shipped")) await moveShipment(client, sh, "paid", ctx);
    } else if (b.status === "shipped") {
      for (const sh of live.filter((x) => x.status === "paid")) await moveShipment(client, sh, "shipped", ctx);
    } else if (b.status === "completed") {
      for (const sh of live.filter((x) => x.status === "shipped")) await moveShipment(client, sh, "completed", ctx);
    }
    await client.query(
      `UPDATE shop_orders SET status = $2,
              cancel_reason = CASE WHEN $2 = 'cancelled' THEN $3 ELSE cancel_reason END,
              tracking_info = CASE WHEN $2 = 'shipped' AND $4::text IS NOT NULL THEN $4 ELSE tracking_info END,
              shipped_at = CASE WHEN $2 = 'shipped' THEN now() WHEN $2 = 'paid' THEN NULL ELSE shipped_at END,
              completed_at = CASE WHEN $2 = 'completed' THEN now() ELSE completed_at END,
              invoice_voided_at = CASE WHEN $5 THEN now() ELSE invoice_voided_at END,
              invoice_paid_at = CASE WHEN $6 THEN now() ELSE invoice_paid_at END,
              updated_at = now() WHERE id = $1`,
      [oid, b.status, b.reason ?? null, b.trackingInfo ?? null, voided, paidInvoice]);
    await logEvent(client, oid, req.user.id, b.status, b.status === "cancelled" ? b.reason : b.status === "shipped" ? b.trackingInfo : b.reason);
    if (voided) await logEvent(client, oid, req.user.id, "invoice_voided", `Invoice ${cur.invoice_number} voided with the cancellation`);
    if (paidInvoice) await logEvent(client, oid, req.user.id, "invoice_paid", `Invoice ${cur.invoice_number} marked paid`);
  });
  const done = await load(oid);
  notify.shopOrderStatus(done, b.reason);
  if (b.status === "paid" && wasPending) notify.vendorShipmentsPaid(done);
  res.json({ data: done });
});

/** Runs a shipment move for the shop team or the shipment's own vendor. `vendorId` (when given) must own the shipment. */
async function changeShipment({ orderId, shipmentId, to, actorId, tracking = null, reason = null, vendorId = undefined, teamCancel = false }) {
  let ship, order, synced;
  await tx(async (client) => {
    order = (await client.query(`SELECT * FROM shop_orders WHERE id = $1 FOR UPDATE`, [orderId])).rows[0];
    if (!order) throw new HttpError(404, "Order not found");
    const ships = await lockShipments(client, orderId);
    ship = ships.find((x) => x.id === shipmentId);
    if (!ship || (vendorId !== undefined && ship.vendor_id !== vendorId)) throw new HttpError(404, "Shipment not found");
    if (to === "cancelled") {
      if (order.status !== "paid") throw new HttpError(409, order.status === "pending" ? "This order isn't paid yet. Cancel the whole order instead." : `A ${order.status} order's shipments can't be cancelled.`);
      if (ships.filter((x) => x.status !== "cancelled" && x.id !== shipmentId).length === 0) throw new HttpError(409, "This is the only shipment left. Cancel the whole order instead.");
    }
    if (["shipped", "completed"].includes(to) && !["paid", "shipped"].includes(order.status)) throw new HttpError(409, "This order isn't paid yet.");
    await moveShipment(client, ship, to, { orderId, reference: order.reference, actorId, tracking, reason });
    const label = `${ship.reference} (${ship.vendor_id ? "seller" : "Sportinuity"})`;
    const note = to === "cancelled" ? `${label} cancelled: ${reason ?? "no reason given"}. The customer's refund for it, ${(Number(ship.subtotal_cents) / 100).toFixed(2)} ${String(order.currency).trim()}, has to be handled manually.` : to === "shipped" ? `${label} sent${tracking ? `: ${tracking}` : ""}` : `${label} ${to}`;
    await logEvent(client, orderId, actorId, `shipment_${to}`, note);
    synced = await syncOrder(client, orderId, actorId);
  });
  const done = await load(orderId);
  const sh = done.shipments.find((x) => x.id === shipmentId);
  if (to === "shipped") notify.shopShipmentShipped(done, sh);
  else if (synced === "completed") notify.shopOrderStatus(done);
  return { order: done, shipment: sh };
}
const shipmentStatusBody = z.object({ status: z.enum(["paid", "shipped", "completed", "cancelled"]), trackingInfo: opt(500), reason: opt(500) });
const shipmentStatus = wrap(async (req, res) => {
  const b = shipmentStatusBody.parse(req.body);
  if (b.status === "cancelled" && !b.reason) throw new HttpError(400, "Say why this shipment is being cancelled");
  const r = await changeShipment({ orderId: uuid(req.params.id), shipmentId: uuid(req.params.shipmentId, "Shipment not found"), to: b.status, actorId: req.user.id, tracking: b.trackingInfo ?? null, reason: b.reason ?? null });
  res.json({ data: r.order });
});

// ---- invoice
const issueInvoice = wrap(async (req, res) => {
  const oid = uuid(req.params.id);
  const { dueDate } = z.object({ dueDate: z.preprocess(blank, z.iso.date().nullable().optional()) }).parse(req.body ?? {});
  const settings = await invoiceRepo.getSettings();
  await tx(async (client) => {
    const cur = (await client.query(`SELECT status, total_cents, invoice_number, contact_name, contact_email FROM shop_orders WHERE id = $1 FOR UPDATE`, [oid])).rows[0];
    if (!cur) throw new HttpError(404, "Order not found");
    if (cur.status === "cancelled") throw new HttpError(409, "A cancelled order can't be invoiced");
    if (cur.invoice_number) throw new HttpError(409, "An invoice has already been issued for this order");
    if (Number(cur.total_cents) <= 0) throw new HttpError(400, "Free orders don't need an invoice");
    if (dueDate && dueDate < new Date().toISOString().slice(0, 10)) throw new HttpError(400, "The due date can't be in the past");
    const year = new Date().getUTCFullYear();
    const counter = await client.query(`INSERT INTO invoice_counters (year, last_number) VALUES ($1, 1) ON CONFLICT (year) DO UPDATE SET last_number = invoice_counters.last_number + 1 RETURNING last_number`, [year]);
    const number = `INV-${year}-${String(counter.rows[0].last_number).padStart(4, "0")}`;
    const snapshot = {
      issuer: {
        companyName: settings.company_name, companyAddress: settings.company_address, companyEmail: settings.company_email, companyPhone: settings.company_phone,
        taxNumber: settings.tax_number, paymentInstructions: settings.payment_instructions, invoiceFooter: settings.invoice_footer, bankName: settings.bank_name,
        bankAccountName: settings.bank_account_name, bankAccountNumber: settings.bank_account_number, bankSwiftCode: settings.bank_swift_code,
      },
      billTo: { teamName: cur.contact_name, contactName: null, contactEmail: cur.contact_email },
    };
    await client.query(
      `UPDATE shop_orders SET invoice_number = $2, invoice_issued_at = now(), invoice_due_date = COALESCE($3::date, CURRENT_DATE + $4::int), invoice_snapshot = $5, updated_at = now() WHERE id = $1`,
      [oid, number, dueDate ?? null, settings.payment_terms_days, JSON.stringify(snapshot)]);
    await logEvent(client, oid, req.user.id, "invoice_issued", `Invoice ${number} issued`);
  });
  const done = await load(oid);
  if (done.contactEmail) buildInvoicePdf(oid).then(({ pdf }) => notify.shopOrderInvoice(done, pdf)).catch((e) => console.error("[notify] shop invoice failed:", e.message));
  res.json({ data: done });
});

/** Marking the invoice paid also moves a pending order to paid. Marking it unpaid puts a paid (not yet shipped) order back to pending. */
const markPaid = (paid) => wrap(async (req, res) => {
  const oid = uuid(req.params.id);
  let movedToPaid = false;
  await tx(async (client) => {
    const cur = (await client.query(`SELECT status, invoice_number, invoice_paid_at, invoice_voided_at FROM shop_orders WHERE id = $1 FOR UPDATE`, [oid])).rows[0];
    if (!cur) throw new HttpError(404, "Order not found");
    if (!cur.invoice_number || cur.invoice_voided_at) throw new HttpError(409, "There's no open invoice on this order");
    if (paid && cur.invoice_paid_at) throw new HttpError(409, "The invoice is already marked paid");
    if (!paid && !cur.invoice_paid_at) throw new HttpError(409, "The invoice isn't marked paid");
    if (!paid && ["shipped", "completed"].includes(cur.status)) throw new HttpError(409, "This order has already been sent out. Move it back to paid first.");
    if (!paid && (await client.query(`SELECT 1 FROM shop_shipments WHERE order_id = $1 AND status IN ('shipped','completed')`, [oid])).rows.length) throw new HttpError(409, "Part of this order has already been sent out, so it can't go back to unpaid.");
    await client.query(`UPDATE shop_orders SET invoice_paid_at = ${paid ? "now()" : "NULL"}, updated_at = now() WHERE id = $1`, [oid]);
    await logEvent(client, oid, req.user.id, paid ? "invoice_paid" : "invoice_unpaid", `Invoice ${cur.invoice_number} ${paid ? "marked paid" : "marked unpaid"}`);
    if (paid && cur.status === "pending") {
      await client.query(`UPDATE shop_orders SET status = 'paid' WHERE id = $1`, [oid]);
      await client.query(`UPDATE shop_shipments SET status = 'paid', paid_at = COALESCE(paid_at, now()), updated_at = now() WHERE order_id = $1 AND status = 'pending'`, [oid]);
      await logEvent(client, oid, req.user.id, "paid", "Order paid");
      movedToPaid = true;
    }
    if (!paid && cur.status === "paid") {
      await client.query(`UPDATE shop_orders SET status = 'pending' WHERE id = $1`, [oid]);
      await client.query(`UPDATE shop_shipments SET status = 'pending', paid_at = NULL, updated_at = now() WHERE order_id = $1 AND status = 'paid'`, [oid]);
      await logEvent(client, oid, req.user.id, "pending", "Back to awaiting payment");
    }
  });
  const done = await load(oid);
  if (movedToPaid) { notify.shopOrderStatus(done); notify.vendorShipmentsPaid(done); }
  res.json({ data: done });
});

async function buildInvoicePdf(oid) {
  const { rows } = await query(`SELECT ${SELECT} FROM shop_orders o WHERE o.id = $1`, [oid]);
  const r = rows[0];
  if (!r) throw new HttpError(404, "Order not found");
  if (!r.invoice_number) throw new HttpError(404, "The invoice hasn't been issued yet");
  const items = (await query(`SELECT product_name, variant_name, unit_price_cents, quantity FROM shop_order_items WHERE order_id = $1 ORDER BY product_name, variant_name, id`, [oid])).rows.map((i) => ({
    description: `${i.product_name} - ${i.variant_name}`, quantity: i.quantity, unit_price: i.unit_price_cents / 100, line_total: (i.quantity * i.unit_price_cents) / 100,
  }));
  if (Number(r.delivery_fee_cents) > 0) items.push({ description: "Delivery", quantity: 1, unit_price: Number(r.delivery_fee_cents) / 100, line_total: Number(r.delivery_fee_cents) / 100 });
  const total = Number(r.total_cents) / 100;
  const pdf = await renderInvoice({
    invoice_number: r.invoice_number, status: r.invoice_voided_at ? "void" : r.invoice_paid_at ? "paid" : "issued",
    reference: r.reference, event_name: `Shop order ${r.reference}`, origin: null, destination: null, departure_date: null, return_date: null,
    issue_date: r.invoice_issued_at ? new Date(r.invoice_issued_at).toISOString().slice(0, 10) : null, due_date: r.due_date, currency: String(r.currency).trim(),
    items, subtotal: total, tax_rate: 0, tax_amount: 0, total, notes: null, void_reason: r.cancel_reason, snapshot: r.invoice_snapshot,
  }, null);
  return { pdf, number: r.invoice_number };
}
const sendPdf = (res, { pdf, number }) => {
  res.set({ "Content-Type": "application/pdf", "Content-Disposition": `inline; filename="${number}.pdf"`, "Cache-Control": "private, no-store", "Content-Length": pdf.length });
  res.send(pdf);
};
const invoicePdf = wrap(async (req, res) => sendPdf(res, await buildInvoicePdf(uuid(req.params.id))));

module.exports = {
  getSettings, getSettingsH, putSettings, priceCart, createOrder, createBody, shippingFor, load, buildInvoicePdf, sendPdf, serialize,
  list, get, create, update, setStatus, shipmentStatus, changeShipment, commissionOf, shipmentOut, logEvent, tx, uuid, opt, issueInvoice, paid: markPaid(true), unpaid: markPaid(false), invoicePdf, wrap,
};
