#!/usr/bin/env node
// Creates the first owner (or resets an owner's password). Run on the server where DATABASE_URL is set:
//   OWNER_PASSWORD='a-long-passphrase' node scripts/create-owner.js you@company.com "Your Name"
// The password comes from the environment so it never lands in shell history or process lists.
require("dotenv").config();
const bcrypt = require("bcryptjs");
const { pool } = require("../src/config/db");

(async () => {
  const [email, ...nameParts] = process.argv.slice(2);
  const name = nameParts.join(" ").trim();
  const password = process.env.OWNER_PASSWORD || "";
  if (!email || !/^\S+@\S+\.\S+$/.test(email) || name.length < 2 || password.length < 10) {
    console.error('Usage: OWNER_PASSWORD="at least 10 characters" node scripts/create-owner.js email@example.com "Full Name"');
    process.exit(1);
  }
  const hash = await bcrypt.hash(password, 12);
  const existing = (await pool.query(`SELECT id, account_type FROM auth_accounts WHERE lower(email) = lower($1)`, [email])).rows[0];
  if (existing && existing.account_type !== "owner") {
    console.error(`${email} already belongs to a ${existing.account_type} account. Use a different email.`);
    process.exit(1);
  }
  if (existing) {
    await pool.query(`UPDATE auth_accounts SET password_hash = $2, password_set = true, password_changed_at = now(), account_status = 'active', updated_at = now() WHERE id = $1`, [existing.id, hash]);
    console.log(`Updated the owner account for ${email}: new password set and any open sessions ended.`);
  } else {
    await pool.query(`INSERT INTO auth_accounts (email, display_name, password_hash, account_type, email_verified_at) VALUES (lower($1), $2, $3, 'owner', now())`, [email, name, hash]);
    console.log(`Created owner ${email}. Sign in at your owner console.`);
  }
  await pool.end();
})().catch((e) => {
  const parts = [e.message, e.code, ...(e.errors || []).map((x) => `${x.code || ""} ${x.address || ""}:${x.port || ""} ${x.message || ""}`.trim())].filter(Boolean);
  console.error("Could not create the owner: " + (parts.join(" | ") || String(e)));
  if (e.code === "ECONNREFUSED" || (e.errors || []).some((x) => x.code === "ECONNREFUSED")) console.error("The database refused the connection. Check DATABASE_URL in your .env (host, port) and that the database is reachable from this computer.");
  if (e.code === "42P01") console.error("The tables don't exist yet. Run the database migrations first.");
  process.exit(1);
});
