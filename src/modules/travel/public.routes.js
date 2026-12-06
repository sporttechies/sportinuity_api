// Public Sports Travel API, mounted at /api/public/travel. No login; booking and lookup are rate limited.
const router = require("express").Router();
const c = require("./public.controller");
const custom = require("./custom.controller");
const wrap = (fn) => async (req, res, next) => { try { await fn(req, res); } catch (e) { next(e); } };
const { rateLimit } = require("../../shared/middleware/rate-limit");

const bookLimit = rateLimit({ name: "travel-book", windowMs: 60 * 60 * 1000, max: 10, message: "Too many booking attempts. Please try again in a while." });
const lookupLimit = rateLimit({ name: "travel-lookup", windowMs: 10 * 60 * 1000, max: 20, message: "Too many lookups. Please wait a few minutes and try again." });

router.get("/trips", c.listTrips);
router.get("/trips/:slug", c.getTrip);
router.post("/trips/:slug/bookings", bookLimit, c.book);
router.post("/bookings/lookup", lookupLimit, c.lookup);
router.post("/bookings/lookup/invoice.pdf", lookupLimit, c.lookupInvoice);

const customLimit = rateLimit({ name: "travel-custom", windowMs: 60 * 60 * 1000, max: 10, message: "Too many requests. Please try again in a while." });
const acceptLimit = rateLimit({ name: "travel-custom-accept", windowMs: 60 * 60 * 1000, max: 20, message: "Too many attempts. Please try again in a while." });
router.post("/custom-requests", customLimit, wrap(custom.create));
router.post("/custom-requests/lookup", lookupLimit, wrap(custom.lookup));
router.post("/custom-requests/accept", acceptLimit, wrap(custom.accept));
router.post("/custom-requests/decline", lookupLimit, wrap(custom.decline));

module.exports = router;
