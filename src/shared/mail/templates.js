// HTML email templates. Every piece of user-supplied text goes through esc().
// Colours match the apps: blue #007cc2, green #17633e, lime #d0ee27, navy #102331.

const esc = (value) =>
  String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");

const publicUrl = () =>
  (process.env.PUBLIC_APP_URL || "http://localhost:3000").replace(/\/$/, "");
const managerUrl = () =>
  (process.env.MANAGER_APP_URL || "http://localhost:3001").replace(/\/$/, "");

const STATUS_LABELS = {
  new: "New",
  in_review: "In review",
  quoted: "Quoted",
  confirmed: "Approved",
  completed: "Completed",
  cancelled: "Cancelled",
  rejected: "Not approved",
};

function layout({ preheader, heading, bodyHtml, cta }) {
  const base = publicUrl();
  const logo = base.startsWith("https://")
    ? `<img src="${base}/logo.png" alt="Sportinuity" height="40" style="display:block;height:40px;width:auto;border:0">`
    : `<span style="font-size:22px;font-weight:900;color:#007cc2">Sportinuity</span>`;
  const button = cta
    ? `<p style="margin:28px 0 0"><a href="${esc(cta.href)}" style="display:inline-block;background:#d0ee27;color:#25370d;font-weight:800;text-decoration:none;padding:14px 26px;border-radius:10px;font-size:15px">${esc(cta.label)}</a></p>`
    : "";
  return `<!doctype html><html><body style="margin:0;background:#f4f7f8;font-family:Segoe UI,Arial,sans-serif;color:#102331">
<span style="display:none;max-height:0;overflow:hidden">${esc(preheader || "")}</span>
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#f4f7f8;padding:24px 12px"><tr><td align="center">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:560px;background:#ffffff;border-radius:16px;overflow:hidden">
<tr><td style="padding:24px 32px;border-bottom:4px solid #007cc2">${logo}</td></tr>
<tr><td style="padding:32px">
<h1 style="margin:0 0 16px;font-size:24px;line-height:1.25;color:#102331">${esc(heading)}</h1>
<div style="font-size:15px;line-height:1.65;color:#334155">${bodyHtml}</div>${button}
</td></tr>
<tr><td style="padding:20px 32px;background:#f8fafc;font-size:12px;color:#94a3b8">Sportinuity &middot; Sport travel, made simple</td></tr>
</table></td></tr></table></body></html>`;
}

function detailsTable(rows) {
  const lines = rows
    .filter(([, value]) => value !== undefined && value !== null && value !== "")
    .map(
      ([label, value]) =>
        `<tr><td style="padding:8px 0;color:#64748b;width:38%;vertical-align:top">${esc(label)}</td><td style="padding:8px 0;font-weight:600;color:#102331">${esc(value)}</td></tr>`,
    )
    .join("");
  return `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="margin:16px 0;border-top:1px solid #e2e8f0;border-bottom:1px solid #e2e8f0">${lines}</table>`;
}

const tripRows = (request) => [
  ["Reference", request.reference],
  ["Team", request.team_name],
  ["Event", request.event_name],
  [
    "Route",
    request.origin ? `${request.origin} → ${request.destination}` : request.destination,
  ],
  [
    "Dates",
    request.departure_date
      ? `${request.departure_date}${request.return_date ? ` – ${request.return_date}` : ""}`
      : "",
  ],
  ["Travellers", request.traveller_count],
];

function teamWelcome({ adminName, teamName }) {
  return {
    subject: `Welcome to Sportinuity, ${teamName}`,
    html: layout({
      preheader: "Your team account is ready.",
      heading: `Welcome, ${adminName}`,
      bodyHtml: `<p>Your team account for <strong>${esc(teamName)}</strong> is ready. You can now plan travel, submit logistics requests for your team and follow their progress in one place.</p><p>Your travellers' details are saved as you go, so you can pick a request up where you left off.</p>`,
      cta: { label: "Go to your team desk", href: `${publicUrl()}/manage-request` },
    }),
    text: `Welcome, ${adminName}. Your team account for ${teamName} is ready: ${publicUrl()}/manage-request`,
  };
}

function managerNewTeam({ team, admin }) {
  return {
    subject: `New team registered: ${team.name}`,
    html: layout({
      preheader: `${team.name} just created an account.`,
      heading: "A new team has registered",
      bodyHtml: detailsTable([
        ["Team", team.name],
        ["Sport", team.sport],
        ["Country", team.country],
        ["City", team.city],
        ["Admin", admin.name],
        ["Email", admin.email],
      ]),
      cta: { label: "View teams", href: `${managerUrl()}/teams` },
    }),
    text: `New team registered: ${team.name} (${admin.name}, ${admin.email}). ${managerUrl()}/teams`,
  };
}

function requestReceived({ request }) {
  return {
    subject: `We received your request ${request.reference}`,
    html: layout({
      preheader: `Request ${request.reference} is with our team.`,
      heading: "Request received",
      bodyHtml: `<p>Thanks - your logistics request has been submitted and our team will review it shortly. We'll email you as soon as its status changes.</p>${detailsTable(tripRows(request))}`,
      cta: {
        label: "Track this request",
        href: `${publicUrl()}/manage-request/${encodeURIComponent(request.reference)}`,
      },
    }),
    text: `Request ${request.reference} received. Track it: ${publicUrl()}/manage-request/${request.reference}`,
  };
}

function managerNewRequest({ request }) {
  return {
    subject: `New request ${request.reference} - ${request.team_name}`,
    html: layout({
      preheader: `${request.team_name} submitted a request.`,
      heading: "New logistics request",
      bodyHtml: detailsTable([
        ...tripRows(request),
        ["Contact", request.contact_name],
        ["Contact email", request.contact_email],
        ["Contact phone", request.contact_phone],
      ]),
      cta: {
        label: "Review request",
        href: `${managerUrl()}/requests/${encodeURIComponent(request.reference)}`,
      },
    }),
    text: `New request ${request.reference} from ${request.team_name}. ${managerUrl()}/requests/${request.reference}`,
  };
}

function statusUpdate({ request, status, reason }) {
  const label = STATUS_LABELS[status] || status;
  const intro =
    {
      confirmed: "Good news - your request has been approved.",
      rejected: "Unfortunately we could not approve your request.",
      quoted: "We've prepared a quote for your request.",
      in_review: "Our team has started reviewing your request.",
      completed: "Your request has been marked as completed.",
      cancelled: "Your request has been cancelled.",
    }[status] || "The status of your request has changed.";
  const reasonHtml = reason
    ? `<p style="margin:12px 0;padding:12px 14px;background:#f8fafc;border-left:4px solid #007cc2;border-radius:6px"><strong>Note from our team:</strong><br>${esc(reason)}</p>`
    : "";
  return {
    subject: `Request ${request.reference}: ${label}`,
    html: layout({
      preheader: `${request.reference} is now ${label}.`,
      heading: `Request ${label.toLowerCase()}`,
      bodyHtml: `<p>${esc(intro)}</p>${reasonHtml}${detailsTable([...tripRows(request), ["Status", label]])}`,
      cta: {
        label: "View request",
        href: `${publicUrl()}/manage-request/${encodeURIComponent(request.reference)}`,
      },
    }),
    text: `Request ${request.reference} is now ${label}.${reason ? ` Note: ${reason}` : ""} ${publicUrl()}/manage-request/${request.reference}`,
  };
}

function managerCancelled({ request, reason }) {
  return {
    subject: `Request ${request.reference} cancelled by ${request.team_name}`,
    html: layout({
      preheader: `${request.team_name} cancelled ${request.reference}.`,
      heading: "A team cancelled a request",
      bodyHtml: `${reason ? `<p><strong>Reason:</strong> ${esc(reason)}</p>` : ""}${detailsTable(tripRows(request))}`,
      cta: {
        label: "View request",
        href: `${managerUrl()}/requests/${encodeURIComponent(request.reference)}`,
      },
    }),
    text: `${request.team_name} cancelled ${request.reference}. ${managerUrl()}/requests/${request.reference}`,
  };
}

function invoiceIssued({ invoice, resent = false }) {
  const link = `${publicUrl()}/manage-request/${encodeURIComponent(invoice.reference)}`;
  const total = `${String(invoice.currency).trim()} ${Number(invoice.total).toFixed(2)}`;
  return {
    subject: `${resent ? "Reminder: invoice" : "Invoice"} ${invoice.invoice_number} for ${invoice.reference}`,
    html: layout({
      preheader: `Invoice ${invoice.invoice_number} - ${total}`,
      heading: resent ? "Your invoice (copy)" : "Your invoice is ready",
      bodyHtml: `<p>Please find your invoice attached as a PDF. You can also download it any time from your request page.</p>${detailsTable([
        ["Invoice", invoice.invoice_number],
        ["Request", invoice.reference],
        ["Team", invoice.team_name],
        ["Total", total],
        ["Due date", invoice.due_date],
      ])}`,
      cta: { label: "View request", href: link },
    }),
    text: `Invoice ${invoice.invoice_number} (${total}) for request ${invoice.reference} is attached. ${link}`,
  };
}

function newMessage({ request, body, byTeam, senderName }) {
  const label = request.team_name || request.request_team_name || "the team";
  const href = byTeam
    ? `${managerUrl()}/requests/${encodeURIComponent(request.reference)}`
    : `${publicUrl()}/manage-request/${encodeURIComponent(request.reference)}`;
  const from = byTeam ? `${senderName || "A team member"} (${label})` : "the Sportinuity team";
  const quoted = `<blockquote style="margin:16px 0;padding:12px 16px;border-left:4px solid #007cc2;background:#f4f7f8;white-space:pre-wrap">${esc(body.length > 600 ? body.slice(0, 600) + "…" : body)}</blockquote>`;
  return {
    subject: byTeam ? `New message on ${request.reference} - ${label}` : `New message about your request ${request.reference}`,
    html: layout({
      preheader: body.slice(0, 90),
      heading: "You have a new message",
      bodyHtml: `<p style="margin:0">Message from ${esc(from)} about <strong>${esc(request.reference)}</strong>${request.event_name ? ` (${esc(request.event_name)})` : ""}:</p>${quoted}`,
      cta: { label: "Open and reply", href },
    }),
    text: `New message about ${request.reference} from ${from}: ${body.slice(0, 600)}\n${href}`,
  };
}

function staffAssigned({ request, name, role, note, by }) {
  const href = `${managerUrl()}/requests/${encodeURIComponent(request.reference)}`;
  const label = String(role).replace("_", " ");
  return {
    subject: `You're assigned to ${request.reference} (${label})`,
    html: layout({
      preheader: `${by || "A colleague"} assigned you to ${request.reference}.`,
      heading: "You've been assigned a request",
      bodyHtml: `<p style="margin:0">Hi ${esc(name)}, ${esc(by || "a colleague")} assigned you to this request as <strong>${esc(label)}</strong>.</p>${detailsTable([
        ["Reference", request.reference],
        ["Team", request.team_name],
        ["Event", request.event_name],
        ["Note", note],
      ])}`,
      cta: { label: "Open request", href },
    }),
    text: `You're assigned to ${request.reference} as ${label}. ${href}`,
  };
}

function managerRosterSubmitted({ team, players }) {
  const href = `${managerUrl()}/teams/${encodeURIComponent(team.id)}`;
  return {
    subject: `Squad submitted for review - ${team.name}`,
    html: layout({
      preheader: `${team.name} submitted ${players} player${players === 1 ? "" : "s"}.`,
      heading: "A squad is ready for review",
      bodyHtml: detailsTable([
        ["Team", team.name],
        ["Sport", team.sport],
        ["Age category", team.age_category],
        ["Coach", team.coach_name],
        ["Players", String(players)],
      ]),
      cta: { label: "Review squad", href },
    }),
    text: `${team.name} submitted a squad of ${players} for review. ${href}`,
  };
}

function rosterReviewed({ team, approved, note }) {
  const href = `${publicUrl()}/team-roster`;
  return {
    subject: approved ? `Your squad is approved - ${team.name}` : `Changes needed on your squad - ${team.name}`,
    html: layout({
      preheader: approved ? "Your squad has been approved." : "We've asked for a few changes to your squad.",
      heading: approved ? "Your squad is approved" : "Changes needed on your squad",
      bodyHtml: approved
        ? `<p style="margin:0">Great news: the squad for <strong>${esc(team.name)}</strong> has been approved.${note ? ` Note from our team:` : ""}</p>${note ? `<blockquote style="margin:16px 0;padding:12px 16px;border-left:4px solid #17633e;background:#f4f7f8;white-space:pre-wrap">${esc(note)}</blockquote>` : ""}`
        : `<p style="margin:0">We reviewed the squad for <strong>${esc(team.name)}</strong> and need a few changes before approving it:</p><blockquote style="margin:16px 0;padding:12px 16px;border-left:4px solid #007cc2;background:#f4f7f8;white-space:pre-wrap">${esc(note)}</blockquote><p style="margin:0">Update your players, then submit the squad again.</p>`,
      cta: { label: approved ? "View your squad" : "Update your squad", href },
    }),
    text: approved
      ? `The squad for ${team.name} is approved. ${href}`
      : `Changes needed on the squad for ${team.name}: ${note}. ${href}`,
  };
}

// ---- Sports Travel bookings -----------------------------------------------------
const bookingLink = (b) => `${publicUrl()}/travel/booking/${encodeURIComponent(b.reference)}`;
const bookingTotal = (b) => `${String(b.currency).trim()} ${(Number(b.totalCents) / 100).toFixed(2)}`;
const bookingRows = (b) => [
  ["Booking", b.reference],
  ["Trip", b.package.title],
  ["Destination", b.package.destination],
  ["Dates", `${b.package.startDate} to ${b.package.endDate}`],
  ["Travellers", String(b.seats)],
  ["Total", bookingTotal(b)],
];

function travelBookingReceived({ booking: b }) {
  return {
    subject: `We received your booking ${b.reference}`,
    html: layout({
      preheader: `Booking ${b.reference} for ${b.package.title}`,
      heading: "Booking received",
      bodyHtml: `<p>Hi ${esc(b.contactName)}, thanks for booking with Sportinuity. Our team will confirm your booking and send an invoice shortly. You can pay by bank transfer once the invoice arrives.</p>${detailsTable(bookingRows(b))}<p style="font-size:13px;color:#64748b">To view your booking you'll need this reference and the email or phone number you booked with.</p>`,
      cta: { label: "View your booking", href: bookingLink(b) },
    }),
    text: `Booking ${b.reference} received for ${b.package.title}. View it: ${bookingLink(b)}`,
  };
}

function managerNewTravelBooking({ booking: b }) {
  return {
    subject: `New travel booking ${b.reference} - ${b.package.title}`,
    html: layout({
      preheader: `${b.organisation || b.contactName} booked ${b.seats} seat${b.seats === 1 ? "" : "s"}.`,
      heading: "New travel booking",
      bodyHtml: detailsTable([
        ...bookingRows(b),
        ["Customer", b.organisation ? `${b.organisation} (${b.contactName})` : b.contactName],
        ["Type", b.customerType],
        ["Email", b.contactEmail],
        ["Phone", b.contactPhone],
      ]),
      cta: { label: "Open booking", href: `${managerUrl()}/travel/bookings/${b.id}` },
    }),
    text: `New travel booking ${b.reference}. ${managerUrl()}/travel/bookings/${b.id}`,
  };
}

function travelBookingStatus({ booking: b, reason }) {
  const cancelled = b.status === "cancelled";
  return {
    subject: `Booking ${b.reference} ${cancelled ? "cancelled" : "confirmed"}`,
    html: layout({
      preheader: `Booking ${b.reference} is ${cancelled ? "cancelled" : "confirmed"}.`,
      heading: cancelled ? "Your booking was cancelled" : "Your booking is confirmed",
      bodyHtml: `<p>Hi ${esc(b.contactName)}, ${cancelled ? "your booking has been cancelled." : "your booking is confirmed. We'll be in touch with the next steps."}</p>${cancelled && reason ? `<p><strong>Note:</strong> ${esc(reason)}</p>` : ""}${detailsTable(bookingRows(b))}`,
      cta: { label: "View your booking", href: bookingLink(b) },
    }),
    text: `Booking ${b.reference} ${cancelled ? "cancelled" : "confirmed"}. ${bookingLink(b)}`,
  };
}

function travelBookingInvoice({ booking: b }) {
  return {
    subject: `Invoice ${b.invoice.number} for booking ${b.reference}`,
    html: layout({
      preheader: `Invoice ${b.invoice.number} - ${bookingTotal(b)}`,
      heading: "Your invoice is ready",
      bodyHtml: `<p>Hi ${esc(b.contactName)}, your invoice is attached as a PDF. Please pay by bank transfer using the details on it, and quote the invoice number as the payment reference.</p>${detailsTable([
        ["Invoice", b.invoice.number],
        ["Booking", b.reference],
        ["Trip", b.package.title],
        ["Total", bookingTotal(b)],
        ["Due date", b.invoice.dueDate],
      ])}`,
      cta: { label: "View your booking", href: bookingLink(b) },
    }),
    text: `Invoice ${b.invoice.number} (${bookingTotal(b)}) for booking ${b.reference} is attached. ${bookingLink(b)}`,
  };
}

// ---- Events marketplace orders ----------------------------------------------------
const orderLink = (o) => `${publicUrl()}/events/order/${encodeURIComponent(o.reference)}`;
const orderTotal = (o) => (o.totalCents === 0 ? "Free" : `${String(o.currency).trim()} ${(Number(o.totalCents) / 100).toFixed(2)}`);
const orderRows = (o) => [
  ["Order", o.reference],
  ["Event", o.event.title],
  ["Date", o.event.startDate],
  ["Venue", `${o.event.venue ? `${o.event.venue}, ` : ""}${o.event.city}`],
  ["Tickets", String(o.ticketCount)],
  ["Total", orderTotal(o)],
];

function eventOrderConfirmed({ order: o }) {
  return {
    subject: `Your tickets for ${o.event.title} (${o.reference})`,
    html: layout({
      preheader: `Order ${o.reference} is confirmed. Your tickets are attached.`,
      heading: "Your tickets are ready",
      bodyHtml: `<p>Hi ${esc(o.contactName)}, your order is confirmed. Your e-tickets are attached as a PDF. Show the QR code on each ticket at the entrance.</p>${detailsTable(orderRows(o))}`,
      cta: { label: "View your order", href: orderLink(o) },
    }),
    text: `Order ${o.reference} for ${o.event.title} is confirmed. Your tickets are attached. ${orderLink(o)}`,
  };
}

function eventOrderInvoice({ order: o }) {
  return {
    subject: `Invoice ${o.invoice.number} for your ${o.event.title} tickets`,
    html: layout({
      preheader: `Invoice ${o.invoice.number} - ${orderTotal(o)}`,
      heading: "Your invoice is ready",
      bodyHtml: `<p>Hi ${esc(o.contactName)}, your invoice is attached as a PDF. Please pay by bank transfer using the details on it and quote the invoice number. We'll email your tickets as soon as the payment is confirmed.</p>${detailsTable([
        ["Invoice", o.invoice.number], ...orderRows(o), ["Due date", o.invoice.dueDate],
      ])}`,
      cta: { label: "View your order", href: orderLink(o) },
    }),
    text: `Invoice ${o.invoice.number} (${orderTotal(o)}) for order ${o.reference} is attached. ${orderLink(o)}`,
  };
}

function eventOrderCancelled({ order: o, reason }) {
  return {
    subject: `Order ${o.reference} cancelled`,
    html: layout({
      preheader: `Order ${o.reference} was cancelled.`,
      heading: "Your order was cancelled",
      bodyHtml: `<p>Hi ${esc(o.contactName)}, your ticket order has been cancelled and the tickets are no longer valid.</p>${reason ? `<p><strong>Note:</strong> ${esc(reason)}</p>` : ""}${detailsTable(orderRows(o))}`,
      cta: { label: "View your order", href: orderLink(o) },
    }),
    text: `Order ${o.reference} was cancelled. ${orderLink(o)}`,
  };
}

function eventOrderReceived({ order: o }) {
  return {
    subject: `We received your order ${o.reference}`,
    html: layout({
      preheader: `Order ${o.reference} for ${o.event.title}`,
      heading: "Order received",
      bodyHtml: `<p>Hi ${esc(o.contactName)}, thanks for your order. Your tickets are held for you. We'll email an invoice to pay by bank transfer, and send your tickets as soon as the payment is confirmed.</p>${detailsTable(orderRows(o))}<p style="font-size:13px;color:#64748b">To check on your order you'll need this reference and the email or phone number you ordered with.</p>`,
      cta: { label: "View your order", href: orderLink(o) },
    }),
    text: `Order ${o.reference} received for ${o.event.title}. ${orderLink(o)}`,
  };
}

function managerNewEventOrder({ order: o }) {
  return {
    subject: `New ticket order ${o.reference} - ${o.event.title}`,
    html: layout({
      preheader: `${o.organisation || o.contactName} ordered ${o.ticketCount} ticket${o.ticketCount === 1 ? "" : "s"}.`,
      heading: "New ticket order",
      bodyHtml: detailsTable([
        ...orderRows(o),
        ["Buyer", o.organisation ? `${o.organisation} (${o.contactName})` : o.contactName],
        ["Email", o.contactEmail],
        ["Phone", o.contactPhone],
      ]),
      cta: { label: "Open order", href: `${managerUrl()}/events/orders/${o.id}` },
    }),
    text: `New ticket order ${o.reference}. ${managerUrl()}/events/orders/${o.id}`,
  };
}

// ---- Shop orders --------------------------------------------------------------------
const shopUrl = () => (process.env.SHOP_APP_URL || "http://localhost:3003").replace(/\/$/, "");
const shopManagerUrl = () => (process.env.SHOP_MANAGER_URL || "http://localhost:3002").replace(/\/$/, "");
const shopLink = (o) => `${shopUrl()}/order/${encodeURIComponent(o.reference)}`;
const shopMoney = (o, cents) => (cents === 0 ? "Free" : `${String(o.currency).trim()} ${(Number(cents) / 100).toFixed(2)}`);
const shopRows = (o) => [
  ["Order", o.reference],
  ["Items", o.items.map((i) => `${i.quantity} x ${i.productName} (${i.variantName})`).join("; ")],
  ["Delivery", o.deliveryMethod === "pickup" ? "Pickup" : `Delivery to ${[o.shipping?.address, o.shipping?.city].filter(Boolean).join(", ")}`],
  ["Total", shopMoney(o, o.totalCents)],
];

function shopOrderReceived({ order: o }) {
  const free = o.status === "paid";
  return {
    subject: `We received your order ${o.reference}`,
    html: layout({
      preheader: `Order ${o.reference} - ${shopMoney(o, o.totalCents)}`,
      heading: "Order received",
      bodyHtml: `<p>Hi ${esc(o.contactName)}, thanks for your order. ${free ? "We're getting it ready." : "Your items are reserved for you. We'll email an invoice to pay by bank transfer, and start preparing your order as soon as the payment is confirmed."}</p>${detailsTable(shopRows(o))}<p style="font-size:13px;color:#64748b">To check on your order you'll need this reference and the email or phone number you ordered with.</p>`,
      cta: { label: "View your order", href: shopLink(o) },
    }),
    text: `Order ${o.reference} received. ${shopLink(o)}`,
  };
}

function managerNewShopOrder({ order: o }) {
  return {
    subject: `New shop order ${o.reference} - ${shopMoney(o, o.totalCents)}`,
    html: layout({
      preheader: `${o.contactName} ordered ${o.itemCount} item${o.itemCount === 1 ? "" : "s"}.`,
      heading: "New shop order",
      bodyHtml: detailsTable([...shopRows(o), ["Customer", o.contactName], ["Email", o.contactEmail], ["Phone", o.contactPhone]]),
      cta: { label: "Open order", href: `${shopManagerUrl()}/orders/${o.id}` },
    }),
    text: `New shop order ${o.reference}. ${shopManagerUrl()}/orders/${o.id}`,
  };
}

function shopOrderInvoice({ order: o }) {
  return {
    subject: `Invoice ${o.invoice.number} for order ${o.reference}`,
    html: layout({
      preheader: `Invoice ${o.invoice.number} - ${shopMoney(o, o.totalCents)}`,
      heading: "Your invoice is ready",
      bodyHtml: `<p>Hi ${esc(o.contactName)}, your invoice is attached as a PDF. Please pay by bank transfer using the details on it and quote the invoice number. We'll start preparing your order as soon as the payment is confirmed.</p>${detailsTable([["Invoice", o.invoice.number], ...shopRows(o), ["Due date", o.invoice.dueDate]])}`,
      cta: { label: "View your order", href: shopLink(o) },
    }),
    text: `Invoice ${o.invoice.number} (${shopMoney(o, o.totalCents)}) for order ${o.reference} is attached. ${shopLink(o)}`,
  };
}

function shopOrderStatus({ order: o, reason, settings }) {
  const pickup = o.deliveryMethod === "pickup";
  const copy = {
    paid: ["Payment received", "We've received your payment and are preparing your order."],
    shipped: pickup
      ? ["Ready for pickup", `Your order is ready to collect.${settings?.pickupAddress ? ` Pickup address: ${settings.pickupAddress}.` : ""}${settings?.pickupInstructions ? ` ${settings.pickupInstructions}` : ""}`]
      : ["On its way", `Your order has been sent out.${o.trackingInfo ? ` Tracking details: ${o.trackingInfo}.` : ""}`],
    completed: ["Order complete", "Your order is complete. Thank you for shopping with Sportinuity."],
    cancelled: ["Order cancelled", "Your order has been cancelled."],
  }[o.status];
  if (!copy) return null;
  return {
    subject: `${copy[0]}: order ${o.reference}`,
    html: layout({
      preheader: `${copy[0]} - order ${o.reference}`,
      heading: copy[0],
      bodyHtml: `<p>Hi ${esc(o.contactName)}, ${esc(copy[1])}</p>${o.status === "cancelled" && reason ? `<p><strong>Note:</strong> ${esc(reason)}</p>` : ""}${detailsTable(shopRows(o))}`,
      cta: { label: "View your order", href: shopLink(o) },
    }),
    text: `${copy[0]}: order ${o.reference}. ${shopLink(o)}`,
  };
}

const eventRows = (e) => [
  ["Event", e.title],
  ["Dates", e.startDate === e.endDate ? e.startDate : `${e.startDate} to ${e.endDate}`],
  ["Place", [e.venue, e.city].filter(Boolean).join(", ")],
];

function organiserWelcome({ name, organisation }) {
  return {
    subject: "Welcome to Sportinuity",
    html: layout({
      preheader: "Your organiser account is ready.",
      heading: "Welcome, " + name,
      bodyHtml: `<p>Your organiser account for <strong>${esc(organisation)}</strong> is ready. You can now add your events and submit them for review. Once our team approves an event it goes live on the Sportinuity events page.</p>`,
      cta: { label: "Add your first event", href: `${publicUrl()}/organiser` },
    }),
    text: `Welcome to Sportinuity. Add your events at ${publicUrl()}/organiser`,
  };
}

function managerEventSubmitted({ event: e, organiser }) {
  return {
    subject: `Event submitted for review: ${e.title}`,
    html: layout({
      preheader: `${organiser.organisation} submitted ${e.title}.`,
      heading: "An event needs review",
      bodyHtml: detailsTable([...eventRows(e), ["Organiser", organiser.organisation], ["Contact", `${organiser.name} (${organiser.email})`]]),
      cta: { label: "Review event", href: `${managerUrl()}/events/${e.id}` },
    }),
    text: `${organiser.organisation} submitted ${e.title} for review. ${managerUrl()}/events/${e.id}`,
  };
}

function organiserEventReviewed({ event: e, outcome, note }) {
  const live = outcome === "published";
  return {
    subject: live ? `Your event is live: ${e.title}` : `Changes needed: ${e.title}`,
    html: layout({
      preheader: live ? `${e.title} is now on Sportinuity.` : `Please update ${e.title} and submit it again.`,
      heading: live ? "Your event is live" : "Changes needed before we can publish",
      bodyHtml: `<p>${live ? "We approved your event and it is now listed on the Sportinuity events page." : "We reviewed your event and need a few changes before it can go live. Update it and submit it again."}</p>${note ? `<p><strong>Note from our team:</strong> ${esc(note)}</p>` : ""}${detailsTable(eventRows(e))}`,
      cta: { label: live ? "View your events" : "Update your event", href: `${publicUrl()}/organiser` },
    }),
    text: `${live ? "Your event is live" : "Changes needed"}: ${e.title}. ${publicUrl()}/organiser`,
  };
}

// ---- Vendors
const vendorUrl = () => (process.env.VENDOR_APP_URL || "http://localhost:3004").replace(/\/$/, "");

function vendorApplicationReceived({ vendor: v }) {
  return {
    subject: "We received your seller application",
    html: layout({
      preheader: `Thanks for applying to sell on Sportinuity.`,
      heading: "Application received",
      bodyHtml: `<p>Thanks for applying to sell on the Sportinuity shop with <strong>${esc(v.name)}</strong>. Our team will review your application and email you once there is a decision. You can sign in to your seller portal at any time to check the status.</p>`,
      cta: { label: "Open seller portal", href: vendorUrl() },
    }),
    text: `We received your seller application for ${v.name}. ${vendorUrl()}`,
  };
}

function managerNewVendor({ vendor: v }) {
  return {
    subject: `New seller application: ${v.name}`,
    html: layout({
      preheader: `${v.name} applied to sell on the shop.`,
      heading: "A seller applied",
      bodyHtml: detailsTable([["Business", v.name], ["Contact", `${v.contactName} (${v.contactEmail})`], ["Phone", v.contactPhone || "-"], ["Location", [v.city, v.country].filter(Boolean).join(", ") || "-"], ["Website", v.websiteUrl || "-"]]),
      cta: { label: "Review application", href: `${shopManagerUrl()}/vendors/${v.id}` },
    }),
    text: `${v.name} applied to sell on the shop. ${shopManagerUrl()}/vendors/${v.id}`,
  };
}

function vendorStatus({ vendor: v, outcome, note }) {
  const copy = {
    approved: ["You're approved to sell", "Your seller application was approved. You can now add products; each new product is checked by our team before it goes live."],
    rejected: ["About your seller application", "We aren't able to approve your seller application right now."],
    suspended: ["Your seller account is paused", "Your seller account has been paused and your products are hidden from the shop until further notice."],
    reinstated: ["Your seller account is active again", "Your seller account is active again and your published products are visible in the shop."],
  }[outcome];
  if (!copy) return null;
  return {
    subject: `${copy[0]} - ${v.name}`,
    html: layout({
      preheader: copy[1],
      heading: copy[0],
      bodyHtml: `<p>${esc(copy[1])}</p>${note ? `<p><strong>Note from our team:</strong> ${esc(note)}</p>` : ""}`,
      cta: { label: "Open seller portal", href: vendorUrl() },
    }),
    text: `${copy[0]}. ${copy[1]}${note ? ` Note: ${note}` : ""} ${vendorUrl()}`,
  };
}

function managerProductSubmitted({ product: p, vendor: v }) {
  return {
    subject: `Product submitted for review: ${p.name}`,
    html: layout({
      preheader: `${v.name} submitted ${p.name}.`,
      heading: "A product needs review",
      bodyHtml: detailsTable([["Product", p.name], ["Seller", v.name], ["Variants", String(p.variants.length)]]),
      cta: { label: "Review product", href: `${shopManagerUrl()}/products/${p.id}` },
    }),
    text: `${v.name} submitted ${p.name} for review. ${shopManagerUrl()}/products/${p.id}`,
  };
}

function vendorProductReviewed({ product: p, outcome, note }) {
  const live = outcome === "published";
  return {
    subject: live ? `Your product is live: ${p.name}` : `Changes needed: ${p.name}`,
    html: layout({
      preheader: live ? `${p.name} is now in the shop.` : `Please update ${p.name} and submit it again.`,
      heading: live ? "Your product is live" : "Changes needed before we can publish",
      bodyHtml: `<p>${live ? "We approved your product and it is now in the Sportinuity shop." : "We reviewed your product and need a few changes before it can go live. Update it and submit it again."}</p>${note ? `<p><strong>Note from our team:</strong> ${esc(note)}</p>` : ""}`,
      cta: { label: "Open seller portal", href: vendorUrl() },
    }),
    text: `${live ? "Your product is live" : "Changes needed"}: ${p.name}. ${vendorUrl()}`,
  };
}

function shopShipmentShipped({ order: o, shipment: sh }) {
  const pickup = o.deliveryMethod === "pickup";
  return {
    subject: `${pickup ? "Ready" : "On its way"}: ${sh.sellerName} items from order ${o.reference}`,
    html: layout({
      preheader: `Part of order ${o.reference} has been sent.`,
      heading: "Part of your order is on its way",
      bodyHtml: `<p>Hi ${esc(o.contactName)}, the items sold by <strong>${esc(sh.sellerName)}</strong> in your order have been sent.${sh.trackingInfo ? ` Tracking details: ${esc(sh.trackingInfo)}.` : ""}</p>${detailsTable([["Order", o.reference], ["Shipment", sh.reference], ["Items", o.items.filter((i) => i.shipmentId === sh.id).map((i) => `${i.quantity} x ${i.productName} (${i.variantName})`).join("; ")]])}`,
      cta: { label: "View your order", href: shopLink(o) },
    }),
    text: `Part of order ${o.reference} (${sh.sellerName}) is on its way.${sh.trackingInfo ? ` Tracking: ${sh.trackingInfo}.` : ""} ${shopLink(o)}`,
  };
}

function vendorShipmentToSend({ vendor: v, order: o, shipment: sh }) {
  return {
    subject: `New order to send: ${sh.reference}`,
    html: layout({
      preheader: `${o.reference} is paid. Please send your items.`,
      heading: "An order is ready for you to send",
      bodyHtml: `<p>The customer has paid, so you can send these items now. Add the tracking details in your seller portal once they're on their way.</p>${detailsTable([["Shipment", sh.reference], ["Items", o.items.filter((i) => i.shipmentId === sh.id).map((i) => `${i.quantity} x ${i.productName} (${i.variantName})`).join("; ")]])}`,
      cta: { label: "Open orders", href: `${vendorUrl()}/orders/${sh.id}` },
    }),
    text: `New order to send: ${sh.reference}. ${vendorUrl()}/orders/${sh.id}`,
  };
}

function vendorPayoutRecorded({ vendor: v, payout: p }) {
  const money = `${(Number(p.amountCents) / 100).toLocaleString("en", { minimumFractionDigits: 2, maximumFractionDigits: 2 })} ${p.currency}`;
  return {
    subject: `Payout ${p.reference}: ${money}`,
    html: layout({
      preheader: `We've paid out ${money}.`,
      heading: "We've sent you a payout",
      bodyHtml: `<p>Hi ${esc(v.contactName)}, a payout has been recorded for your seller account.</p>${detailsTable([["Payout", p.reference], ["Amount", money], ["Date", p.paidOn], ["Method", p.method || "-"], ["Payment reference", p.paymentReference || "-"]])}`,
      cta: { label: "See your earnings", href: `${vendorUrl()}/earnings` },
    }),
    text: `Payout ${p.reference}: ${money}. ${vendorUrl()}/earnings`,
  };
}

// ---- Account security -------------------------------------------------------------
const envUrl = (name, fallback) => (process.env[name] || fallback).replace(/\/$/, "");
const appBase = {
  customer: () => envUrl("SHOP_APP_URL", "http://localhost:3003"),
  vendor: () => envUrl("VENDOR_APP_URL", "http://localhost:3004"),
  team: () => publicUrl(),
  manager: () => envUrl("MANAGER_APP_URL", "http://localhost:3001"),
  shop_manager: () => envUrl("SHOP_MANAGER_URL", "http://localhost:3002"),
  owner: () => envUrl("OWNER_APP_URL", "http://localhost:3006"),
};
const securityLink = (audience, kind, token) => {
  const path = { customer: { verify: "/account/verify-email", reset: "/account/reset-password" } }[audience]?.[kind]
    ?? { verify: "/verify-email", reset: "/reset-password" }[kind];
  return `${appBase[audience]()}${path}?token=${encodeURIComponent(token)}`;
};

function verifyEmail({ name, url }) {
  return {
    subject: "Confirm your email address",
    html: layout({
      preheader: "One quick step to confirm your email.",
      heading: `Confirm your email, ${name}`,
      bodyHtml: `<p>Please confirm this is your email address so we can reach you about your account. The link works for 3 days.</p><p style="color:#5b6b78;font-size:13px">If you didn't create an account, you can ignore this email.</p>`,
      cta: { label: "Confirm my email", href: url },
    }),
    text: `Confirm your email: ${url}\n\nThe link works for 3 days. If you didn't create an account, ignore this email.`,
  };
}

function passwordReset({ name, url }) {
  return {
    subject: "Reset your password",
    html: layout({
      preheader: "Use this link to choose a new password.",
      heading: `Reset your password, ${name}`,
      bodyHtml: `<p>We got a request to reset your password. Use the button below to choose a new one. The link works for 1 hour and can be used once.</p><p style="color:#5b6b78;font-size:13px">If you didn't ask for this, you can ignore this email. Your password won't change.</p>`,
      cta: { label: "Choose a new password", href: url },
    }),
    text: `Reset your password: ${url}\n\nThe link works for 1 hour. If you didn't ask for this, ignore this email.`,
  };
}


function staffInvite({ name, role, url, invitedBy }) {
  return {
    subject: "Your Sportinuity staff account",
    html: layout({
      preheader: "Set your password to get started.",
      heading: `Welcome, ${name}`,
      bodyHtml: `<p>${invitedBy ? `${invitedBy} has` : "You have been"} set up a Sportinuity staff account for you (${role}). Use the button below to choose your password. The link works for 7 days and can be used once.</p><p style="color:#5b6b78;font-size:13px">If the link has expired, ask the person who invited you to send a new one.</p>`,
      cta: { label: "Set my password", href: url },
    }),
    text: `A Sportinuity staff account (${role}) was set up for you. Choose your password: ${url}\n\nThe link works for 7 days.`,
  };
}

function teamInvite({ name, teamName, url, invitedBy }) {
  return {
    subject: `Your ${teamName} account on Sportinuity`,
    html: layout({
      preheader: "Set your password to get started.",
      heading: `Welcome, ${name}`,
      bodyHtml: `<p>${invitedBy ? `${invitedBy} at Sportinuity` : "Sportinuity"} has set up a team account for <strong>${teamName}</strong>. Use the button below to choose your password and sign in. The link works for 7 days and can be used once.</p><p style="color:#5b6b78;font-size:13px">If the link has expired, use "Forgot password" on the team login page to get a new one.</p>`,
      cta: { label: "Set my password", href: url },
    }),
    text: `A Sportinuity team account was set up for ${teamName}. Choose your password: ${url}\n\nThe link works for 7 days. If it expires, use "Forgot password" on the team login page.`,
  };
}


// ---- Custom travel requests -----------------------------------------------------------
const customLink = (r) => `${publicUrl()}/custom-trip/${encodeURIComponent(r.reference)}`;
const fmtMoney = (cents, cur) => `${(Number(cents) / 100).toLocaleString("en", { minimumFractionDigits: 2, maximumFractionDigits: 2 })} ${cur}`;
const customRows = (r) => [
  ["Request", r.reference], ["Destination", r.destination],
  ["Dates", r.startDate ? `${r.startDate}${r.endDate ? ` to ${r.endDate}` : ""}${r.flexibleDates ? " (flexible)" : ""}` : r.flexibleDates ? "Flexible" : "-"],
  ["Travellers", String(r.travellers)],
];

function customTripReceived({ request: r }) {
  return {
    subject: `We received your trip request ${r.reference}`,
    html: layout({
      preheader: `Request ${r.reference} for ${r.destination}`,
      heading: "We've got your trip request",
      bodyHtml: `<p>Hi ${esc(r.contactName)}, thanks for telling us about your trip. Our travel team will put together a tailored itinerary and price, and email it to you. Keep your reference handy: you'll need it with the email or phone number you gave us.</p>${detailsTable(customRows(r))}`,
      cta: { label: "View your request", href: customLink(r) },
    }),
    text: `Trip request ${r.reference} received. View it: ${customLink(r)}`,
  };
}

function managerNewCustomTrip({ request: r }) {
  return {
    subject: `New custom trip request ${r.reference} - ${r.destination}`,
    html: layout({
      preheader: `${r.organisation || r.contactName} wants a trip to ${r.destination}.`,
      heading: "New custom trip request",
      bodyHtml: detailsTable([...customRows(r), ["Customer", r.organisation ? `${r.organisation} (${r.contactName})` : r.contactName], ["Type", r.customerType], ["Email", r.contactEmail], ["Phone", r.contactPhone], ["Budget", r.budgetCents != null ? fmtMoney(r.budgetCents, r.currency) : "-"], ["Purpose", r.purpose || "-"]]),
      cta: { label: "Open request", href: `${managerUrl()}/travel/custom/${r.id}` },
    }),
    text: `New custom trip request ${r.reference}. ${managerUrl()}/travel/custom/${r.id}`,
  };
}

function customTripQuote({ request: r }) {
  const q = r.quote;
  return {
    subject: `Your tailored trip quote ${r.reference}`,
    html: layout({
      preheader: `${q.title}: ${fmtMoney(q.totalCents, r.currency)} for ${r.travellers}`,
      heading: "Your quote is ready",
      bodyHtml: `<p>Hi ${esc(r.contactName)}, we've prepared a tailored itinerary for you.</p>${detailsTable([["Trip", q.title], ["Dates", `${q.startDate} to ${q.endDate}`], ["Price per traveller", fmtMoney(q.pricePerTravellerCents, r.currency)], ["Travellers", String(r.travellers)], ["Total", fmtMoney(q.totalCents, r.currency)], ["Valid until", q.validUntil]])}<p>Open your quote to see the day-by-day itinerary and accept it online. After you accept, we'll send an invoice for payment by bank transfer.</p>`,
      cta: { label: "View your quote", href: customLink(r) },
    }),
    text: `Your quote ${r.reference} is ready: ${customLink(r)} (valid until ${q.validUntil})`,
  };
}

function managerCustomTripDeclined({ request: r }) {
  return {
    subject: `Quote declined: ${r.reference}`,
    html: layout({ preheader: `${r.contactName} declined the quote.`, heading: "Quote declined", bodyHtml: `${detailsTable(customRows(r))}<p>${r.declineReason ? `Reason: ${esc(r.declineReason)}` : "No reason given."}</p>`, cta: { label: "Open request", href: `${managerUrl()}/travel/custom/${r.id}` } }),
    text: `Quote declined: ${r.reference}. ${managerUrl()}/travel/custom/${r.id}`,
  };
}

function customTripClosed({ request: r }) {
  return {
    subject: `About your trip request ${r.reference}`,
    html: layout({ preheader: "An update on your request.", heading: "An update on your trip request", bodyHtml: `<p>Hi ${esc(r.contactName)}, unfortunately we can't put together this trip right now.</p>${r.closeReason ? `<p>${esc(r.closeReason)}</p>` : ""}<p>You're welcome to send a new request, or look at our published trips.</p>`, cta: { label: "See trips", href: `${publicUrl()}/travel` } }),
    text: `We can't put together trip request ${r.reference} right now. ${r.closeReason || ""}`,
  };
}

module.exports = {
  customTripReceived,
  managerNewCustomTrip,
  customTripQuote,
  managerCustomTripDeclined,
  customTripClosed,
  securityLink,
  verifyEmail,
  passwordReset,
  teamInvite,
  staffInvite,
  shopShipmentShipped,
  vendorShipmentToSend,
  vendorPayoutRecorded,
  vendorApplicationReceived,
  managerNewVendor,
  vendorStatus,
  managerProductSubmitted,
  vendorProductReviewed,
  shopOrderReceived,
  managerNewShopOrder,
  shopOrderInvoice,
  shopOrderStatus,
  organiserWelcome,
  managerEventSubmitted,
  organiserEventReviewed,
  eventOrderReceived,
  managerNewEventOrder,
  eventOrderConfirmed,
  eventOrderInvoice,
  eventOrderCancelled,
  travelBookingReceived,
  managerNewTravelBooking,
  travelBookingStatus,
  travelBookingInvoice,
  managerRosterSubmitted,
  rosterReviewed,
  staffAssigned,
  newMessage,
  invoiceIssued,
  esc,
  managerCancelled,
  teamWelcome,
  managerNewTeam,
  requestReceived,
  managerNewRequest,
  statusUpdate,
};
