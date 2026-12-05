// Public shop API, mounted at /api/shop (after /api/shop/admin).
const router = require("express").Router();
const c = require("./public.controller");
const cu = require("./customer.controller");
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
router.post("/orders", orderLimit, cu.optionalCustomer, c.order);
router.post("/orders/lookup", lookupLimit, c.lookup);
router.post("/orders/lookup/invoice.pdf", lookupLimit, c.lookupInvoice);

// Customer accounts (optional)
router.post("/account/register", rateLimit({ name: "customer-register", windowMs: 60 * 60 * 1000, max: 15, message: "Too many sign-ups from this connection. Please try again later." }), cu.register);
router.get("/account/google/config", cu.googleConfig);
router.post("/account/google", rateLimit({ name: "customer-google", windowMs: 10 * 60 * 1000, max: 40, message: "Too many sign-in attempts. Please wait a few minutes." }), cu.google);
router.post("/account/login", rateLimit({ name: "customer-login", windowMs: 10 * 60 * 1000, max: 30, message: "Too many sign-in attempts. Please wait a few minutes." }), cu.login);
router.use("/account", cu.customerOnly);
router.get("/account/me", cu.me);
router.patch("/account/profile", cu.profilePatch);
router.post("/account/password", cu.password);
router.get("/account/addresses", cu.addrList);
router.post("/account/addresses", cu.addrCreate);
router.put("/account/addresses/:addressId", cu.addrUpdate);
router.delete("/account/addresses/:addressId", cu.addrRemove);
router.get("/account/orders", cu.orderList);
router.post("/account/orders/claim", lookupLimit, cu.orderClaim);
router.get("/account/orders/:reference", cu.orderGet);
router.get("/account/orders/:reference/invoice.pdf", cu.orderInvoice);

module.exports = router;
