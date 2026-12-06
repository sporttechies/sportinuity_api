// Organiser portal API (mounted at /api/organiser): organisers manage their own submitted events.
// Flow: draft -> submit -> pending_review -> (manager) published, or back to draft with a note.
// Organisers can edit only while an event is a draft; once it is live, our team handles changes.
const { z } = require("zod");
const bcrypt = require("bcryptjs");
const { query, pool } = require("../../config/db");
const { HttpError } = require("../../shared/http-error");
const { signToken } = require("../../shared/middleware/auth");
const notify = require("../../shared/mail/notify");
const c = require("./events.controller");

const { wrap, id } = c;

// ---- accounts
const registerBody = z.object({
  name: z.string().trim().min(2, "Enter your name").max(120),
  organisation: z.string().trim().min(2, "Enter your organisation").max(160),
  email: z.string().trim().toLowerCase().email("Enter a valid email").max(254),
  phone: z.preprocess((v) => (v === "" ? null : v), z.string().trim().max(40).nullable().optional()),
  password: z.string().min(8, "Use at least 8 characters").max(128),
});
const loginBody = z.object({ email: z.string().trim().email(), password: z.string().min(8).max(128) });

const userOut = (a) => ({ id: a.id, email: a.email, name: a.name, organisation: a.organisation, phone: a.phone ?? null, role: "organiser" });
const tokenFor = (a) => signToken({ sub: a.id, email: a.email, role: "organiser" });

const register = wrap(async (req, res) => {
  await require("../../shared/settings").assertSignupsOpen("organisers");
  const b = registerBody.parse(req.body);
  if ((await query(`SELECT 1 FROM auth_accounts WHERE lower(email) = $1`, [b.email])).rows.length)
    throw new HttpError(409, "An account already exists for this email");
  const hash = await bcrypt.hash(b.password, 12);
  const client = await pool.connect();
  let account;
  try {
    await client.query("BEGIN");
    account = (await client.query(
      `INSERT INTO auth_accounts (email, display_name, password_hash, account_type) VALUES ($1,$2,$3,'organiser') RETURNING id, email, display_name AS name`,
      [b.email, b.name, hash])).rows[0];
    await client.query(`INSERT INTO organiser_profiles (auth_account_id, organisation, phone) VALUES ($1,$2,$3)`, [account.id, b.organisation, b.phone ?? null]);
    await client.query("COMMIT");
  } catch (e) {
    await client.query("ROLLBACK");
    if (e.code === "23505") throw new HttpError(409, "An account already exists for this email");
    throw e;
  } finally {
    client.release();
  }
  const out = { ...account, organisation: b.organisation, phone: b.phone ?? null };
  notify.organiserRegistered({ name: out.name, email: out.email, organisation: out.organisation });
  res.status(201).json({ user: userOut(out), token: tokenFor(out) });
});

const login = wrap(async (req, res) => {
  const b = loginBody.parse(req.body);
  const { rows } = await query(
    `SELECT a.id, a.email, a.password_hash, a.display_name AS name, a.account_status, o.organisation, o.phone
       FROM auth_accounts a JOIN organiser_profiles o ON o.auth_account_id = a.id
      WHERE lower(a.email) = lower($1) AND a.account_type = 'organiser'`, [b.email]);
  const a = rows[0];
  if (!a || a.account_status !== "active" || !(await bcrypt.compare(b.password, a.password_hash)))
    return res.status(401).json({ message: "Invalid email or password" });
  res.json({ user: userOut(a), token: tokenFor(a) });
});

const profile = async (accountId) =>
  (await query(`SELECT a.id, a.email, a.display_name AS name, o.organisation, o.phone FROM auth_accounts a JOIN organiser_profiles o ON o.auth_account_id = a.id WHERE a.id = $1`, [accountId])).rows[0];

const me = wrap(async (req, res) => res.json({ user: userOut(await profile(req.user.id)) }));

// ---- events (own only)
async function mine(req) {
  const eid = id(req.params.id);
  const ev = await c.load(eid);
  // Same message for "not found" and "not yours" so ids can't be probed.
  if (ev.submittedBy !== req.user.id) throw new HttpError(404, "Event not found");
  return ev;
}
const editable = (ev) => {
  if (ev.status !== "draft") throw new HttpError(409, ev.status === "pending_review" ? "This event is being reviewed. Withdraw it first if you want to change it." : "This event can't be edited here any more. Contact our team for changes.");
};

const list = wrap(async (req, res) => {
  const { rows } = await query(`SELECT ${c.SELECT} FROM events e WHERE e.submitted_by = $1 ORDER BY e.start_date DESC, e.title`, [req.user.id]);
  res.json({ data: rows.map((r) => {
    const s = c.serialize(r);
    return { ...s, slug: s.status === "published" ? s.slug : null };
  }) });
});

const get = wrap(async (req, res) => res.json({ data: await mine(req) }));

const create = wrap(async (req, res) => {
  const b = c.createBody.parse(req.body);
  c.checkDates(b.startDate, b.endDate);
  const p = await profile(req.user.id);
  const slug = await c.uniqueSlug(b.title, b.startDate);
  const { rows } = await query(
    `INSERT INTO events (slug, title, category, sport, venue, city, country, start_date, end_date, start_time, summary, description, cover_image_url,
        website_url, organiser_name, organiser_email, currency, services, featured, status, submitted_by, created_by)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,false,'draft',$19,$19) RETURNING id`,
    [slug, b.title, b.category, b.sport ?? null, b.venue ?? null, b.city, b.country ?? null, b.startDate, b.endDate, b.startTime ?? null, b.summary ?? null,
      b.description ?? null, b.coverImageUrl ?? null, b.websiteUrl ?? null, b.organiserName ?? p.organisation, b.organiserEmail ?? p.email, b.currency ?? "USD",
      [...new Set(b.services ?? [])], req.user.id],
  );
  res.status(201).json({ data: await c.load(rows[0].id) });
});

const update = wrap(async (req, res) => {
  const ev = await mine(req);
  editable(ev);
  const { featured, ...rest } = req.body ?? {};
  req.body = rest;
  return c.update(req, res, (e) => { throw e; });
});

const remove = wrap(async (req, res) => {
  const ev = await mine(req);
  editable(ev);
  if ((await query(`SELECT 1 FROM event_orders WHERE event_id = $1 LIMIT 1`, [ev.id])).rows.length)
    throw new HttpError(409, "This event has ticket orders, so it can't be deleted. Contact our team.");
  await query(`DELETE FROM events WHERE id = $1`, [ev.id]);
  res.json({ ok: true });
});

const submit = wrap(async (req, res) => {
  const ev = await mine(req);
  editable(ev);
  const missing = [];
  if (!ev.summary) missing.push("a short summary");
  if (!ev.description) missing.push("a description");
  if (ev.endDate < new Date().toISOString().slice(0, 10)) missing.push("dates in the future");
  if (missing.length) throw new HttpError(400, `Before submitting, add ${missing.join(" and ")}.`);
  await query(`UPDATE events SET status = 'pending_review', updated_at = now() WHERE id = $1`, [ev.id]);
  const out = await c.load(ev.id);
  notify.eventSubmitted(out, await profile(req.user.id).then((p) => ({ name: p.name, email: p.email, organisation: p.organisation })));
  res.json({ data: out });
});

const withdraw = wrap(async (req, res) => {
  const ev = await mine(req);
  if (ev.status !== "pending_review") throw new HttpError(409, "Only events waiting for review can be withdrawn");
  await query(`UPDATE events SET status = 'draft', updated_at = now() WHERE id = $1`, [ev.id]);
  res.json({ data: await c.load(ev.id) });
});

// ---- ticket types (draft only)
const addTicket = wrap(async (req, res) => {
  editable(await mine(req));
  return c.addTicket(req, res, (e) => { throw e; });
});
async function ownTicket(req) {
  const { rows } = await query(`SELECT event_id FROM event_ticket_types WHERE id = $1`, [id(req.params.ticketId, "Ticket type not found")]);
  if (!rows.length) throw new HttpError(404, "Ticket type not found");
  req.params.id = rows[0].event_id;
  editable(await mine(req));
}
const updateTicket = wrap(async (req, res) => {
  await ownTicket(req);
  return c.updateTicket(req, res, (e) => { throw e; });
});
const removeTicket = wrap(async (req, res) => {
  await ownTicket(req);
  return c.removeTicket(req, res, (e) => { throw e; });
});

module.exports = { register, login, me, list, get, create, update, remove, submit, withdraw, addTicket, updateTicket, removeTicket };
