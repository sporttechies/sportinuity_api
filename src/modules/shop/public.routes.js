// Public shop API, mounted at /api/shop (after /api/shop/admin).
const router = require("express").Router();
const c = require("./public.controller");
const { rateLimit } = require("../../shared/middleware/rate-limit");

const orderLimit = rateLimit({ name: "shop-order", windowMs: 60 * 60 * 1000, max: 15, message: "Too many orders. Please try again in a while." });
const lookupLimit = rateLimit({ name: "shop-lookup", windowMs: 10 * 60 * 1000, max: 20, message: "Too many lookups. Please wait a few minutes and try again." });
const priceLimit = rateLimit({ name: "shop-price", windowMs: 10 * 60 * 1000, max: 200, message: "Too many requests. Please slow down." });

router.get("/categories", c.categories);
router.get("/products", c.products);
router.get("/products/:slug", c.product);
router.get("/vendors/:slug", c.vendor);
router.get("/settings", c.settings);
router.post("/cart/price", priceLimit, c.price);
router.post("/orders", orderLimit, c.order);
router.post("/orders/lookup", lookupLimit, c.lookup);
router.post("/orders/lookup/invoice.pdf", lookupLimit, c.lookupInvoice);

module.exports = router;
