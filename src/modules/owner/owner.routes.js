// Super admin API, mounted at /api/owner. Everything except sign-in needs an owner account.
const router = require("express").Router();
const { requireRole } = require("../../shared/middleware/auth");
const { rateLimit } = require("../../shared/middleware/rate-limit");
const a = require("./auth.controller");
const staff = require("./staff.controller");
const accounts = require("./accounts.controller");
const auditC = require("./audit.controller");
const overview = require("./overview.controller");
const settings = require("./settings.controller");

router.post("/login", rateLimit({ name: "owner-login", windowMs: 15 * 60 * 1000, max: 10, message: "Too many sign-in attempts. Try again in a few minutes." }), a.login);

router.use(requireRole("owner"));
router.get("/me", a.me);
router.post("/password", a.password);
router.get("/overview", overview.overview);

router.get("/roles", staff.roles);
router.get("/staff", staff.list);
router.post("/staff", staff.create);
router.patch("/staff/:id", staff.patch);
router.post("/staff/:id/status", staff.setStatus);
router.post("/staff/:id/sign-out", staff.signOut);
router.post("/staff/:id/send-link", staff.sendLink);

router.get("/accounts", accounts.list);
router.post("/accounts/:id/status", accounts.setStatus);
router.post("/accounts/:id/send-reset", accounts.sendReset);

router.get("/audit", auditC.list);
router.get("/audit/export", auditC.exportCsv);

router.get("/settings", settings.list);
router.put("/settings/:key", settings.update);

module.exports = router;
