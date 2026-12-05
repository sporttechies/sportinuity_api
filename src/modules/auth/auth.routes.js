const router = require("express").Router();
const {
  loginTeam,
  loginManager,
  registerTeam,
  me,
  changePassword,
} = require("./auth.controller");
const { requireAuth, requireRole } = require("../../shared/middleware/auth");
const security = require("./account-security.controller");
const { rateLimit } = require("../../shared/middleware/rate-limit");

router.post("/login", loginManager);
router.post("/manager/login", loginManager);
router.post("/team/register", registerTeam);
router.post("/team/login", loginTeam);
router.get("/me", requireAuth, me);
router.get("/team/me", requireAuth, me);
router.post("/password", requireAuth, changePassword);

router.post("/verify-email", rateLimit({ name: "verify-email", windowMs: 60 * 60 * 1000, max: 30 }), security.verify);
router.post("/verify-email/resend", rateLimit({ name: "verify-resend", windowMs: 60 * 60 * 1000, max: 10 }), requireRole("customer", "vendor", "team_admin"), security.resend);
router.post("/password/forgot", rateLimit({ name: "pw-forgot", windowMs: 60 * 60 * 1000, max: 10, message: "Too many reset requests. Please try again later." }), security.forgot);
router.post("/password/reset", rateLimit({ name: "pw-reset", windowMs: 60 * 60 * 1000, max: 20 }), security.reset);

module.exports = router;
