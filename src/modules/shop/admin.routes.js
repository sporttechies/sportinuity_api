// Shop manager API, mounted at /api/shop/admin. Sign-in is public (rate limited); the rest needs a shop_manager or manager account.
const router = require("express").Router();
const c = require("./admin.controller");
const { requireRole } = require("../../shared/middleware/auth");
const { rateLimit } = require("../../shared/middleware/rate-limit");

router.post("/login", rateLimit({ name: "shop-login", windowMs: 10 * 60 * 1000, max: 30, message: "Too many sign-in attempts. Please wait a few minutes." }), c.login);

router.use(requireRole("shop_manager", "manager"));
router.get("/me", c.me);

// Shop staff accounts: only a full manager can add or disable them.
router.get("/staff", requireRole("manager"), c.staffList);
router.post("/staff", requireRole("manager"), c.staffCreate);
router.patch("/staff/:id", requireRole("manager"), c.staffUpdate);

router.get("/categories", c.categoryList);
router.post("/categories", c.categoryCreate);
router.patch("/categories/:id", c.categoryUpdate);
router.delete("/categories/:id", c.categoryRemove);

router.get("/stock/low", c.lowStock);
router.patch("/variants/:variantId", c.variantUpdate);
router.delete("/variants/:variantId", c.variantRemove);
router.post("/variants/:variantId/stock", c.stockAdjust);
router.get("/variants/:variantId/movements", c.movements);
router.patch("/images/:imageId", c.imageUpdate);
router.delete("/images/:imageId", c.imageRemove);

router.get("/products", c.productList);
router.post("/products", c.productCreate);
router.get("/products/:id", c.productGet);
router.patch("/products/:id", c.productUpdate);
router.delete("/products/:id", c.productRemove);
router.post("/products/:id/status", c.productStatus);
router.post("/products/:id/variants", c.variantAdd);
router.post("/products/:id/images", c.imageAdd);
router.post("/products/:id/images/reorder", c.imageReorder);

module.exports = router;
