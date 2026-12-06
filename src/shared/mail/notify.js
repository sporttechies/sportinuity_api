// High-level notifications. Each function looks up recipients, builds the
// email and queues it. Nothing here ever throws into the calling request.
const { query } = require("../../config/db");
const { sendMailSafe, sendMailTracked } = require("./mailer");
const templates = require("./templates");
const settings = require("../settings");

async function managerEmails() {
  const fromSettings = (await settings.get("notifications")).managerEmails;
  if (fromSettings.length) return fromSettings;
  const override = (process.env.MANAGER_NOTIFY_EMAIL || "")
    .split(",")
    .map((email) => email.trim())
    .filter(Boolean);
  if (override.length) return override;
  const { rows } = await query(
    `SELECT email FROM auth_accounts WHERE account_type = 'manager' AND account_status = 'active'`,
  );
  return rows.map((row) => row.email);
}

async function teamAdminEmails(teamProfileId) {
  const { rows } = await query(
    `SELECT a.email FROM auth_accounts a
       JOIN team_admin_profiles tap ON tap.auth_account_id = a.id
      WHERE tap.team_profile_id = $1 AND a.account_status = 'active'`,
    [teamProfileId],
  );
  return rows.map((row) => row.email);
}

async function run(label, job) {
  try {
    await job();
  } catch (error) {
    console.error(`[notify] ${label} failed:`, error.message);
  }
}

// ---- Account security (verification and password reset) --------------------------
const { issue } = require("../email-tokens");
const AUDIENCE = { customer: "customer", vendor: "vendor", team_admin: "team", manager: "manager", shop_manager: "shop_manager", owner: "owner" };

/** Emails a "confirm your email" link. Never throws. */
function sendVerification(account) {
  return run("sendVerification", async () => {
    const audience = AUDIENCE[account.account_type || account.role];
    if (!audience) return;
    const token = await issue(account.id, "verify_email");
    sendMailSafe({ to: account.email, ...templates.verifyEmail({ name: account.name, url: templates.securityLink(audience, "verify", token) }) });
  });
}
function sendPasswordReset(account) {
  return run("sendPasswordReset", async () => {
    const audience = AUDIENCE[account.account_type];
    if (!audience) return;
    const token = await issue(account.id, "reset_password");
    sendMailSafe({ to: account.email, ...templates.passwordReset({ name: account.name, url: templates.securityLink(audience, "reset", token) }) });
  });
}

function sendStaffInvite({ account, invitedBy }) {
  return run("sendStaffInvite", async () => {
    const token = await issue(account.id, "reset_password", { ttlMs: 7 * 24 * 60 * 60 * 1000 });
    const role = { manager: "manager", shop_manager: "shop manager", owner: "owner" }[account.account_type] || "staff";
    sendMailSafe({ to: account.email, ...templates.staffInvite({ name: account.name, role, invitedBy, url: templates.securityLink(account.account_type, "reset", token) }) });
  });
}

function sendTeamInvite({ account, teamName, invitedBy }) {
  return run("sendTeamInvite", async () => {
    const token = await issue(account.id, "reset_password", { ttlMs: 7 * 24 * 60 * 60 * 1000 });
    sendMailSafe({ to: account.email, ...templates.teamInvite({ name: account.name, teamName, invitedBy, url: templates.securityLink("team", "reset", token) }) });
  });
}

function teamRegistered({ team, admin }) {
  return run("teamRegistered", async () => {
    const welcome = templates.teamWelcome({
      adminName: admin.name,
      teamName: team.name,
    });
    sendMailSafe({ to: admin.email, ...welcome });
    const notice = templates.managerNewTeam({ team, admin });
    sendMailSafe({ to: await managerEmails(), ...notice });
  });
}

function requestCreated(request) {
  return run("requestCreated", async () => {
    const team = await teamAdminEmails(request.team_profile_id);
    const received = templates.requestReceived({ request });
    sendMailSafe({ to: [...team, request.contact_email], ...received });
    sendMailSafe({
      to: await managerEmails(),
      ...templates.managerNewRequest({ request }),
    });
  });
}

// `byTeam` = the team itself made the change (e.g. cancelled), so managers are
// told too, instead of the team being emailed about its own action twice.
function requestStatusChanged(request, status, reason, { byTeam = false } = {}) {
  return run("requestStatusChanged", async () => {
    const team = await teamAdminEmails(request.team_profile_id);
    sendMailSafe({
      to: [...team, request.contact_email],
      ...templates.statusUpdate({ request, status, reason }),
    });
    if (byTeam)
      sendMailSafe({
        to: await managerEmails(),
        ...templates.managerCancelled({ request, reason }),
      });
  });
}

// pdf: Buffer of the invoice. Goes to the team's admins and the request contact.
// Resolves with { status: "sent" | "skipped" | "failed", reason?, recipients } so
// the manager can see whether the team really got it.
async function invoiceIssued(invoice, pdf, { resent = false } = {}) {
  try {
    const team = await teamAdminEmails(invoice.team_profile_id);
    const recipients = [...new Set([...team, invoice.contact_email].filter(Boolean))];
    if (!recipients.length)
      return { status: "skipped", reason: "No email address on file for this team", recipients };
    const result = await sendMailTracked({
      to: recipients,
      ...templates.invoiceIssued({ invoice, resent }),
      attachments: [
        { filename: `invoice-${invoice.invoice_number}.pdf`, content: pdf.toString("base64") },
      ],
    });
    return { ...result, recipients };
  } catch (error) {
    console.error("[notify] invoiceIssued failed:", error.message);
    return { status: "failed", reason: String(error.message).slice(0, 300), recipients: [] };
  }
}

// byTeam: team wrote it, so managers are emailed; otherwise the team's admins and request contact are.
function messagePosted(request, { body, byTeam, senderName }) {
  return run("messagePosted", async () => {
    const mail = templates.newMessage({ request, body, byTeam, senderName });
    const to = byTeam
      ? await managerEmails()
      : [...(await teamAdminEmails(request.team_profile_id)), request.contact_email];
    sendMailSafe({ to, ...mail });
  });
}

function staffAssigned(request, { to, name, role, note, by }) {
  return run("staffAssigned", async () => {
    sendMailSafe({ to, ...templates.staffAssigned({ request, name, role, note, by }) });
  });
}

function rosterSubmitted({ team, players }) {
  return run("rosterSubmitted", async () => {
    sendMailSafe({ to: await managerEmails(), ...templates.managerRosterSubmitted({ team, players }) });
  });
}

function rosterReviewed({ team, approved, note }) {
  return run("rosterReviewed", async () => {
    const admins = await teamAdminEmails(team.id);
    sendMailSafe({ to: [...admins, team.coach_email], ...templates.rosterReviewed({ team, approved, note }) });
  });
}

// ---- Sports Travel ---------------------------------------------------------------
// `booking` is the serialized booking (see travel/bookings.controller).
function travelBookingCreated(booking) {
  return run("travelBookingCreated", async () => {
    if (booking.contactEmail) sendMailSafe({ to: booking.contactEmail, ...templates.travelBookingReceived({ booking }) });
    sendMailSafe({ to: await managerEmails(), ...templates.managerNewTravelBooking({ booking }) });
  });
}
function customTripCreated(request) {
  return run("customTripCreated", async () => {
    if (request.contactEmail) sendMailSafe({ to: request.contactEmail, ...templates.customTripReceived({ request }) });
    sendMailSafe({ to: await managerEmails(), ...templates.managerNewCustomTrip({ request }) });
  });
}
function customTripQuote(request) {
  return run("customTripQuote", async () => { if (request.contactEmail) sendMailSafe({ to: request.contactEmail, ...templates.customTripQuote({ request }) }); });
}
function customTripDeclined(request) {
  return run("customTripDeclined", async () => sendMailSafe({ to: await managerEmails(), ...templates.managerCustomTripDeclined({ request }) }));
}
function customTripClosed(request) {
  return run("customTripClosed", async () => { if (request.contactEmail) sendMailSafe({ to: request.contactEmail, ...templates.customTripClosed({ request }) }); });
}

function travelBookingStatus(booking, reason) {
  return run("travelBookingStatus", async () => {
    if (booking.contactEmail) sendMailSafe({ to: booking.contactEmail, ...templates.travelBookingStatus({ booking, reason }) });
  });
}
function travelBookingInvoice(booking, pdf) {
  return run("travelBookingInvoice", async () => {
    sendMailSafe({
      to: booking.contactEmail,
      ...templates.travelBookingInvoice({ booking }),
      attachments: [{ filename: `invoice-${booking.invoice.number}.pdf`, content: pdf.toString("base64") }],
    });
  });
}

// ---- Events marketplace orders -----------------------------------------------------
// `order` is the serialized order (see events/orders.controller).
function eventOrderConfirmed(order, pdf) {
  return run("eventOrderConfirmed", async () => {
    sendMailSafe({
      to: order.contactEmail,
      ...templates.eventOrderConfirmed({ order }),
      attachments: [{ filename: `tickets-${order.reference}.pdf`, content: pdf.toString("base64") }],
    });
  });
}
function eventOrderInvoice(order, pdf) {
  return run("eventOrderInvoice", async () => {
    sendMailSafe({
      to: order.contactEmail,
      ...templates.eventOrderInvoice({ order }),
      attachments: [{ filename: `invoice-${order.invoice.number}.pdf`, content: pdf.toString("base64") }],
    });
  });
}
function eventOrderCancelled(order, reason) {
  return run("eventOrderCancelled", async () => {
    if (order.contactEmail) sendMailSafe({ to: order.contactEmail, ...templates.eventOrderCancelled({ order, reason }) });
  });
}

function eventOrderCreated(order) {
  return run("eventOrderCreated", async () => {
    // Free orders get their tickets straight away, so only paid orders need the "received" note.
    if (order.contactEmail && order.status === "pending") sendMailSafe({ to: order.contactEmail, ...templates.eventOrderReceived({ order }) });
    sendMailSafe({ to: await managerEmails(), ...templates.managerNewEventOrder({ order }) });
  });
}

// ---- Event organisers --------------------------------------------------------------
function organiserRegistered(organiser) {
  return run("organiserRegistered", async () => {
    sendMailSafe({ to: organiser.email, ...templates.organiserWelcome(organiser) });
  });
}
function eventSubmitted(event, organiser) {
  return run("eventSubmitted", async () => {
    sendMailSafe({ to: await managerEmails(), ...templates.managerEventSubmitted({ event, organiser }) });
  });
}
function eventReviewed(event, outcome, note) {
  return run("eventReviewed", async () => {
    if (!event.submittedBy) return;
    const { rows } = await query(`SELECT email FROM auth_accounts WHERE id = $1 AND account_status = 'active'`, [event.submittedBy]);
    if (rows[0]) sendMailSafe({ to: rows[0].email, ...templates.organiserEventReviewed({ event, outcome, note }) });
  });
}

// ---- Shop orders -------------------------------------------------------------------
/** Shop staff and managers. MANAGER_NOTIFY_EMAIL, when set, overrides the list like it does for managers. */
async function shopTeamEmails() {
  const override = (process.env.MANAGER_NOTIFY_EMAIL || "").split(",").map((e) => e.trim()).filter(Boolean);
  if (override.length) return override;
  const { rows } = await query(`SELECT email FROM auth_accounts WHERE account_type IN ('manager', 'shop_manager') AND account_status = 'active'`);
  return rows.map((r) => r.email);
}
function shopOrderCreated(order) {
  return run("shopOrderCreated", async () => {
    if (order.contactEmail) sendMailSafe({ to: order.contactEmail, ...templates.shopOrderReceived({ order }) });
    const to = await shopTeamEmails();
    if (to.length) sendMailSafe({ to, ...templates.managerNewShopOrder({ order }) });
  });
}
function shopOrderInvoice(order, pdf) {
  return run("shopOrderInvoice", async () => {
    sendMailSafe({ to: order.contactEmail, ...templates.shopOrderInvoice({ order }), attachments: [{ filename: `invoice-${order.invoice.number}.pdf`, content: pdf.toString("base64") }] });
  });
}
function shopOrderStatus(order, reason) {
  return run("shopOrderStatus", async () => {
    if (!order.contactEmail) return;
    const { rows } = await query(`SELECT pickup_address, pickup_instructions FROM shop_settings WHERE id`);
    const mail = templates.shopOrderStatus({ order, reason, settings: { pickupAddress: rows[0]?.pickup_address, pickupInstructions: rows[0]?.pickup_instructions } });
    if (mail) sendMailSafe({ to: order.contactEmail, ...mail });
  });
}

// ---- Shop vendors ------------------------------------------------------------------
function vendorApplied(vendor) {
  return run("vendorApplied", async () => {
    sendMailSafe({ to: vendor.contactEmail, ...templates.vendorApplicationReceived({ vendor }) });
    const to = await shopTeamEmails();
    if (to.length) sendMailSafe({ to, ...templates.managerNewVendor({ vendor }) });
  });
}
function vendorStatusChanged(vendor, outcome, note) {
  return run("vendorStatusChanged", async () => {
    const mail = templates.vendorStatus({ vendor, outcome, note });
    if (mail) sendMailSafe({ to: vendor.contactEmail, ...mail });
  });
}
function vendorProductSubmitted(product, vendor) {
  return run("vendorProductSubmitted", async () => {
    const to = await shopTeamEmails();
    if (to.length) sendMailSafe({ to, ...templates.managerProductSubmitted({ product, vendor }) });
  });
}
function vendorProductReviewed(product, outcome, note) {
  return run("vendorProductReviewed", async () => {
    const { rows } = await query(`SELECT v.contact_email FROM shop_vendors v JOIN auth_accounts a ON a.id = v.auth_account_id WHERE v.id = $1 AND a.account_status = 'active'`, [product.vendorId]);
    if (rows[0]) sendMailSafe({ to: rows[0].contact_email, ...templates.vendorProductReviewed({ product, outcome, note }) });
  });
}

function shopShipmentShipped(order, shipment) {
  return run("shopShipmentShipped", async () => {
    if (order.contactEmail) sendMailSafe({ to: order.contactEmail, ...templates.shopShipmentShipped({ order, shipment }) });
  });
}
/** Tells each vendor in a newly paid order that they can send their shipment. */
function vendorShipmentsPaid(order) {
  return run("vendorShipmentsPaid", async () => {
    for (const sh of order.shipments.filter((x) => x.vendorId && x.status === "paid")) {
      const { rows } = await query(`SELECT v.contact_name AS "contactName", v.contact_email AS email FROM shop_vendors v JOIN auth_accounts a ON a.id = v.auth_account_id WHERE v.id = $1 AND a.account_status = 'active'`, [sh.vendorId]);
      if (rows[0]) sendMailSafe({ to: rows[0].email, ...templates.vendorShipmentToSend({ vendor: rows[0], order, shipment: sh }) });
    }
  });
}
function vendorPayout(payout) {
  return run("vendorPayout", async () => {
    const { rows } = await query(`SELECT contact_name AS "contactName", contact_email AS email FROM shop_vendors WHERE id = $1`, [payout.vendorId]);
    if (rows[0]) sendMailSafe({ to: rows[0].email, ...templates.vendorPayoutRecorded({ vendor: rows[0], payout }) });
  });
}

module.exports = {
  customTripCreated,
  customTripQuote,
  customTripDeclined,
  customTripClosed,
  sendVerification,
  sendPasswordReset,
  shopShipmentShipped,
  vendorShipmentsPaid,
  vendorPayout,
  vendorApplied,
  vendorStatusChanged,
  vendorProductSubmitted,
  vendorProductReviewed,
  shopOrderCreated,
  shopOrderInvoice,
  shopOrderStatus,
  shopTeamEmails,
  organiserRegistered,
  eventSubmitted,
  eventReviewed,
  eventOrderCreated,
  eventOrderConfirmed,
  eventOrderInvoice,
  eventOrderCancelled,
  travelBookingCreated,
  travelBookingStatus,
  travelBookingInvoice,
  rosterSubmitted,
  rosterReviewed,
  staffAssigned,
  messagePosted,
  invoiceIssued,
  managerEmails,
  teamAdminEmails,
  teamRegistered,
  sendTeamInvite,
  sendStaffInvite,
  requestCreated,
  requestStatusChanged,
};
