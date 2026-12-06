// Shop manager API (mounted at /api/shop/admin): categories, products, variants, images and stock.
// Roles: shop_manager (the shop team) and manager (can do everything, and is who creates shop staff).
const crypto = require("crypto");
const { z } = require("zod");
const bcrypt = require("bcryptjs");
const { query, pool } = require("../../config/db");
const { HttpError } = require("../../shared/http-error");
const { signToken } = require("../../shared/middleware/auth");
const { parseLogoDataUrl } = require("../../shared/logo-upload");
const cloudinary = require("../../shared/cloudinary");
const notify = require("../../shared/mail/notify");

const blank = (v) => (v === "" ? null : v);
const opt = (max) => z.preprocess(blank, z.string().trim().max(max).nullable().optional());
const intIn = (min, max, msg) => z.preprocess((v) => (v === "" || v == null ? undefined : Number(v)), z.number({ error: msg }).int().min(min).max(max));
// Only http(s) links: z.url() alone also accepts javascript: and data: URLs, which would run if rendered as a link.
const urlField = z.preprocess(blank, z.string().trim().url("Enter a full link starting with https://").max(500).refine((u) => /^https?:\/\//i.test(u), "Enter a full link starting with https://").nullable().optional());
const idSchema = z.uuid();

const wrap = (fn) => async (req, res, next) => {
  try { await fn(req, res); } catch (e) { next(e); }
};
const id = (v, msg = "Not found") => {
  const r = idSchema.safeParse(v);
  if (!r.success) throw new HttpError(400, msg);
  return r.data;
};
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
const slugify = (s) => s.toLowerCase().normalize("NFKD").replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 60) || "item";
async function uniqueSlug(table, base, db = { query }) {
  const root = slugify(base);
  for (let i = 0; i < 50; i++) {
    const slug = i === 0 ? root : `${root}-${i + 1}`;
    if (!(await db.query(`SELECT 1 FROM ${table} WHERE slug = $1`, [slug])).rows.length) return slug;
  }
  return `${root}-${crypto.randomBytes(3).toString("hex")}`;
}

// ---- sign-in (shop staff) and staff accounts
const loginBody = z.object({ email: z.string().trim().email(), password: z.string().min(8).max(128) });
const staffOut = (a) => ({ id: a.id, email: a.email, name: a.name, role: a.role });

const login = wrap(async (req, res) => {
  const b = loginBody.parse(req.body);
  const { rows } = await query(
    `SELECT id, email, password_hash, display_name AS name, account_type AS role, account_status
       FROM auth_accounts WHERE lower(email) = lower($1) AND account_type IN ('shop_manager', 'manager')`, [b.email]);
  const a = rows[0];
  if (!a || a.account_status !== "active" || !(await bcrypt.compare(b.password, a.password_hash)))
    return res.status(401).json({ message: "Invalid email or password" });
  await query(`UPDATE auth_accounts SET last_login_at = now() WHERE id = $1`, [a.id]);
  await require("../../shared/audit").record(req, { action: "staff.login", summary: "Signed in", actor: { id: a.id, name: a.name, email: a.email, role: a.role }, status: 200 });
  res.json({ user: staffOut(a), token: signToken({ sub: a.id, email: a.email, role: a.role }) });
});
const me = wrap(async (req, res) => res.json({ user: staffOut(req.user) }));

const staffBody = z.object({
  name: z.string().trim().min(2).max(120),
  email: z.string().trim().toLowerCase().email().max(254),
  password: z.string().min(8, "Use at least 8 characters").max(128),
});
const staffList = wrap(async (_req, res) => {
  const { rows } = await query(`SELECT id, email, display_name AS name, account_status AS status, created_at FROM auth_accounts WHERE account_type = 'shop_manager' ORDER BY created_at`);
  res.json({ data: rows.map((r) => ({ id: r.id, email: r.email, name: r.name, status: r.status, createdAt: r.created_at })) });
});
const staffCreate = wrap(async (req, res) => {
  const b = staffBody.parse(req.body);
  if ((await query(`SELECT 1 FROM auth_accounts WHERE lower(email) = $1`, [b.email])).rows.length) throw new HttpError(409, "An account already exists for this email");
  const hash = await bcrypt.hash(b.password, 12);
  const { rows } = await query(
    `INSERT INTO auth_accounts (email, display_name, password_hash, account_type) VALUES ($1,$2,$3,'shop_manager') RETURNING id, email, display_name AS name, account_status AS status`,
    [b.email, b.name, hash]);
  res.status(201).json({ data: rows[0] });
});
const staffUpdate = wrap(async (req, res) => {
  const b = z.object({ status: z.enum(["active", "disabled"]).optional(), password: z.string().min(8).max(128).optional() }).parse(req.body);
  if (!b.status && !b.password) throw new HttpError(400, "Nothing to update");
  const hash = b.password ? await bcrypt.hash(b.password, 12) : null;
  const { rows } = await query(
    `UPDATE auth_accounts SET account_status = COALESCE($2, account_status), password_hash = COALESCE($3, password_hash)
      WHERE id = $1 AND account_type = 'shop_manager' RETURNING id, email, display_name AS name, account_status AS status`,
    [id(req.params.id), b.status ?? null, hash]);
  if (!rows[0]) throw new HttpError(404, "Staff account not found");
  res.json({ data: rows[0] });
});

// ---- categories
const catFields = {
  name: z.string().trim().min(2, "Name the category").max(80),
  description: opt(500),
  imageUrl: urlField,
  sortOrder: intIn(0, 10000, "Enter a number").optional(),
  active: z.boolean().optional(),
};
const catCreate = z.object(catFields);
const catPatch = z.object(Object.fromEntries(Object.entries(catFields).map(([k, v]) => [k, v.optional()])));
const catOut = (r) => ({ id: r.id, slug: r.slug, name: r.name, description: r.description, imageUrl: r.image_url, sortOrder: r.sort_order, active: r.active, productCount: Number(r.product_count ?? 0) });
const CAT_SQL = `SELECT c.*, (SELECT count(*) FROM shop_products p WHERE p.category_id = c.id) AS product_count FROM shop_categories c`;

const categoryList = wrap(async (_req, res) => {
  res.json({ data: (await query(`${CAT_SQL} ORDER BY c.sort_order, c.name`)).rows.map(catOut) });
});
const categoryCreate = wrap(async (req, res) => {
  const b = catCreate.parse(req.body);
  const slug = await uniqueSlug("shop_categories", b.name);
  const { rows } = await query(
    `INSERT INTO shop_categories (slug, name, description, image_url, sort_order, active) VALUES ($1,$2,$3,$4,$5,$6) RETURNING id`,
    [slug, b.name, b.description ?? null, b.imageUrl ?? null, b.sortOrder ?? 0, b.active ?? true]);
  res.status(201).json({ data: catOut((await query(`${CAT_SQL} WHERE c.id = $1`, [rows[0].id])).rows[0]) });
});
const categoryUpdate = wrap(async (req, res) => {
  const cid = id(req.params.id, "Category not found");
  const b = catPatch.parse(req.body);
  const cols = { name: "name", description: "description", imageUrl: "image_url", sortOrder: "sort_order", active: "active" };
  const sets = [], vals = [cid];
  for (const [k, col] of Object.entries(cols)) if (b[k] !== undefined) { vals.push(b[k]); sets.push(`${col} = $${vals.length}`); }
  if (!sets.length) throw new HttpError(400, "Nothing to update");
  const r = await query(`UPDATE shop_categories SET ${sets.join(", ")} WHERE id = $1 RETURNING id`, vals);
  if (!r.rows[0]) throw new HttpError(404, "Category not found");
  res.json({ data: catOut((await query(`${CAT_SQL} WHERE c.id = $1`, [cid])).rows[0]) });
});
const categoryRemove = wrap(async (req, res) => {
  const cid = id(req.params.id, "Category not found");
  const row = (await query(`${CAT_SQL} WHERE c.id = $1`, [cid])).rows[0];
  if (!row) throw new HttpError(404, "Category not found");
  if (Number(row.product_count) > 0) throw new HttpError(409, "This category still has products. Move or remove them first, or hide the category instead.");
  await query(`DELETE FROM shop_categories WHERE id = $1`, [cid]);
  res.json({ ok: true });
});

// Items on orders that are still being handled stop a variant or product from being deleted.
const OPEN = `('pending','paid','shipped')`;
async function guardOpenOrders(column, value, what) {
  const r = await query(`SELECT 1 FROM shop_order_items i JOIN shop_orders o ON o.id = i.order_id WHERE i.${column} = $1 AND o.status IN ${OPEN} LIMIT 1`, [value]);
  if (r.rows.length) throw new HttpError(409, `${what} is on an order that is still open. Finish or cancel that order first.`);
}

// ---- products
const productFields = {
  name: z.string().trim().min(2, "Name the product").max(160),
  categoryId: z.preprocess(blank, idSchema.nullable().optional()),
  summary: opt(300),
  description: opt(8000),
  brand: opt(80),
  currency: z.preprocess((v) => (typeof v === "string" ? v.trim().toUpperCase() : v), z.string().regex(/^[A-Z]{3}$/, "Use a 3-letter currency code")).optional(),
  featured: z.boolean().optional(),
  tags: z.array(z.string().trim().min(1).max(40)).max(20).optional(),
  vendorId: z.preprocess(blank, idSchema.nullable().optional()), // shop team only; vendors are always scoped to themselves
};
const optionsSchema = z.record(z.string().trim().min(1).max(40), z.string().trim().min(1).max(60)).refine((o) => Object.keys(o).length <= 4, "Use at most 4 options");
const variantFields = {
  sku: z.preprocess(blank, z.string().trim().min(2).max(40).toUpperCase().nullable().optional()),
  name: z.string().trim().min(1, "Name the variant").max(120),
  options: optionsSchema.optional(),
  priceCents: intIn(0, 1_000_000_000, "Enter a price"),
  compareAtCents: z.preprocess((v) => (v === "" || v == null ? null : Number(v)), z.number().int().min(0).max(1_000_000_000).nullable().optional()),
  stock: intIn(0, 1_000_000, "Enter the stock").optional(),
  trackStock: z.boolean().optional(),
  lowStockThreshold: intIn(0, 100000, "Enter a number").optional(),
  active: z.boolean().optional(),
  sortOrder: intIn(0, 10000, "Enter a number").optional(),
};
const productCreate = z.object({ ...productFields, variants: z.array(z.object(variantFields)).max(100).optional() });
const productPatch = z.object(Object.fromEntries(Object.entries(productFields).map(([k, v]) => [k, v.optional()])));
const variantCreate = z.object(variantFields);
const variantPatch = z.object(Object.fromEntries(Object.entries(variantFields).map(([k, v]) => [k, v.optional()])));

const imageOut = (r) => ({ id: r.id, url: r.url, alt: r.alt, sortOrder: r.sort_order });
const variantOut = (r) => ({
  id: r.id, productId: r.product_id, sku: r.sku, name: r.name, options: r.options, priceCents: r.price_cents, compareAtCents: r.compare_at_cents,
  stock: r.stock, trackStock: r.track_stock, lowStockThreshold: r.low_stock_threshold, lowStock: r.track_stock && r.stock <= r.low_stock_threshold, active: r.active, sortOrder: r.sort_order,
});
const PRODUCT_SQL = `
  SELECT p.*, c.name AS category_name, vd.name AS vendor_name, vd.slug AS vendor_slug, vd.status AS vendor_status,
    (SELECT url FROM shop_product_images i WHERE i.product_id = p.id ORDER BY i.sort_order, i.created_at LIMIT 1) AS cover_url,
    (SELECT count(*) FROM shop_variants v WHERE v.product_id = p.id) AS variant_count,
    (SELECT min(price_cents) FROM shop_variants v WHERE v.product_id = p.id AND v.active) AS price_from,
    (SELECT max(price_cents) FROM shop_variants v WHERE v.product_id = p.id AND v.active) AS price_to,
    (SELECT COALESCE(sum(stock), 0) FROM shop_variants v WHERE v.product_id = p.id AND v.track_stock) AS total_stock,
    (SELECT count(*) FROM shop_variants v WHERE v.product_id = p.id AND v.track_stock AND v.stock <= v.low_stock_threshold) AS low_stock_count
  FROM shop_products p LEFT JOIN shop_categories c ON c.id = p.category_id LEFT JOIN shop_vendors vd ON vd.id = p.vendor_id`;
const productOut = (r) => ({
  id: r.id, slug: r.slug, name: r.name, categoryId: r.category_id, categoryName: r.category_name, summary: r.summary, description: r.description, brand: r.brand,
  vendorId: r.vendor_id, vendorName: r.vendor_name, vendorSlug: r.vendor_slug, vendorStatus: r.vendor_status, reviewNote: r.review_note,
  currency: r.currency, status: r.status, featured: r.featured, tags: r.tags, coverUrl: r.cover_url, variantCount: Number(r.variant_count),
  priceFromCents: r.price_from, priceToCents: r.price_to, totalStock: Number(r.total_stock), lowStockCount: Number(r.low_stock_count), createdAt: r.created_at, updatedAt: r.updated_at,
});
async function loadProduct(pid, db = { query }) {
  const row = (await db.query(`${PRODUCT_SQL} WHERE p.id = $1`, [pid])).rows[0];
  if (!row) throw new HttpError(404, "Product not found");
  const [images, variants] = await Promise.all([
    db.query(`SELECT * FROM shop_product_images WHERE product_id = $1 ORDER BY sort_order, created_at`, [pid]),
    db.query(`SELECT * FROM shop_variants WHERE product_id = $1 ORDER BY sort_order, created_at`, [pid]),
  ]);
  return { ...productOut(row), images: images.rows.map(imageOut), variants: variants.rows.map(variantOut) };
}
async function checkCategory(categoryId, db = { query }) {
  if (categoryId && !(await db.query(`SELECT 1 FROM shop_categories WHERE id = $1`, [categoryId])).rows.length) throw new HttpError(400, "Choose a category from the list");
}
async function checkVendor(vendorId, db = { query }) {
  if (vendorId && !(await db.query(`SELECT 1 FROM shop_vendors WHERE id = $1`, [vendorId])).rows.length) throw new HttpError(400, "Choose a vendor from the list");
}
async function insertVariant(db, pid, v, userId) {
  const sku = v.sku ?? `SP-${(await db.query(`SELECT nextval('shop_sku_seq') AS n`)).rows[0].n}`;
  const stock = v.stock ?? 0;
  if (v.compareAtCents != null && v.compareAtCents < v.priceCents) throw new HttpError(400, "The 'was' price must be higher than the price");
  let row;
  try {
    row = (await db.query(
      `INSERT INTO shop_variants (product_id, sku, name, options, price_cents, compare_at_cents, stock, track_stock, low_stock_threshold, active, sort_order)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) RETURNING *`,
      [pid, sku, v.name, v.options ?? {}, v.priceCents, v.compareAtCents ?? null, stock, v.trackStock ?? true, v.lowStockThreshold ?? 5, v.active ?? true, v.sortOrder ?? 0])).rows[0];
  } catch (e) {
    if (e.code === "23505") throw new HttpError(409, `SKU ${sku} is already used by another variant`);
    throw e;
  }
  if (stock > 0) await db.query(`INSERT INTO shop_stock_movements (variant_id, delta, balance_after, reason, created_by) VALUES ($1,$2,$2,'initial',$3)`, [row.id, stock, userId]);
  return row;
}

const productList = wrap(async (req, res) => {
  const { status, categoryId, q, lowStock, vendorId } = req.query;
  const where = [], vals = [];
  const scope = req.vendorScope ?? null;
  if (scope) { vals.push(scope); where.push(`p.vendor_id = $${vals.length}`); }
  else if (vendorId === "none") where.push(`p.vendor_id IS NULL`);
  else if (vendorId) { vals.push(id(vendorId, "Vendor not found")); where.push(`p.vendor_id = $${vals.length}`); }
  if (status) { vals.push(String(status)); where.push(`p.status = $${vals.length}`); }
  if (categoryId) { vals.push(id(categoryId, "Category not found")); where.push(`p.category_id = $${vals.length}`); }
  if (q) { vals.push(`%${String(q).trim()}%`); where.push(`(p.name ILIKE $${vals.length} OR p.brand ILIKE $${vals.length} OR EXISTS (SELECT 1 FROM shop_variants v WHERE v.product_id = p.id AND v.sku ILIKE $${vals.length}))`); }
  if (lowStock === "1") where.push(`EXISTS (SELECT 1 FROM shop_variants v WHERE v.product_id = p.id AND v.track_stock AND v.stock <= v.low_stock_threshold)`);
  const { rows } = await query(`${PRODUCT_SQL} ${where.length ? "WHERE " + where.join(" AND ") : ""} ORDER BY p.updated_at DESC LIMIT 500`, vals);
  const counts = (await query(`SELECT status, count(*)::int AS n FROM shop_products ${scope ? "WHERE vendor_id = $1" : ""} GROUP BY status`, scope ? [scope] : [])).rows;
  res.json({ data: rows.map(productOut), counts: Object.fromEntries(counts.map((c) => [c.status, c.n])) });
});
const productGet = wrap(async (req, res) => res.json({ data: await loadProduct(id(req.params.id, "Product not found")) }));

const productCreateH = wrap(async (req, res) => {
  const b = productCreate.parse(req.body);
  const pid = await tx(async (db) => {
    await checkCategory(b.categoryId, db);
    const vendorId = req.vendorScope ?? b.vendorId ?? null;
    await checkVendor(vendorId, db);
    const slug = await uniqueSlug("shop_products", b.name, db);
    const { rows } = await db.query(
      `INSERT INTO shop_products (slug, name, category_id, summary, description, brand, currency, featured, tags, created_by, vendor_id) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) RETURNING id`,
      [slug, b.name, b.categoryId ?? null, b.summary ?? null, b.description ?? null, b.brand ?? null, b.currency ?? "KES", req.vendorScope ? false : b.featured ?? false, b.tags ?? [], req.user.id, vendorId]);
    for (const [i, v] of (b.variants ?? []).entries()) await insertVariant(db, rows[0].id, { ...v, sortOrder: v.sortOrder ?? i }, req.user.id);
    return rows[0].id;
  });
  res.status(201).json({ data: await loadProduct(pid) });
});
const productUpdate = wrap(async (req, res) => {
  const pid = id(req.params.id, "Product not found");
  const b = productPatch.parse(req.body);
  await checkCategory(b.categoryId);
  if (req.vendorScope) { delete b.vendorId; delete b.featured; } // vendors can't move products or feature them
  else if (b.vendorId !== undefined) {
    await checkVendor(b.vendorId);
    const cur = (await query(`SELECT vendor_id FROM shop_products WHERE id = $1`, [pid])).rows[0];
    if (cur && cur.vendor_id !== b.vendorId) await guardOpenOrders("product_id", pid, "This product");
  }
  const cols = { name: "name", categoryId: "category_id", summary: "summary", description: "description", brand: "brand", currency: "currency", featured: "featured", tags: "tags", vendorId: "vendor_id" };
  const sets = [], vals = [pid];
  for (const [k, col] of Object.entries(cols)) if (b[k] !== undefined) { vals.push(b[k]); sets.push(`${col} = $${vals.length}`); }
  if (!sets.length) throw new HttpError(400, "Nothing to update");
  const r = await query(`UPDATE shop_products SET ${sets.join(", ")}, updated_at = now() WHERE id = $1 RETURNING id`, vals);
  if (!r.rows[0]) throw new HttpError(404, "Product not found");
  res.json({ data: await loadProduct(pid) });
});
const productStatus = wrap(async (req, res) => {
  const pid = id(req.params.id, "Product not found");
  const { status, note } = z.object({ status: z.enum(["draft", "published", "archived"]), note: opt(1000) }).parse(req.body);
  const p = await loadProduct(pid);
  if (status === "published") {
    if (!p.variants.some((v) => v.active)) throw new HttpError(400, "Add at least one active variant with a price before publishing.");
    if (!p.images.length) throw new HttpError(400, "Add at least one photo before publishing.");
  }
  // A review note travels with a product sent back to its vendor; approving or any other change clears it.
  const sendBack = status === "draft" && p.status === "pending_review" && !!p.vendorId;
  await query(`UPDATE shop_products SET status = $2, review_note = $3, updated_at = now() WHERE id = $1`, [pid, status, sendBack ? note ?? null : null]);
  const out = await loadProduct(pid);
  if (p.vendorId && p.status === "pending_review" && (status === "published" || sendBack)) notify.vendorProductReviewed(out, status === "published" ? "published" : "changes", note ?? null);
  res.json({ data: out });
});
const productRemove = wrap(async (req, res) => {
  const pid = id(req.params.id, "Product not found");
  const p = await loadProduct(pid);
  if (p.status === "published") throw new HttpError(409, "Unpublish or archive this product before deleting it.");
  await guardOpenOrders("product_id", pid, "This product");
  await query(`DELETE FROM shop_products WHERE id = $1`, [pid]);
  for (const img of p.images) cloudinary.deleteShopImage(pid, img.id);
  res.json({ ok: true });
});

// ---- variants
const variantAdd = wrap(async (req, res) => {
  const pid = id(req.params.id, "Product not found");
  const b = variantCreate.parse(req.body);
  await tx(async (db) => {
    if (!(await db.query(`SELECT 1 FROM shop_products WHERE id = $1 FOR UPDATE`, [pid])).rows.length) throw new HttpError(404, "Product not found");
    await insertVariant(db, pid, b, req.user.id);
  });
  res.status(201).json({ data: await loadProduct(pid) });
});
async function variantProduct(vid) {
  const r = (await query(`SELECT product_id FROM shop_variants WHERE id = $1`, [vid])).rows[0];
  if (!r) throw new HttpError(404, "Variant not found");
  return r.product_id;
}
const variantUpdate = wrap(async (req, res) => {
  const vid = id(req.params.variantId, "Variant not found");
  const b = variantPatch.parse(req.body);
  if (b.stock !== undefined) throw new HttpError(400, "Change stock with a stock adjustment so it is recorded.");
  const pid = await variantProduct(vid);
  const cur = (await query(`SELECT price_cents, compare_at_cents FROM shop_variants WHERE id = $1`, [vid])).rows[0];
  const price = b.priceCents ?? cur.price_cents;
  const compare = b.compareAtCents !== undefined ? b.compareAtCents : cur.compare_at_cents;
  if (compare != null && compare < price) throw new HttpError(400, "The 'was' price must be higher than the price");
  const cols = { sku: "sku", name: "name", options: "options", priceCents: "price_cents", compareAtCents: "compare_at_cents", trackStock: "track_stock", lowStockThreshold: "low_stock_threshold", active: "active", sortOrder: "sort_order" };
  const sets = [], vals = [vid];
  for (const [k, col] of Object.entries(cols)) if (b[k] !== undefined && !(k === "sku" && b[k] === null)) { vals.push(b[k]); sets.push(`${col} = $${vals.length}`); }
  if (!sets.length) throw new HttpError(400, "Nothing to update");
  if (b.active === false) {
    const prod = (await query(`SELECT p.status, (SELECT count(*) FROM shop_variants v WHERE v.product_id = p.id AND v.active AND v.id <> $2)::int AS others FROM shop_products p WHERE p.id = $1`, [pid, vid])).rows[0];
    if (prod.status === "published" && prod.others === 0) throw new HttpError(409, "A published product needs at least one active variant. Unpublish it first.");
  }
  try {
    await query(`UPDATE shop_variants SET ${sets.join(", ")}, updated_at = now() WHERE id = $1`, vals);
  } catch (e) {
    if (e.code === "23505") throw new HttpError(409, "That SKU is already used by another variant");
    throw e;
  }
  const p = await loadProduct(pid);
  res.json({ data: p });
});
const variantRemove = wrap(async (req, res) => {
  const vid = id(req.params.variantId, "Variant not found");
  const pid = await variantProduct(vid);
  const p = await loadProduct(pid);
  if (p.status === "published" && p.variants.filter((v) => v.active && v.id !== vid).length === 0)
    throw new HttpError(409, "A published product needs at least one active variant. Unpublish it first.");
  await guardOpenOrders("variant_id", vid, "This variant");
  await query(`DELETE FROM shop_variants WHERE id = $1`, [vid]);
  res.json({ data: await loadProduct(pid) });
});

const stockBody = z.object({
  delta: z.preprocess((v) => Number(v), z.number({ error: "Enter a number" }).int().min(-1_000_000).max(1_000_000).refine((n) => n !== 0, "Enter a change other than 0")),
  reason: z.enum(["restock", "adjustment", "return", "correction"]),
  note: opt(300),
});
const stockAdjust = wrap(async (req, res) => {
  const vid = id(req.params.variantId, "Variant not found");
  const b = stockBody.parse(req.body);
  const pid = await tx(async (db) => {
    const v = (await db.query(`SELECT product_id, stock, track_stock FROM shop_variants WHERE id = $1 FOR UPDATE`, [vid])).rows[0];
    if (!v) throw new HttpError(404, "Variant not found");
    if (!v.track_stock) throw new HttpError(409, "Stock isn't tracked for this variant. Turn tracking on first.");
    const next = v.stock + b.delta;
    if (next < 0) throw new HttpError(409, `Only ${v.stock} in stock, so you can't remove ${-b.delta}.`);
    await db.query(`UPDATE shop_variants SET stock = $2, updated_at = now() WHERE id = $1`, [vid, next]);
    await db.query(`INSERT INTO shop_stock_movements (variant_id, delta, balance_after, reason, note, created_by) VALUES ($1,$2,$3,$4,$5,$6)`, [vid, b.delta, next, b.reason, b.note ?? null, req.user.id]);
    return v.product_id;
  });
  res.json({ data: await loadProduct(pid) });
});
const movements = wrap(async (req, res) => {
  const vid = id(req.params.variantId, "Variant not found");
  await variantProduct(vid);
  const { rows } = await query(
    `SELECT m.*, a.display_name AS by_name FROM shop_stock_movements m LEFT JOIN auth_accounts a ON a.id = m.created_by WHERE m.variant_id = $1 ORDER BY m.created_at DESC, m.id LIMIT 200`, [vid]);
  res.json({ data: rows.map((m) => ({ id: m.id, delta: m.delta, balanceAfter: m.balance_after, reason: m.reason, note: m.note, orderId: m.order_id, by: m.by_name, createdAt: m.created_at })) });
});
const lowStock = wrap(async (req, res) => {
  const scope = req.vendorScope ?? null;
  const { rows } = await query(
    `SELECT v.*, p.name AS product_name, p.status AS product_status FROM shop_variants v JOIN shop_products p ON p.id = v.product_id
      WHERE v.track_stock AND v.active AND v.stock <= v.low_stock_threshold AND p.status <> 'archived' ${scope ? "AND p.vendor_id = $1" : ""} ORDER BY v.stock, p.name LIMIT 200`, scope ? [scope] : []);
  res.json({ data: rows.map((r) => ({ ...variantOut(r), productName: r.product_name, productStatus: r.product_status })) });
});

// ---- images: a pasted link, or an uploaded photo (PNG/JPEG/WebP, 1.5 MB max) stored on Cloudinary
const imageBody = z.object({ url: urlField, dataUrl: z.string().max(2_500_000).optional(), alt: opt(160) });
const MAX_IMAGES = 12;
const imageAdd = wrap(async (req, res) => {
  const pid = id(req.params.id, "Product not found");
  const b = imageBody.parse(req.body);
  if (!b.url && !b.dataUrl) throw new HttpError(400, "Add a photo or a link to one");
  const have = await query(`SELECT count(*)::int AS n, COALESCE(max(sort_order), -1) AS top FROM shop_product_images WHERE product_id = $1`, [pid]);
  if (!(await query(`SELECT 1 FROM shop_products WHERE id = $1`, [pid])).rows.length) throw new HttpError(404, "Product not found");
  if (have.rows[0].n >= MAX_IMAGES) throw new HttpError(409, `A product can have up to ${MAX_IMAGES} photos`);
  const iid = crypto.randomUUID();
  let url = b.url;
  if (b.dataUrl) url = await cloudinary.uploadShopImage(pid, iid, parseLogoDataUrl(b.dataUrl, { maxBytes: 1.5 * 1024 * 1024, label: "Photo" }));
  await query(`INSERT INTO shop_product_images (id, product_id, url, alt, sort_order) VALUES ($1,$2,$3,$4,$5)`, [iid, pid, url, b.alt ?? null, have.rows[0].top + 1]);
  res.status(201).json({ data: await loadProduct(pid) });
});
const imageUpdate = wrap(async (req, res) => {
  const iid = id(req.params.imageId, "Photo not found");
  const b = z.object({ alt: opt(160), sortOrder: intIn(0, 1000, "Enter a number").optional() }).parse(req.body);
  const sets = [], vals = [iid];
  if (b.alt !== undefined) { vals.push(b.alt); sets.push(`alt = $${vals.length}`); }
  if (b.sortOrder !== undefined) { vals.push(b.sortOrder); sets.push(`sort_order = $${vals.length}`); }
  if (!sets.length) throw new HttpError(400, "Nothing to update");
  const r = await query(`UPDATE shop_product_images SET ${sets.join(", ")} WHERE id = $1 RETURNING product_id`, vals);
  if (!r.rows[0]) throw new HttpError(404, "Photo not found");
  res.json({ data: await loadProduct(r.rows[0].product_id) });
});
const imageReorder = wrap(async (req, res) => {
  const pid = id(req.params.id, "Product not found");
  const { ids } = z.object({ ids: z.array(idSchema).min(1).max(MAX_IMAGES) }).parse(req.body);
  const cur = (await query(`SELECT id FROM shop_product_images WHERE product_id = $1`, [pid])).rows.map((r) => r.id);
  if (ids.length !== cur.length || !ids.every((i) => cur.includes(i))) throw new HttpError(400, "List every photo of this product exactly once");
  await tx(async (db) => { for (const [i, iid] of ids.entries()) await db.query(`UPDATE shop_product_images SET sort_order = $2 WHERE id = $1`, [iid, i]); });
  res.json({ data: await loadProduct(pid) });
});
const imageRemove = wrap(async (req, res) => {
  const iid = id(req.params.imageId, "Photo not found");
  const img = (await query(`SELECT * FROM shop_product_images WHERE id = $1`, [iid])).rows[0];
  if (!img) throw new HttpError(404, "Photo not found");
  const p = await loadProduct(img.product_id);
  if (p.status === "published" && p.images.length <= 1) throw new HttpError(409, "A published product needs at least one photo. Unpublish it first.");
  await query(`DELETE FROM shop_product_images WHERE id = $1`, [iid]);
  if (img.url.includes(`sportinuity/shop/${img.product_id}/${iid}`)) cloudinary.deleteShopImage(img.product_id, iid);
  res.json({ data: await loadProduct(img.product_id) });
});

module.exports = {
  login, me, staffList, staffCreate, staffUpdate,
  categoryList, categoryCreate, categoryUpdate, categoryRemove,
  productList, productGet, productCreate: productCreateH, productUpdate, productStatus, productRemove,
  variantAdd, variantUpdate, variantRemove, stockAdjust, movements, lowStock,
  imageAdd, imageUpdate, imageReorder, imageRemove,
  loadProduct, wrap, id, tx, opt, urlField, blank, intIn, slugify, uniqueSlug,
};
