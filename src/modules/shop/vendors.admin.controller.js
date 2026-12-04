// Shop team's vendor management (mounted under /api/shop/admin/vendors): applications, approval, commission, suspension.
const { z } = require("zod");
const bcrypt = require("bcryptjs");
const { query, pool } = require("../../config/db");
const { HttpError } = require("../../shared/http-error");
const notify = require("../../shared/mail/notify");
const admin = require("./admin.controller");
const { vendorOut, mailOut } = require("./vendor.controller");

const { wrap, id, opt, urlField, uniqueSlug } = admin;

const LIST_SQL = `
  SELECT v.*,
    (SELECT count(*)::int FROM shop_products p WHERE p.vendor_id = v.id) AS product_count,
    (SELECT count(*)::int FROM shop_products p WHERE p.vendor_id = v.id AND p.status = 'published') AS published_count,
    (SELECT count(*)::int FROM shop_products p WHERE p.vendor_id = v.id AND p.status = 'pending_review') AS review_count
  FROM shop_vendors v`;
const out = (v) => ({
  ...vendorOut(v), reviewNote: v.review_note, commissionBps: v.commission_bps, managerNotes: v.manager_notes,
  productCount: Number(v.product_count ?? 0), publishedCount: Number(v.published_count ?? 0), reviewCount: Number(v.review_count ?? 0),
});

const list = wrap(async (req, res) => {
  const where = [], vals = [];
  if (req.query.status) { vals.push(String(req.query.status)); where.push(`v.status = $${vals.length}`); }
  if (req.query.q) { vals.push(`%${String(req.query.q).trim().slice(0, 80)}%`); where.push(`(v.name ILIKE $${vals.length} OR v.contact_name ILIKE $${vals.length} OR v.contact_email ILIKE $${vals.length})`); }
  const [rows, counts] = await Promise.all([
    query(`${LIST_SQL} ${where.length ? "WHERE " + where.join(" AND ") : ""} ORDER BY (v.status = 'pending') DESC, v.created_at DESC LIMIT 500`, vals),
    query(`SELECT status, count(*)::int AS n FROM shop_vendors GROUP BY status`),
  ]);
  res.json({ data: rows.rows.map(out), counts: Object.fromEntries(counts.rows.map((c) => [c.status, c.n])) });
});

async function load(vid) {
  const r = (await query(`${LIST_SQL} WHERE v.id = $1`, [vid])).rows[0];
  if (!r) throw new HttpError(404, "Vendor not found");
  return r;
}
const get = wrap(async (req, res) => res.json({ data: out(await load(id(req.params.id, "Vendor not found"))) }));

const percent = z.preprocess((v) => (v === "" || v == null ? undefined : Number(v)), z.number({ error: "Enter a percentage" }).min(0, "Use 0 to 100").max(100, "Use 0 to 100"));
const toBps = (p) => Math.round(p * 100);

const patchBody = z.object({
  name: z.string().trim().min(2).max(120),
  description: opt(2000),
  contactPhone: opt(40),
  country: opt(80),
  city: opt(80),
  address: opt(300),
  websiteUrl: urlField,
  payoutDetails: opt(1000),
  managerNotes: opt(4000),
  commissionPercent: percent,
}).partial();
const patch = wrap(async (req, res) => {
  const vid = id(req.params.id, "Vendor not found");
  const b = patchBody.parse(req.body);
  const cols = { name: "name", description: "description", contactPhone: "contact_phone", country: "country", city: "city", address: "address", websiteUrl: "website_url", payoutDetails: "payout_details", managerNotes: "manager_notes" };
  const sets = [], vals = [vid];
  for (const [k, col] of Object.entries(cols)) if (b[k] !== undefined) { vals.push(b[k]); sets.push(`${col} = $${vals.length}`); }
  if (b.commissionPercent !== undefined) { vals.push(toBps(b.commissionPercent)); sets.push(`commission_bps = $${vals.length}`); }
  if (!sets.length) throw new HttpError(400, "Nothing to update");
  const r = await query(`UPDATE shop_vendors SET ${sets.join(", ")}, updated_at = now() WHERE id = $1 RETURNING id`, vals);
  if (!r.rows[0]) throw new HttpError(404, "Vendor not found");
  res.json({ data: out(await load(vid)) });
});

// approve: pending/rejected -> approved. reject: pending -> rejected. suspend: approved -> suspended. reinstate: suspended -> approved.
const MOVES = { approve: [["pending", "rejected"], "approved", "approved"], reject: [["pending"], "rejected", "rejected"], suspend: [["approved"], "suspended", "suspended"], reinstate: [["suspended"], "approved", "reinstated"] };
const statusBody = z.object({ action: z.enum(["approve", "reject", "suspend", "reinstate"]), note: opt(1000) });
const setStatus = wrap(async (req, res) => {
  const vid = id(req.params.id, "Vendor not found");
  const b = statusBody.parse(req.body);
  const [from, to, mail] = MOVES[b.action];
  if (b.action === "reject" && !b.note) throw new HttpError(400, "Tell the seller why their application wasn't approved.");
  const cur = await load(vid);
  if (!from.includes(cur.status)) throw new HttpError(409, `This seller is ${cur.status}, so you can't ${b.action} them.`);
  await query(
    `UPDATE shop_vendors SET status = $2, review_note = $3, approved_at = CASE WHEN $2 = 'approved' THEN COALESCE(approved_at, now()) ELSE approved_at END, updated_at = now() WHERE id = $1`,
    [vid, to, b.note ?? null]);
  const next = await load(vid);
  notify.vendorStatusChanged(mailOut(next), mail, b.note ?? null);
  res.json({ data: out(next) });
});

// The shop team can add a seller directly (already approved), e.g. a partner who didn't apply themselves.
const createBody = z.object({
  businessName: z.string().trim().min(2, "Enter the business name").max(120),
  contactName: z.string().trim().min(2, "Enter the contact's name").max(120),
  email: z.string().trim().toLowerCase().email("Enter a valid email").max(254),
  password: z.string().min(8, "Use at least 8 characters").max(128),
  phone: opt(40), description: opt(2000), country: opt(80), city: opt(80), address: opt(300), websiteUrl: urlField,
  commissionPercent: percent.optional(),
});
const create = wrap(async (req, res) => {
  const b = createBody.parse(req.body);
  if ((await query(`SELECT 1 FROM auth_accounts WHERE lower(email) = $1`, [b.email])).rows.length) throw new HttpError(409, "An account already exists for this email");
  const hash = await bcrypt.hash(b.password, 12);
  const client = await pool.connect();
  let vid;
  try {
    await client.query("BEGIN");
    const acc = (await client.query(`INSERT INTO auth_accounts (email, display_name, password_hash, account_type) VALUES ($1,$2,$3,'vendor') RETURNING id`, [b.email, b.contactName, hash])).rows[0];
    const slug = await uniqueSlug("shop_vendors", b.businessName, client);
    vid = (await client.query(
      `INSERT INTO shop_vendors (auth_account_id, slug, name, description, contact_name, contact_email, contact_phone, country, city, address, website_url, commission_bps, status, approved_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,COALESCE($12,1000),'approved', now()) RETURNING id`,
      [acc.id, slug, b.businessName, b.description ?? null, b.contactName, b.email, b.phone ?? null, b.country ?? null, b.city ?? null, b.address ?? null, b.websiteUrl ?? null,
        b.commissionPercent === undefined ? null : toBps(b.commissionPercent)])).rows[0].id;
    await client.query("COMMIT");
  } catch (e) {
    await client.query("ROLLBACK");
    if (e.code === "23505") throw new HttpError(409, "An account already exists for this email");
    throw e;
  } finally {
    client.release();
  }
  res.status(201).json({ data: out(await load(vid)) });
});

/** Counts for the shop manager's "needs attention" badges. */
const reviewSummary = wrap(async (_req, res) => {
  const [v, p] = await Promise.all([
    query(`SELECT count(*)::int AS n FROM shop_vendors WHERE status = 'pending'`),
    query(`SELECT count(*)::int AS n FROM shop_products WHERE status = 'pending_review'`),
  ]);
  res.json({ data: { pendingVendors: v.rows[0].n, pendingProducts: p.rows[0].n } });
});

module.exports = { list, get, patch, setStatus, create, reviewSummary };
