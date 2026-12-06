// Owner sign-in, own profile and password. Owner tokens are short (4h) and only open /api/owner.
const bcrypt = require("bcryptjs");
const { z } = require("zod");
const { query } = require("../../config/db");
const { signToken } = require("../../shared/middleware/auth");
const { HttpError } = require("../../shared/http-error");
const audit = require("../../shared/audit");
const { wrap } = require("./util");

const out = (a) => ({ id: a.id, email: a.email, name: a.name, role: "owner" });
const tokenFor = (a) => signToken({ sub: a.id, email: a.email, role: "owner" }, "4h");

const loginBody = z.object({ email: z.string().trim().email(), password: z.string().min(1).max(128) });
const login = wrap(async (req, res) => {
  const b = loginBody.parse(req.body);
  const a = (await query(
    `SELECT id, email, password_hash, display_name AS name, account_status FROM auth_accounts WHERE lower(email) = lower($1) AND account_type = 'owner'`, [b.email])).rows[0];
  if (!a || a.account_status !== "active" || !(await bcrypt.compare(b.password, a.password_hash))) {
    await audit.record(req, { action: "owner.login_failed", summary: "Failed owner sign-in", actor: { email: b.email.toLowerCase(), role: "owner" }, status: 401 });
    return res.status(401).json({ message: "Invalid email or password" });
  }
  await query(`UPDATE auth_accounts SET last_login_at = now() WHERE id = $1`, [a.id]);
  await audit.record(req, { action: "owner.login", summary: "Signed in", actor: { id: a.id, name: a.name, email: a.email, role: "owner" }, status: 200 });
  res.json({ user: out(a), token: tokenFor(a) });
});

const me = wrap(async (req, res) => res.json({ user: out(req.user) }));

const passwordBody = z.object({ currentPassword: z.string().min(1).max(128), newPassword: z.string().min(10, "Use at least 10 characters").max(128) });
const password = wrap(async (req, res) => {
  const b = passwordBody.parse(req.body);
  const row = (await query(`SELECT password_hash FROM auth_accounts WHERE id = $1`, [req.user.id])).rows[0];
  if (!(await bcrypt.compare(b.currentPassword, row.password_hash))) throw new HttpError(400, "Your current password is incorrect");
  if (b.currentPassword === b.newPassword) throw new HttpError(400, "Choose a password you haven't used just now");
  // Changing the password signs out every other session; this reply carries a fresh token for this one.
  await query(`UPDATE auth_accounts SET password_hash = $2, password_set = true, password_changed_at = now(), updated_at = now() WHERE id = $1`, [req.user.id, await bcrypt.hash(b.newPassword, 12)]);
  await audit.record(req, { action: "owner.password_changed", summary: "Changed own password", entityType: "account", entityId: req.user.id });
  res.json({ message: "Password updated", token: tokenFor(req.user) });
});

/** Re-checks the signed-in owner's password for sensitive actions. */
async function confirmOwnerPassword(req, supplied) {
  const row = (await query(`SELECT password_hash FROM auth_accounts WHERE id = $1`, [req.user.id])).rows[0];
  if (typeof supplied !== "string" || !supplied || !(await bcrypt.compare(supplied, row.password_hash)))
    throw new HttpError(403, "Enter your own password to confirm this change", "confirm_password");
}

module.exports = { login, me, password, confirmOwnerPassword };
