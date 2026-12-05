// Public shop API (mounted at /api/shop): catalogue, cart pricing, checkout and guest order lookup. No sign-in needed.
const { z } = require("zod");
const { query } = require("../../config/db");
const { HttpError } = require("../../shared/http-error");
const orders = require("./orders.controller");
const notify = require("../../shared/mail/notify");

const { wrap } = orders;
const slugParam = (v) => {
  const s = String(v || "").toLowerCase();
  if (!/^[a-z0-9-]{1,80}$/.test(s)) throw new HttpError(404, "Product not found");
  return s;
};
// Products are public when published and not in a hidden category.
// A vendor's products only show while the vendor is approved.
const VISIBLE = `p.status = 'published' AND (c.id IS NULL OR c.active) AND (vd.id IS NULL OR vd.status = 'approved')`;
const JOINS = `FROM shop_products p LEFT JOIN shop_categories c ON c.id = p.category_id LEFT JOIN shop_vendors vd ON vd.id = p.vendor_id`;
const LIST_SQL = `
  SELECT p.id, p.slug, p.name, p.summary, p.brand, p.currency, p.featured, p.created_at, c.slug AS category_slug, c.name AS category_name, vd.slug AS vendor_slug, vd.name AS vendor_name,
    (SELECT url FROM shop_product_images i WHERE i.product_id = p.id ORDER BY i.sort_order, i.created_at LIMIT 1) AS cover_url,
    (SELECT min(price_cents) FROM shop_variants v WHERE v.product_id = p.id AND v.active) AS price_from,
    (SELECT max(price_cents) FROM shop_variants v WHERE v.product_id = p.id AND v.active) AS price_to,
    EXISTS (SELECT 1 FROM shop_variants v WHERE v.product_id = p.id AND v.active AND v.compare_at_cents > v.price_cents) AS on_sale,
    EXISTS (SELECT 1 FROM shop_variants v WHERE v.product_id = p.id AND v.active AND (NOT v.track_stock OR v.stock > 0)) AS in_stock
  ${JOINS}`;
const listItem = (r) => ({
  slug: r.slug, name: r.name, summary: r.summary, brand: r.brand, currency: String(r.currency).trim(), featured: r.featured,
  category: r.category_slug ? { slug: r.category_slug, name: r.category_name } : null, coverUrl: r.cover_url,
  vendor: r.vendor_slug ? { slug: r.vendor_slug, name: r.vendor_name } : null,
  priceFromCents: r.price_from, priceToCents: r.price_to, onSale: r.on_sale, inStock: r.in_stock,
});

const categories = wrap(async (_req, res) => {
  const { rows } = await query(
    `SELECT c.slug, c.name, c.description, c.image_url,
            (SELECT count(*)::int FROM shop_products p LEFT JOIN shop_vendors vd ON vd.id = p.vendor_id WHERE p.category_id = c.id AND p.status = 'published' AND (vd.id IS NULL OR vd.status = 'approved')) AS product_count
       FROM shop_categories c WHERE c.active ORDER BY c.sort_order, c.name`);
  res.json({ data: rows.filter((r) => r.product_count > 0).map((r) => ({ slug: r.slug, name: r.name, description: r.description, imageUrl: r.image_url, productCount: r.product_count })) });
});

const SORTS = {
  newest: "p.featured DESC, p.created_at DESC",
  price_asc: "price_from ASC NULLS LAST, p.name",
  price_desc: "price_from DESC NULLS LAST, p.name",
  name: "p.name",
};
const products = wrap(async (req, res) => {
  const where = [VISIBLE, `EXISTS (SELECT 1 FROM shop_variants v WHERE v.product_id = p.id AND v.active)`], vals = [];
  if (req.query.category) { vals.push(String(req.query.category).toLowerCase().slice(0, 80)); where.push(`c.slug = $${vals.length}`); }
  if (req.query.vendor) {
    const v = String(req.query.vendor).toLowerCase().slice(0, 80);
    if (v === "sportinuity") where.push("p.vendor_id IS NULL");
    else { vals.push(v); where.push(`vd.slug = $${vals.length}`); }
  }
  if (req.query.featured === "1") where.push("p.featured");
  if (req.query.q) {
    vals.push(`%${String(req.query.q).trim().slice(0, 80).replace(/[\\%_]/g, "\\$&")}%`);
    where.push(`(p.name ILIKE $${vals.length} OR p.brand ILIKE $${vals.length} OR p.summary ILIKE $${vals.length} OR EXISTS (SELECT 1 FROM unnest(p.tags) t WHERE t ILIKE $${vals.length}))`);
  }
  const order = SORTS[req.query.sort] ?? SORTS.newest;
  const limit = Math.min(Math.max(Number(req.query.limit) || 24, 1), 60);
  const offset = Math.max(Number(req.query.offset) || 0, 0);
  const clause = where.join(" AND ");
  const [rows, total] = await Promise.all([
    query(`${LIST_SQL} WHERE ${clause} ORDER BY ${order} LIMIT ${limit} OFFSET ${offset}`, vals),
    query(`SELECT count(*)::int AS n ${JOINS} WHERE ${clause}`, vals),
  ]);
  res.json({ data: rows.rows.map(listItem), total: total.rows[0].n });
});

const product = wrap(async (req, res) => {
  const row = (await query(`${LIST_SQL} WHERE ${VISIBLE} AND p.slug = $1`, [slugParam(req.params.slug)])).rows[0];
  if (!row) throw new HttpError(404, "Product not found");
  const [detail, images, variants, related] = await Promise.all([
    query(`SELECT description, tags FROM shop_products WHERE id = $1`, [row.id]),
    query(`SELECT url, alt FROM shop_product_images WHERE product_id = $1 ORDER BY sort_order, created_at`, [row.id]),
    query(`SELECT id, name, options, price_cents, compare_at_cents, stock, track_stock FROM shop_variants WHERE product_id = $1 AND active ORDER BY sort_order, created_at`, [row.id]),
    query(`${LIST_SQL} WHERE ${VISIBLE} AND p.id <> $1 AND p.category_id IS NOT DISTINCT FROM (SELECT category_id FROM shop_products WHERE id = $1) AND EXISTS (SELECT 1 FROM shop_variants v WHERE v.product_id = p.id AND v.active) ORDER BY p.featured DESC, p.created_at DESC LIMIT 4`, [row.id]),
  ]);
  if (!variants.rows.length) throw new HttpError(404, "Product not found");
  res.json({
    data: {
      ...listItem(row), description: detail.rows[0].description, tags: detail.rows[0].tags,
      images: images.rows.map((i) => ({ url: i.url, alt: i.alt })),
      variants: variants.rows.map((v) => ({
        id: v.id, name: v.name, options: v.options, priceCents: v.price_cents, compareAtCents: v.compare_at_cents > v.price_cents ? v.compare_at_cents : null,
        inStock: !v.track_stock || v.stock > 0, available: v.track_stock && v.stock <= 10 ? v.stock : null, maxQuantity: v.track_stock ? Math.min(v.stock, 100) : 100,
      })),
      related: related.rows.map(listItem),
    },
  });
});

// A seller's public page. Unapproved vendors don't exist as far as visitors can tell.
const vendor = wrap(async (req, res) => {
  const slug = slugParam(req.params.slug);
  const r = (await query(`SELECT slug, name, description, logo_url, country, city, website_url FROM shop_vendors WHERE slug = $1 AND status = 'approved'`, [slug])).rows[0];
  if (!r) throw new HttpError(404, "Seller not found");
  res.json({ data: { slug: r.slug, name: r.name, description: r.description, logoUrl: r.logo_url, country: r.country, city: r.city, websiteUrl: r.website_url } });
});

/** Delivery and pickup options for the checkout page. */
const settings = wrap(async (_req, res) => {
  const s = await orders.getSettings();
  res.json({ data: {
    currency: s.currency, deliveryEnabled: s.deliveryEnabled, deliveryFeeCents: s.deliveryFeeCents, freeDeliveryOverCents: s.freeDeliveryOverCents, deliveryInfo: s.deliveryInfo,
    pickupEnabled: s.pickupEnabled, pickupAddress: s.pickupAddress, pickupInstructions: s.pickupInstructions,
  } });
});

const priceBody = z.object({
  items: z.array(z.object({ variantId: z.uuid(), quantity: z.coerce.number().int().min(1).max(100) })).min(1).max(30),
  deliveryMethod: z.enum(["delivery", "pickup"]).nullable().optional(),
});
const price = wrap(async (req, res) => {
  const b = priceBody.parse(req.body);
  res.json({ data: await orders.priceCart(b.items, b.deliveryMethod ?? null) });
});

const order = wrap(async (req, res) => {
  const id = await orders.createOrder(orders.createBody.parse(req.body), { online: true, customerId: req.customerAccountId ?? null });
  const full = await orders.load(id);
  notify.shopOrderCreated(full);
  if (full.status === "paid") notify.vendorShipmentsPaid(full);
  res.status(201).json({ data: { reference: full.reference, status: full.status, totalCents: full.totalCents, currency: full.currency, itemCount: full.itemCount } });
});

// Guests prove it's their order with the reference plus the email or phone used.
const lookupBody = z.object({ reference: z.string().trim().toUpperCase().regex(/^SO-\d{1,10}$/), contact: z.string().trim().min(3).max(200) });
const digits = (v) => String(v || "").replace(/\D/g, "");
async function findOwned(body) {
  const { reference, contact } = lookupBody.parse(body);
  const r = (await query(`SELECT id, contact_email, contact_phone FROM shop_orders WHERE reference = $1`, [reference])).rows[0];
  const email = contact.toLowerCase();
  const phone = digits(contact);
  const ok = r && ((r.contact_email && r.contact_email.toLowerCase() === email) || (phone.length >= 6 && digits(r.contact_phone) === phone));
  if (!ok) throw new HttpError(404, "We couldn't find an order with those details");
  return r.id;
}

/** Customer-facing view: no internal notes, ids or SKUs. */
function publicOrder(o, s) {
  return {
    reference: o.reference, status: o.status, deliveryMethod: o.deliveryMethod, shipping: o.shipping, contactName: o.contactName, contactEmail: o.contactEmail, contactPhone: o.contactPhone,
    currency: o.currency, subtotalCents: o.subtotalCents, deliveryFeeCents: o.deliveryFeeCents, totalCents: o.totalCents, itemCount: o.itemCount, notes: o.notes,
    cancelReason: o.cancelReason, trackingInfo: o.trackingInfo, createdAt: o.createdAt, shippedAt: o.shippedAt,
    items: o.items.map((i) => ({ productName: i.productName, variantName: i.variantName, options: i.options, imageUrl: i.imageUrl, unitPriceCents: i.unitPriceCents, quantity: i.quantity,
      sellerName: i.vendorName ?? "Sportinuity", shipment: o.shipments.find((x) => x.id === i.shipmentId)?.reference ?? null })),
    shipments: o.shipments.map((x) => ({ reference: x.reference, sellerName: x.sellerName, status: x.status, trackingInfo: x.trackingInfo, shippedAt: x.shippedAt, completedAt: x.completedAt })),
    invoice: o.invoice ? { number: o.invoice.number, status: o.invoice.status, issuedAt: o.invoice.issuedAt, dueDate: o.invoice.dueDate, paidAt: o.invoice.paidAt } : null,
    pickup: o.deliveryMethod === "pickup" ? { address: s.pickupAddress, instructions: s.pickupInstructions } : null,
  };
}
const lookup = wrap(async (req, res) => res.json({ data: publicOrder(await orders.load(await findOwned(req.body)), await orders.getSettings()) }));
const lookupInvoice = wrap(async (req, res) => {
  const id = await findOwned(req.body);
  if (!(await orders.load(id)).invoice) throw new HttpError(404, "The invoice hasn't been issued yet");
  orders.sendPdf(res, await orders.buildInvoicePdf(id));
});

module.exports = { publicOrder, findOwned, categories, products, product, vendor, settings, price, order, lookup, lookupInvoice };
