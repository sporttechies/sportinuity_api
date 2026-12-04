// Vendor portal API, mounted at /api/vendor. Apply and sign-in are public (rate limited); the rest needs a vendor account.
// Product, variant and image handlers are the shop team's own handlers, scoped to the signed-in vendor (see vendor.controller.js).
const router = require("express").Router();
const v = require("./vendor.controller");
const a = require("./admin.controller");
const vo = require("./vendor.orders.controller");
const { rateLimit } = require("../../shared/middleware/rate-limit");

router.post("/register", rateLimit({ name: "vendor-register", windowMs: 60 * 60 * 1000, max: 10, message: "Too many applications from this connection. Please try again later." }), v.register);
router.post("/login", rateLimit({ name: "vendor-login", windowMs: 10 * 60 * 1000, max: 30, message: "Too many sign-in attempts. Please wait a few minutes." }), v.login);

router.use(v.vendorOnly);
router.get("/me", v.me);
router.patch("/profile", v.profilePatch);
router.post("/password", v.password);
router.get("/summary", v.summary);

router.get("/orders", vo.list);
router.get("/orders/:id", vo.get);
router.post("/orders/:id/ship", v.approvedOnly, vo.markShipped);
router.patch("/orders/:id/tracking", v.approvedOnly, vo.updateTracking);
router.get("/earnings", vo.earnings);
router.get("/payouts", vo.payouts);

router.get("/categories", a.categoryList);
router.get("/stock/low", a.lowStock);

const { approvedOnly: ok, ownProduct, ownVariant, ownImage, notInReview, stripTeamFields: strip } = v;

router.get("/products", a.productList);
router.post("/products", ok, strip, a.productCreate);
router.get("/products/:id", ownProduct, a.productGet);
router.patch("/products/:id", ok, ownProduct, notInReview, strip, a.productUpdate);
router.delete("/products/:id", ok, ownProduct, a.productRemove);
router.post("/products/:id/transition", ok, ownProduct, v.transition);
router.post("/products/:id/variants", ok, ownProduct, notInReview, a.variantAdd);
router.post("/products/:id/images", ok, ownProduct, notInReview, a.imageAdd);
router.post("/products/:id/images/reorder", ok, ownProduct, notInReview, a.imageReorder);

router.patch("/variants/:variantId", ok, ownVariant, notInReview, a.variantUpdate);
router.delete("/variants/:variantId", ok, ownVariant, notInReview, a.variantRemove);
// Stock is the vendor's own to keep right, even while a product is in review or live.
router.post("/variants/:variantId/stock", ok, ownVariant, a.stockAdjust);
router.get("/variants/:variantId/movements", ownVariant, a.movements);
router.patch("/images/:imageId", ok, ownImage, notInReview, a.imageUpdate);
router.delete("/images/:imageId", ok, ownImage, notInReview, a.imageRemove);

module.exports = router;
