// Organiser portal, mounted at /api/organiser. Sign-up and sign-in are public (rate limited); everything else needs an organiser account.
const router = require("express").Router();
const c = require("./organiser.controller");
const { requireRole } = require("../../shared/middleware/auth");
const { rateLimit } = require("../../shared/middleware/rate-limit");

const registerLimit = rateLimit({ name: "organiser-register", windowMs: 60 * 60 * 1000, max: 10, message: "Too many sign-ups. Please try again in a while." });
const loginLimit = rateLimit({ name: "organiser-login", windowMs: 10 * 60 * 1000, max: 30, message: "Too many sign-in attempts. Please wait a few minutes." });

router.post("/register", registerLimit, c.register);
router.post("/login", loginLimit, c.login);

router.use(requireRole("organiser"));
router.get("/me", c.me);
router.get("/events", c.list);
router.post("/events", c.create);
router.patch("/events/tickets/:ticketId", c.updateTicket);
router.delete("/events/tickets/:ticketId", c.removeTicket);
router.get("/events/:id", c.get);
router.patch("/events/:id", c.update);
router.delete("/events/:id", c.remove);
router.post("/events/:id/submit", c.submit);
router.post("/events/:id/withdraw", c.withdraw);
router.post("/events/:id/tickets", c.addTicket);

module.exports = router;
