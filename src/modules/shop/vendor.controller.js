// Vendor portal API (mounted at /api/vendor): sellers apply, sign in, and manage their own products and stock.
// Vendors never see other sellers' data: every product/variant/image id is checked against the signed-in vendor (404 otherwise).
// Product flow: draft -> submit -> pending_review -> (shop team) published, or back to draft with a note.
const { z } = require("zod");
const bcrypt = require("bcryptjs");
const crypto = require("crypto");
const { query, pool } = require("../../config/db");
const { HttpError } = require("../../shared/http-error");
const { signToken } = require("../../shared/middleware/auth");
const { parseLogoDataUrl } = require("../../shared/logo-upload");
const cloudinary = require("../../shared/cloudinary");
const notify = require("../../shared/mail/notify");
const admin = require("./admin.controller");

const { wrap, id, opt, urlField, uniqueSlug } = admin;

const vendorOut = (v) => ({
  id: v.id, slug: v.slug, name: v.name, description: v.description, logoUrl: v.logo_url,
  contactName: v.contact_name, contactEmail: v.contact_email, contactPhone: v.contact_phone,
  country: v.country, city: v.city, address: v.address, websiteUrl: v.website_url, payoutDetails: v.payout_details,
  status: v.status, reviewNote: v.status === "approved" ? null : v.review_note, commissionPercent: v.commission_bps / 100,
  approvedAt: v.approved_at, createdAt: v.created_at,
});
const mailOut = (v) => ({ id: v.id, name: v.name, contactName: v.contact_name, contactEmail: v.contact_email, contactPhone: v.contact_phone, city: v.city, country: v.country, websiteUrl: v.website_url });
const tokenFor = (a) => signToken({ sub: a.id, email: a.email, role: "vendor" });
const userOut = (a, v) => ({ id: a.id, email: a.email, name: a.name, role: "vendor", vendorId: v.id, vendorName: v.name, vendorStatus: v.status, emailVerified: !!a.email_verified_at || a.emailVerified === true });

// ---- sign-up and sign-in
const registerBody = z.object({
  businessName: z.string().trim().min(2, "Enter your business name").max(120),
  contactName: z.string().trim().min(2, "Enter your name").max(120),
  email: z.string().trim().toLowerCase().email("Enter a valid email").max(254),
  phone: opt(40),
  password: z.string().min(8, "Use at least 8 characters").max(128),
  description: opt(2000),
  country: opt(80),
  city: opt(80),
  address: opt(300),
  websiteUrl: urlField,
  agreeTerms: z.literal(true, { error: "Please accept the seller terms to apply" }),
});
const loginBody = z.object({ email: z.string().trim().email(), password: z.string().min(8).max(128) });

const register = wrap(async (req, res) => {
  await require("../../shared/settings").assertSignupsOpen("vendors");
  const b = registerBody.parse(req.body);
  if ((await query(`SELECT 1 FROM auth_accounts WHERE lower(email) = $1`, [b.email])).rows.length) throw new HttpError(409, "An account already exists for this email");
  const hash = await bcrypt.hash(b.password, 12);
  const client = await pool.connect();
  let account, vendor;
  try {
    await client.query("BEGIN");
    account = (await client.query(`INSERT INTO auth_accounts (email, display_name, password_hash, account_type) VALUES ($1,$2,$3,'vendor') RETURNING id, email, display_name AS name, email_verified_at`, [b.email, b.contactName, hash])).rows[0];
    const slug = await uniqueSlug("shop_vendors", b.businessName, client);
    vendor = (await client.query(
      `INSERT INTO shop_vendors (auth_account_id, slug, name, description, contact_name, contact_email, contact_phone, country, city, address, website_url, terms_agreed_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11, now()) RETURNING *`,
      [account.id, slug, b.businessName, b.description ?? null, b.contactName, b.email, b.phone ?? null, b.country ?? null, b.city ?? null, b.address ?? null, b.websiteUrl ?? null])).rows[0];
    await client.query("COMMIT");
  } catch (e) {
    await client.query("ROLLBACK");
    if (e.code === "23505") throw new HttpError(409, "An account already exists for this email");
    throw e;
  } finally {
    client.release();
  }
  notify.vendorApplied(mailOut(vendor));
  notify.sendVerification({ ...account, account_type: "vendor" });
  res.status(201).json({ user: userOut(account, vendor), vendor: vendorOut(vendor), token: tokenFor(account) });
});

const login = wrap(async (req, res) => {
  const b = loginBody.parse(req.body);
  const { rows } = await query(
    `SELECT a.id AS account_id, a.email, a.password_hash, a.display_name AS account_name, a.account_status, a.email_verified_at, v.*
       FROM auth_accounts a JOIN shop_vendors v ON v.auth_account_id = a.id WHERE lower(a.email) = lower($1) AND a.account_type = 'vendor'`, [b.email]);
  const r = rows[0];
  if (!r || r.account_status !== "active" || !(await bcrypt.compare(b.password, r.password_hash))) return res.status(401).json({ message: "Invalid email or password" });
  const acc = { id: r.account_id, email: r.email, name: r.account_name, email_verified_at: r.email_verified_at };
  res.json({ user: userOut(acc, r), vendor: vendorOut(r), token: tokenFor(acc) });
});

// ---- guards
const { requireRole } = require("../../shared/middleware/auth");
/** Signed in as a vendor: loads their seller record. Pending/rejected/suspended sellers can still sign in and see their status. */
const vendorOnly = (req, res, next) => requireRole("vendor")(req, res, (err) => {
  if (err) return next(err);
  query(`SELECT * FROM shop_vendors WHERE auth_account_id = $1`, [req.user.id]).then(({ rows }) => {
    if (!rows[0]) return next(new HttpError(403, "No seller profile on this account"));
    req.vendor = rows[0];
    req.vendorScope = rows[0].id;
    next();
  }, next);
});
const approvedOnly = (req, _res, next) => {
  const s = req.vendor.status;
  if (s === "approved") return next();
  next(new HttpError(403, s === "pending" ? "Your seller application is still being reviewed." : s === "suspended" ? "Your seller account is paused. Contact our team." : "Your seller application wasn't approved."));
};
/** Chains an async guard (that throws) into Express middleware. */
const guard = (fn) => (req, res, next) => fn(req, res).then(() => next(), next);
/** The product in the URL must be this vendor's; the same 404 is used for "missing" and "not yours". */
const ownProduct = guard(async (req) => {
  const pid = id(req.params.id, "Product not found");
  const r = (await query(`SELECT vendor_id, status FROM shop_products WHERE id = $1`, [pid])).rows[0];
  if (!r || r.vendor_id !== req.vendor.id) throw new HttpError(404, "Product not found");
  req.productStatus = r.status;
});
const ownVariant = guard(async (req) => {
  const vid = id(req.params.variantId, "Variant not found");
  const r = (await query(`SELECT p.vendor_id, p.status FROM shop_variants v JOIN shop_products p ON p.id = v.product_id WHERE v.id = $1`, [vid])).rows[0];
  if (!r || r.vendor_id !== req.vendor.id) throw new HttpError(404, "Variant not found");
  req.productStatus = r.status;
});
const ownImage = guard(async (req) => {
  const iid = id(req.params.imageId, "Photo not found");
  const r = (await query(`SELECT p.vendor_id, p.status FROM shop_product_images i JOIN shop_products p ON p.id = i.product_id WHERE i.id = $1`, [iid])).rows[0];
  if (!r || r.vendor_id !== req.vendor.id) throw new HttpError(404, "Photo not found");
  req.productStatus = r.status;
});
/** Content can't change while the shop team is reviewing it. */
const notInReview = (req, _res, next) =>
  req.productStatus === "pending_review" ? next(new HttpError(409, "This product is being reviewed. Withdraw it first if you want to change it.")) : next();
/** Fields only the shop team controls are dropped from vendor requests. */
const stripTeamFields = (req, _res, next) => {
  if (req.body && typeof req.body === "object") { delete req.body.vendorId; delete req.body.featured; }
  next();
};

// ---- profile
const me = wrap(async (req, res) => res.json({ user: userOut({ id: req.user.id, email: req.user.email, name: req.user.name, emailVerified: req.user.emailVerified }, req.vendor), vendor: vendorOut(req.vendor) }));
const profileBody = z.object({
  name: z.string().trim().min(2).max(120),
  description: opt(2000),
  contactName: z.string().trim().min(2).max(120),
  contactPhone: opt(40),
  country: opt(80),
  city: opt(80),
  address: opt(300),
  websiteUrl: urlField,
  payoutDetails: opt(1000),
  logoUrl: urlField,
  logoDataUrl: z.string().max(2_500_000).optional(),
}).partial();
const profilePatch = wrap(async (req, res) => {
  const b = profileBody.parse(req.body);
  const cols = { name: "name", description: "description", contactName: "contact_name", contactPhone: "contact_phone", country: "country", city: "city", address: "address", websiteUrl: "website_url", payoutDetails: "payout_details", logoUrl: "logo_url" };
  const sets = [], vals = [req.vendor.id];
  if (b.logoDataUrl) b.logoUrl = await cloudinary.uploadShopImage(`vendor-${req.vendor.id}`, crypto.randomUUID(), parseLogoDataUrl(b.logoDataUrl, { maxBytes: 1.5 * 1024 * 1024, label: "Logo" }));
  for (const [k, col] of Object.entries(cols)) if (b[k] !== undefined) { vals.push(b[k]); sets.push(`${col} = $${vals.length}`); }
  if (!sets.length) throw new HttpError(400, "Nothing to update");
  const { rows } = await query(`UPDATE shop_vendors SET ${sets.join(", ")}, updated_at = now() WHERE id = $1 RETURNING *`, vals);
  if (b.contactName) await query(`UPDATE auth_accounts SET display_name = $2 WHERE id = $1`, [req.user.id, b.contactName]);
  res.json({ vendor: vendorOut(rows[0]) });
});
const password = wrap(async (req, res) => {
  const b = z.object({ currentPassword: z.string().min(1).max(128), newPassword: z.string().min(8, "Use at least 8 characters").max(128) }).parse(req.body);
  const a = (await query(`SELECT password_hash FROM auth_accounts WHERE id = $1`, [req.user.id])).rows[0];
  if (!(await bcrypt.compare(b.currentPassword, a.password_hash))) throw new HttpError(400, "Your current password isn't right");
  await query(`UPDATE auth_accounts SET password_hash = $2 WHERE id = $1`, [req.user.id, await bcrypt.hash(b.newPassword, 12)]);
  res.json({ ok: true });
});

const summary = wrap(async (req, res) => {
  const vid = req.vendor.id;
  const [counts, low, toSend] = await Promise.all([
    query(`SELECT status, count(*)::int AS n FROM shop_products WHERE vendor_id = $1 GROUP BY status`, [vid]),
    query(`SELECT count(*)::int AS n FROM shop_variants v JOIN shop_products p ON p.id = v.product_id WHERE p.vendor_id = $1 AND p.status <> 'archived' AND v.track_stock AND v.active AND v.stock <= v.low_stock_threshold`, [vid]),
    query(`SELECT count(*)::int AS n FROM shop_shipments WHERE vendor_id = $1 AND status = 'paid'`, [vid]),
  ]);
  res.json({ data: { vendor: vendorOut(req.vendor), products: Object.fromEntries(counts.rows.map((r) => [r.status, r.n])), lowStock: low.rows[0].n, ordersToSend: toSend.rows[0].n } });
});

// ---- product lifecycle (vendors can't publish; the shop team does)
const transition = wrap(async (req, res) => {
  const pid = id(req.params.id, "Product not found");
  const { action } = z.object({ action: z.enum(["submit", "withdraw", "hide", "restore"]) }).parse(req.body);
  const p = await admin.loadProduct(pid);
  const rules = { submit: ["draft", "pending_review"], withdraw: ["pending_review", "draft"], hide: ["published", "archived"], restore: ["archived", "draft"] };
  const [from, to] = rules[action];
  if (p.status !== from) throw new HttpError(409, `This product is ${p.status.replace("_", " ")}, so it can't be ${action === "submit" ? "submitted" : action === "withdraw" ? "withdrawn" : action === "hide" ? "hidden" : "restored"}.`);
  if (action === "submit") {
    if (!req.user.emailVerified) throw new HttpError(403, "Please confirm your email address before submitting products. We sent you a link when you signed up.", "email_unverified");
    if (!p.variants.some((v) => v.active)) throw new HttpError(400, "Add at least one active variant with a price before submitting.");
    if (!p.images.length) throw new HttpError(400, "Add at least one photo before submitting.");
  }
  await query(`UPDATE shop_products SET status = $2, review_note = CASE WHEN $2 = 'pending_review' THEN NULL ELSE review_note END, updated_at = now() WHERE id = $1`, [pid, to]);
  const out = await admin.loadProduct(pid);
  if (action === "submit") notify.vendorProductSubmitted(out, mailOut(req.vendor));
  res.json({ data: out });
});

module.exports = { register, login, me, profilePatch, password, summary, transition, vendorOnly, approvedOnly, ownProduct, ownVariant, ownImage, notInReview, stripTeamFields, vendorOut, mailOut };
