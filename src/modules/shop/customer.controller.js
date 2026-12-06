// Customer accounts for the shop (mounted at /api/shop/account). Optional: guests can still check out.
// A signed-in buyer sees only orders placed while signed in, or guest orders they claim with the order number plus the email/phone used.
// (Orders are never linked by email alone: emails aren't verified, so that would expose other people's orders.)
const { z } = require("zod");
const bcrypt = require("bcryptjs");
const jwt = require("jsonwebtoken");
const { query, pool } = require("../../config/db");
const { HttpError } = require("../../shared/http-error");
const { signToken, requireRole } = require("../../shared/middleware/auth");
const orders = require("./orders.controller");
const pub = require("./public.controller");
const notify = require("../../shared/mail/notify");
const { verifyGoogleCredential } = require("../../shared/google-auth");
const { linkGuestOrders } = require("../auth/account-security.controller");

const { wrap, opt, uuid } = orders;
const tokenFor = (a) => signToken({ sub: a.id, email: a.email, role: "customer" }, "30d");
const userOut = (a, c) => ({ id: a.id, email: a.email, name: a.name, phone: c.phone, emailVerified: !!a.email_verified_at || a.emailVerified === true, hasPassword: a.password_set !== false });

const registerBody = z.object({
  name: z.string().trim().min(2, "Enter your name").max(120),
  email: z.string().trim().toLowerCase().email("Enter a valid email").max(254),
  phone: opt(40),
  password: z.string().min(8, "Use at least 8 characters").max(128),
});
const loginBody = z.object({ email: z.string().trim().email(), password: z.string().min(8).max(128) });

const register = wrap(async (req, res) => {
  await require("../../shared/settings").assertSignupsOpen("customers");
  const b = registerBody.parse(req.body);
  if ((await query(`SELECT 1 FROM auth_accounts WHERE lower(email) = $1`, [b.email])).rows.length) throw new HttpError(409, "An account already exists for this email. Try signing in.");
  const hash = await bcrypt.hash(b.password, 12);
  const client = await pool.connect();
  let account, customer;
  try {
    await client.query("BEGIN");
    account = (await client.query(`INSERT INTO auth_accounts (email, display_name, password_hash, account_type) VALUES ($1,$2,$3,'customer') RETURNING id, email, display_name AS name, email_verified_at`, [b.email, b.name, hash])).rows[0];
    customer = (await client.query(`INSERT INTO shop_customers (auth_account_id, phone) VALUES ($1,$2) RETURNING *`, [account.id, b.phone ?? null])).rows[0];
    await client.query("COMMIT");
  } catch (e) {
    await client.query("ROLLBACK");
    if (e.code === "23505") throw new HttpError(409, "An account already exists for this email. Try signing in.");
    throw e;
  } finally { client.release(); }
  notify.sendVerification({ ...account, account_type: "customer" });
  res.status(201).json({ user: userOut(account, customer), token: tokenFor(account) });
});

const login = wrap(async (req, res) => {
  const b = loginBody.parse(req.body);
  const r = (await query(
    `SELECT a.id, a.email, a.password_hash, a.display_name AS name, a.account_status, a.email_verified_at, a.password_set, c.phone
       FROM auth_accounts a JOIN shop_customers c ON c.auth_account_id = a.id WHERE lower(a.email) = lower($1) AND a.account_type = 'customer'`, [b.email])).rows[0];
  if (!r || r.account_status !== "active" || !(await bcrypt.compare(b.password, r.password_hash))) return res.status(401).json({ message: "Invalid email or password" });
  res.json({ user: userOut(r, r), token: tokenFor(r) });
});

const googleConfig = (_req, res) => res.json({ clientId: process.env.GOOGLE_CLIENT_ID || null });
const googleBody = z.object({ credential: z.string().min(20).max(8000) });
/** Sign in or sign up with a Google ID token. Links to an existing customer with the same (Google-verified) email. */
const google = wrap(async (req, res) => {
  const { credential } = googleBody.parse(req.body);
  const g = await verifyGoogleCredential(credential);
  const client = await pool.connect();
  let account, isNew = false;
  try {
    await client.query("BEGIN");
    const byId = (await client.query(`SELECT a.* FROM auth_identities i JOIN auth_accounts a ON a.id = i.account_id WHERE i.provider = 'google' AND i.provider_user_id = $1`, [g.sub])).rows[0];
    if (byId) account = byId;
    else {
      const byEmail = (await client.query(`SELECT * FROM auth_accounts WHERE lower(email) = $1 FOR UPDATE`, [g.email])).rows[0];
      if (byEmail && byEmail.account_type !== "customer") throw new HttpError(409, "That email belongs to a different kind of Sportinuity account, so it can't be used for the shop.");
      if (byEmail) {
        account = byEmail;
        await client.query(`UPDATE auth_accounts SET email_verified_at = COALESCE(email_verified_at, now()) WHERE id = $1`, [account.id]);
      } else {
        await require("../../shared/settings").assertSignupsOpen("customers");
        isNew = true;
        account = (await client.query(`INSERT INTO auth_accounts (email, display_name, password_hash, account_type, email_verified_at, password_set) VALUES ($1,$2,$3,'customer', now(), false) RETURNING *`, [g.email, g.name, await bcrypt.hash(require("crypto").randomBytes(32).toString("hex"), 10)])).rows[0];
      }
      await client.query(`INSERT INTO shop_customers (auth_account_id) VALUES ($1) ON CONFLICT (auth_account_id) DO NOTHING`, [account.id]);
      await client.query(`INSERT INTO auth_identities (account_id, provider, provider_user_id, email) VALUES ($1,'google',$2,$3) ON CONFLICT (account_id, provider) DO NOTHING`, [account.id, g.sub, g.email]);
    }
    if (account.account_type !== "customer" || account.account_status !== "active") throw new HttpError(401, "This account can't sign in.");
    await client.query("COMMIT");
  } catch (e) { await client.query("ROLLBACK"); throw e; } finally { client.release(); }
  await linkGuestOrders(account.id, account.email);
  const c = (await query(`SELECT phone FROM shop_customers WHERE auth_account_id = $1`, [account.id])).rows[0];
  res.status(isNew ? 201 : 200).json({ user: userOut({ id: account.id, email: account.email, name: account.display_name, email_verified_at: account.email_verified_at || new Date(), password_set: account.password_set }, c), token: tokenFor({ id: account.id, email: account.email }), isNew });
});

/** Requires a signed-in customer and loads their shop profile into req.customer. */
const customerOnly = (req, res, next) => requireRole("customer")(req, res, (err) => {
  if (err) return next(err);
  query(`SELECT * FROM shop_customers WHERE auth_account_id = $1`, [req.user.id]).then(({ rows }) => {
    if (!rows[0]) return next(new HttpError(403, "No customer profile on this account"));
    req.customer = rows[0];
    next();
  }, next);
});

/** For checkout: if a valid customer token is sent, the order is attached to that account. Never fails the request. */
const optionalCustomer = async (req, _res, next) => {
  try {
    const token = (req.headers.authorization || "").replace(/^Bearer\s+/i, "");
    if (token) {
      const claims = jwt.verify(token, process.env.JWT_SECRET, { algorithms: ["HS256"] });
      const r = (await query(`SELECT a.id FROM auth_accounts a JOIN shop_customers c ON c.auth_account_id = a.id WHERE a.id = $1 AND a.account_status = 'active' AND a.account_type = 'customer'`, [claims.sub])).rows[0];
      if (r) req.customerAccountId = r.id;
    }
  } catch { /* guest checkout */ }
  next();
};

const me = wrap(async (req, res) => res.json({ user: userOut({ id: req.user.id, email: req.user.email, name: req.user.name, emailVerified: req.user.emailVerified, password_set: req.user.passwordSet }, req.customer) }));
const profileBody = z.object({ name: z.string().trim().min(2).max(120), phone: opt(40) });
const profilePatch = wrap(async (req, res) => {
  const b = profileBody.parse(req.body);
  await query(`UPDATE auth_accounts SET display_name = $2 WHERE id = $1`, [req.user.id, b.name]);
  const c = (await query(`UPDATE shop_customers SET phone = $2, updated_at = now() WHERE id = $1 RETURNING *`, [req.customer.id, b.phone ?? null])).rows[0];
  res.json({ user: userOut({ id: req.user.id, email: req.user.email, name: b.name, emailVerified: req.user.emailVerified, password_set: req.user.passwordSet }, c) });
});
const passwordBody = z.object({ currentPassword: z.string().max(128).optional(), newPassword: z.string().min(8, "Use at least 8 characters").max(128) });
const password = wrap(async (req, res) => {
  const b = passwordBody.parse(req.body);
  const r = (await query(`SELECT password_hash, password_set FROM auth_accounts WHERE id = $1`, [req.user.id])).rows[0];
  // People who joined with Google have no password yet, so they can just set one.
  if (r.password_set && !(await bcrypt.compare(b.currentPassword || "", r.password_hash))) throw new HttpError(400, "Your current password isn't right");
  await query(`UPDATE auth_accounts SET password_hash = $2, password_set = true WHERE id = $1`, [req.user.id, await bcrypt.hash(b.newPassword, 12)]);
  res.json({ ok: true });
});

// ---- saved addresses
const addrOut = (a) => ({ id: a.id, label: a.label, recipient: a.recipient, phone: a.phone, address: a.address, city: a.city, country: String(a.country).trim(), notes: a.notes, isDefault: a.is_default });
const addrBody = z.object({
  label: z.string().trim().min(1, "Give the address a name, e.g. Home").max(40),
  recipient: z.string().trim().min(2, "Enter the recipient's name").max(120),
  phone: opt(40),
  address: z.string().trim().min(3, "Enter the street address").max(300),
  city: z.string().trim().min(2, "Enter the city").max(120),
  country: z.string().trim().toUpperCase().regex(/^[A-Z]{2}$/, "Choose a country"),
  notes: opt(500),
  isDefault: z.boolean().optional(),
});
const MAX_ADDR = 10;
const addrList = wrap(async (req, res) => res.json({ data: (await query(`SELECT * FROM shop_customer_addresses WHERE customer_id = $1 ORDER BY is_default DESC, created_at`, [req.customer.id])).rows.map(addrOut) }));

async function saveAddr(req, res, addrId) {
  const b = addrBody.parse(req.body);
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query(`SELECT 1 FROM shop_customers WHERE id = $1 FOR UPDATE`, [req.customer.id]);
    const mine = (await client.query(`SELECT id, is_default FROM shop_customer_addresses WHERE customer_id = $1`, [req.customer.id])).rows;
    if (!addrId && mine.length >= MAX_ADDR) throw new HttpError(409, `You can save up to ${MAX_ADDR} addresses`);
    if (addrId && !mine.some((m) => m.id === addrId)) throw new HttpError(404, "Address not found");
    const makeDefault = b.isDefault === true || mine.length === 0 || (addrId && mine.find((m) => m.id === addrId).is_default && b.isDefault !== false);
    if (makeDefault) await client.query(`UPDATE shop_customer_addresses SET is_default = false WHERE customer_id = $1`, [req.customer.id]);
    const vals = [b.label, b.recipient, b.phone ?? null, b.address, b.city, b.country, b.notes ?? null, !!makeDefault];
    const row = addrId
      ? (await client.query(`UPDATE shop_customer_addresses SET label=$3, recipient=$4, phone=$5, address=$6, city=$7, country=$8, notes=$9, is_default=$10 WHERE id=$1 AND customer_id=$2 RETURNING *`, [addrId, req.customer.id, ...vals])).rows[0]
      : (await client.query(`INSERT INTO shop_customer_addresses (customer_id, label, recipient, phone, address, city, country, notes, is_default) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING *`, [req.customer.id, ...vals])).rows[0];
    await client.query("COMMIT");
    res.status(addrId ? 200 : 201).json({ data: addrOut(row) });
  } catch (e) { await client.query("ROLLBACK"); throw e; } finally { client.release(); }
}
const addrCreate = wrap((req, res) => saveAddr(req, res, null));
const addrUpdate = wrap((req, res) => saveAddr(req, res, uuid(req.params.addressId)));
const addrRemove = wrap(async (req, res) => {
  const aid = uuid(req.params.addressId);
  const r = (await query(`DELETE FROM shop_customer_addresses WHERE id = $1 AND customer_id = $2 RETURNING is_default`, [aid, req.customer.id])).rows[0];
  if (!r) throw new HttpError(404, "Address not found");
  if (r.is_default) await query(`UPDATE shop_customer_addresses SET is_default = true WHERE id = (SELECT id FROM shop_customer_addresses WHERE customer_id = $1 ORDER BY created_at LIMIT 1)`, [req.customer.id]);
  res.json({ ok: true });
});

// ---- orders
const orderList = wrap(async (req, res) => {
  const rows = (await query(
    `SELECT reference, status, total_cents, currency, created_at, (SELECT COALESCE(sum(quantity),0)::int FROM shop_order_items i WHERE i.order_id = o.id) AS item_count
       FROM shop_orders o WHERE customer_id = $1 ORDER BY created_at DESC LIMIT 100`, [req.user.id])).rows;
  res.json({ data: rows.map((r) => ({ reference: r.reference, status: r.status, totalCents: r.total_cents, currency: String(r.currency).trim(), itemCount: r.item_count, createdAt: r.created_at })) });
});
async function ownedId(req) {
  const ref = String(req.params.reference || "").toUpperCase();
  if (!/^SO-\d{1,10}$/.test(ref)) throw new HttpError(404, "Order not found");
  const r = (await query(`SELECT id FROM shop_orders WHERE reference = $1 AND customer_id = $2`, [ref, req.user.id])).rows[0];
  if (!r) throw new HttpError(404, "Order not found");
  return r.id;
}
const orderGet = wrap(async (req, res) => res.json({ data: pub.publicOrder(await orders.load(await ownedId(req)), await orders.getSettings()) }));
const orderInvoice = wrap(async (req, res) => {
  const id = await ownedId(req);
  if (!(await orders.load(id)).invoice) throw new HttpError(404, "The invoice hasn't been issued yet");
  orders.sendPdf(res, await orders.buildInvoicePdf(id));
});
/** Attach an earlier guest order to this account. Needs the same proof as the guest lookup. */
const claimBody = z.object({ reference: z.string().trim().toUpperCase().regex(/^SO-\d{1,10}$/, "Enter an order number like SO-1001"), contact: z.string().trim().min(3).max(200) });
const orderClaim = wrap(async (req, res) => {
  const b = claimBody.parse(req.body);
  const id = await pub.findOwned(b);
  const cur = (await query(`SELECT customer_id FROM shop_orders WHERE id = $1`, [id])).rows[0];
  if (cur.customer_id && cur.customer_id !== req.user.id) throw new HttpError(409, "That order already belongs to another account");
  await query(`UPDATE shop_orders SET customer_id = $2 WHERE id = $1`, [id, req.user.id]);
  res.json({ reference: b.reference });
});

module.exports = { google, googleConfig, register, login, customerOnly, optionalCustomer, me, profilePatch, password, addrList, addrCreate, addrUpdate, addrRemove, orderList, orderGet, orderInvoice, orderClaim };
