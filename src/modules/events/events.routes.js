// Manager-only events management, mounted at /api/events.
const router = require("express").Router();
const c = require("./events.controller");
const orders = require("./orders.controller");
const { requireRole } = require("../../shared/middleware/auth");

router.use(requireRole("manager"));
router.get("/", c.list);
router.post("/", c.create);
router.patch("/tickets/:ticketId", c.updateTicket);
router.delete("/tickets/:ticketId", c.removeTicket);
// Orders and door check-in. These static paths come before "/:id".
router.get("/orders", orders.list);
router.get("/orders/:id", orders.get);
router.patch("/orders/:id", orders.update);
router.post("/orders/:id/status", orders.setStatus);
router.post("/orders/:id/invoice", orders.issueInvoice);
router.post("/orders/:id/paid", orders.paid);
router.post("/orders/:id/unpaid", orders.unpaid);
router.get("/orders/:id/invoice.pdf", orders.invoicePdf);
router.get("/orders/:id/tickets.pdf", orders.ticketsPdf);
router.post("/tickets/check-in", orders.checkIn);
router.get("/:id", c.get);
router.patch("/:id", c.update);
router.delete("/:id", c.remove);
router.post("/:id/status", c.setStatus);
router.post("/:id/duplicate", c.duplicate);
router.post("/:id/tickets", c.addTicket);
router.post("/:id/orders", orders.create);
router.put("/:id/trips", c.setTrips);

module.exports = router;
