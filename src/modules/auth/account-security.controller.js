// Email verification and password reset, shared by customers, sellers and teams.
// Soft gate: new accounts can sign in straight away; only sensitive steps ask for a verified email.
const { z } = require("zod");
const bcrypt = require("bcryptjs");
const { query } = require("../../config/db");
const { HttpError } = require("../../shared/http-error");
const tokens = require("../../shared/email-tokens");
const notify = require("../../shared/mail/notify");

const AUDIENCE_TYPE = { customer: ["customer"], vendor: ["vendor"], team: ["team_admin"], staff: ["manager", "shop_manager", "owner"] };

/** Guest orders placed with this (now verified) email become part of the customer's account. */
async function linkGuestOrders(accountId, email) {
  const r = await query(`UPDATE shop_orders SET customer_id = $1 WHERE customer_id IS NULL AND lower(contact_email) = lower($2)`, [accountId, email]);
  return r.rowCount;
}

const tokenBody = z.object({ token: z.string().min(20).max(200) });
const verify = async (req, res, next) => {
  try {
    const { token } = tokenBody.parse(req.body);
    const id = await tokens.consume(token, "verify_email");
    const acc = (await query(`UPDATE auth_accounts SET email_verified_at = COALESCE(email_verified_at, now()) WHERE id = $1 RETURNING id, email, account_type`, [id])).rows[0];
    if (acc.account_type === "customer") await linkGuestOrders(acc.id, acc.email);
    res.json({ verified: true, accountType: acc.account_type });
  } catch (e) { next(e); }
};

const resend = async (req, res, next) => {
  try {
    if (req.user.emailVerified) return res.json({ alreadyVerified: true });
    if (await tokens.issuedRecently(req.user.id, "verify_email")) throw new HttpError(429, "We just sent you an email. Please wait a minute before asking for another.");
    await notify.sendVerification({ id: req.user.id, email: req.user.email, name: req.user.name, account_type: req.user.role });
    res.json({ sent: true });
  } catch (e) { next(e); }
};

const forgotBody = z.object({ email: z.string().trim().email().max(254), audience: z.enum(["customer", "vendor", "team", "staff"]) });
const forgot = async (req, res, next) => {
  try {
    const b = forgotBody.parse(req.body);
    // Same answer whether or not the email exists, so this can't be used to find out who has an account.
    const reply = () => res.json({ message: "If there's an account for that email, we've sent a link to reset the password." });
    const acc = (await query(`SELECT id, email, display_name AS name, account_type FROM auth_accounts WHERE lower(email) = lower($1) AND account_type = ANY($2) AND account_status = 'active'`, [b.email, AUDIENCE_TYPE[b.audience]])).rows[0];
    if (acc && !(await tokens.issuedRecently(acc.id, "reset_password"))) notify.sendPasswordReset(acc);
    reply();
  } catch (e) { next(e); }
};

const resetBody = z.object({ token: z.string().min(20).max(200), newPassword: z.string().min(8, "Use at least 8 characters").max(128) });
const reset = async (req, res, next) => {
  try {
    const b = resetBody.parse(req.body);
    const id = await tokens.consume(b.token, "reset_password");
    // Following the link proves the person controls the inbox, so the email counts as verified too.
    const acc = (await query(
      `UPDATE auth_accounts SET password_hash = $2, password_set = true, password_changed_at = now(), email_verified_at = COALESCE(email_verified_at, now()), updated_at = now() WHERE id = $1 RETURNING id, email, account_type`,
      [id, await bcrypt.hash(b.newPassword, 12)])).rows[0];
    if (acc.account_type === "customer") await linkGuestOrders(acc.id, acc.email);
    res.json({ ok: true });
  } catch (e) { next(e); }
};

module.exports = { verify, resend, forgot, reset, linkGuestOrders };
