// Public events API, mounted at /api/public/events. No login; ordering and lookup are rate limited.
const router = require("express").Router();
const c = require("./public.controller");
const { rateLimit } = require("../../shared/middleware/rate-limit");

const orderLimit = rateLimit({ name: "event-order", windowMs: 60 * 60 * 1000, max: 10, message: "Too many ticket orders. Please try again in a while." });
const lookupLimit = rateLimit({ name: "event-lookup", windowMs: 10 * 60 * 1000, max: 20, message: "Too many lookups. Please wait a few minutes and try again." });

router.get("/", c.listEvents);
router.post("/orders/lookup", lookupLimit, c.lookup);
router.post("/orders/lookup/invoice.pdf", lookupLimit, c.lookupInvoice);
router.post("/orders/lookup/tickets.pdf", lookupLimit, c.lookupTickets);
router.get("/:slug", c.getEvent);
router.post("/:slug/orders", orderLimit, c.order);

module.exports = router;
