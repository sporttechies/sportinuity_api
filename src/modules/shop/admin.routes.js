// Shop manager API, mounted at /api/shop/admin. Sign-in is public (rate limited); the rest needs a shop_manager or manager account.
const router = require("express").Router();
const c = require("./admin.controller");
const o = require("./orders.controller");
const vd = require("./vendors.admin.controller");
const po = require("./payouts.admin.controller");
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

router.get("/review/summary", vd.reviewSummary);
router.get("/vendors", vd.list);
router.post("/vendors", vd.create);
router.get("/vendors/:id", vd.get);
router.patch("/vendors/:id", vd.patch);
router.post("/vendors/:id/status", vd.setStatus);
router.get("/vendors/:id/ledger", po.ledger);
router.post("/vendors/:id/adjustments", po.adjust);
router.post("/vendors/:id/payouts", po.createPayout);
router.get("/payouts/balances", po.balances);
router.get("/payouts", po.list);
router.get("/payouts/:payoutId", po.get);
router.post("/payouts/:payoutId/void", po.voidPayout);

router.get("/settings", o.getSettingsH);
router.put("/settings", o.putSettings);

router.get("/orders", o.list);
router.post("/orders", o.create);
router.get("/orders/:id", o.get);
router.patch("/orders/:id", o.update);
router.post("/orders/:id/status", o.setStatus);
router.post("/orders/:id/shipments/:shipmentId/status", o.shipmentStatus);
router.post("/orders/:id/invoice", o.issueInvoice);
router.post("/orders/:id/invoice/paid", o.paid);
router.post("/orders/:id/invoice/unpaid", o.unpaid);
router.get("/orders/:id/invoice.pdf", o.invoicePdf);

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
