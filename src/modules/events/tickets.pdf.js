// E-tickets: one A5 page per ticket with a QR of the entry code.
const PDFDocument = require("pdfkit");
const QRCode = require("qrcode");

const INK = "#102331";
const MUTED = "#64748b";
const BLUE = "#007cc2";
const LIME = "#d0ee27";

const dateText = (v) => {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(v || ""));
  if (!m) return String(v || "");
  return new Date(Date.UTC(+m[1], +m[2] - 1, +m[3])).toLocaleDateString("en-GB", { weekday: "short", day: "numeric", month: "long", year: "numeric", timeZone: "UTC" });
};
/** "ABCDE12345" -> "ABCDE-12345" for reading out at the door. */
const pretty = (code) => `${code.slice(0, 5)}-${code.slice(5)}`;

function drawQr(doc, text, x, y, size) {
  const qr = QRCode.create(text, { errorCorrectionLevel: "M" });
  const n = qr.modules.size;
  const cell = size / n;
  doc.save().rect(x - 8, y - 8, size + 16, size + 16).fill("#ffffff");
  doc.fillColor(INK);
  for (let r = 0; r < n; r++) for (let c = 0; c < n; c++) if (qr.modules.data[r * n + c]) doc.rect(x + c * cell, y + r * cell, cell + 0.2, cell + 0.2).fill();
  doc.restore();
}

/** order: { reference, contactName, event: {title, venue, city, startDate, startTime}, tickets: [{code, name}] } */
function renderTickets(order) {
  return new Promise((resolve, reject) => {
    const doc = new PDFDocument({ size: "A5", margin: 0, info: { Title: `Tickets ${order.reference}` } });
    const chunks = [];
    doc.on("data", (c) => chunks.push(c));
    doc.on("end", () => resolve(Buffer.concat(chunks)));
    doc.on("error", reject);
    const W = doc.page.width;
    const ev = order.event;
    order.tickets.forEach((t, i) => {
      if (i > 0) doc.addPage();
      doc.rect(0, 0, W, 92).fill(INK);
      doc.rect(0, 92, W, 5).fill(LIME);
      doc.fillColor("#ffffff").font("Helvetica-Bold").fontSize(9).text("SPORTINUITY  ·  E-TICKET", 32, 26, { characterSpacing: 1.5 });
      doc.fontSize(20).text(ev.title, 32, 44, { width: W - 64, height: 44, ellipsis: true });
      doc.fillColor(INK).font("Helvetica-Bold").fontSize(15).text(t.name, 32, 120, { width: W - 64 });
      doc.fillColor(MUTED).font("Helvetica").fontSize(11);
      doc.text(`${dateText(ev.startDate)}${ev.startTime ? `  ·  ${String(ev.startTime).slice(0, 5)}` : ""}`, 32, 146, { width: W - 64 });
      doc.text(`${ev.venue ? `${ev.venue}, ` : ""}${ev.city}`, 32, 164, { width: W - 64 });
      doc.fillColor(MUTED).fontSize(9).text("TICKET HOLDER", 32, 200).fillColor(INK).font("Helvetica-Bold").fontSize(12).text(order.contactName, 32, 214, { width: W - 64 });
      const size = 170;
      drawQr(doc, t.code, (W - size) / 2, 250, size);
      doc.fillColor(INK).font("Courier-Bold").fontSize(18).text(pretty(t.code), 0, 440, { width: W, align: "center", characterSpacing: 1 });
      doc.fillColor(MUTED).font("Helvetica").fontSize(9).text(`Order ${order.reference}  ·  Ticket ${i + 1} of ${order.tickets.length}`, 0, 470, { width: W, align: "center" });
      doc.text("Show this code at the entrance. Each ticket admits one person and works once.", 40, 500, { width: W - 80, align: "center" });
      doc.rect(0, doc.page.height - 8, W, 8).fill(BLUE);
    });
    doc.end();
  });
}

module.exports = { renderTickets, pretty };
