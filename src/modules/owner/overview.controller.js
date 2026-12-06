// The owner's dashboard: how big the platform is, what needs attention, money in and out, and system health.
const { query } = require("../../config/db");
const { wrap } = require("./util");

const byStatus = (rows) => Object.fromEntries(rows.map((r) => [r.status, r.n]));
const one = async (sql, vals) => (await query(sql, vals)).rows;

const overview = wrap(async (_req, res) => {
  const [accounts, signups, logistics, bookings, eventOrders, shopOrders, vendors, products, events, rosters, custom, money, recent, security] = await Promise.all([
    one(`SELECT account_type AS type, count(*)::int AS total, count(*) FILTER (WHERE account_status = 'active')::int AS active,
                count(*) FILTER (WHERE email_verified_at IS NULL AND account_type IN ('customer','vendor','team_admin'))::int AS unverified
           FROM auth_accounts GROUP BY 1`),
    one(`SELECT d::date AS day, count(a.id)::int AS n
           FROM generate_series(current_date - 29, current_date, '1 day') d
           LEFT JOIN auth_accounts a ON a.created_at::date = d::date AND a.account_type IN ('customer','vendor','team_admin','organiser')
          GROUP BY 1 ORDER BY 1`),
    one(`SELECT status, count(*)::int AS n FROM logistics_requests WHERE deleted_at IS NULL GROUP BY 1`),
    one(`SELECT status, count(*)::int AS n FROM travel_bookings GROUP BY 1`),
    one(`SELECT status, count(*)::int AS n FROM event_orders GROUP BY 1`),
    one(`SELECT status, count(*)::int AS n FROM shop_orders GROUP BY 1`),
    one(`SELECT status, count(*)::int AS n FROM shop_vendors GROUP BY 1`),
    one(`SELECT status, count(*)::int AS n FROM shop_products GROUP BY 1`),
    one(`SELECT status, count(*)::int AS n FROM events GROUP BY 1`),
    one(`SELECT roster_status AS status, count(*)::int AS n FROM team_profiles GROUP BY 1`),
    one(`SELECT status, count(*)::int AS n FROM travel_custom_requests GROUP BY 1`),
    // Money, per currency, in major units: paid = invoices marked paid; owed = issued but not yet paid or voided.
    one(`SELECT currency, 'travel' AS source,
                COALESCE(sum(total_cents) FILTER (WHERE invoice_paid_at IS NOT NULL AND invoice_voided_at IS NULL), 0)::bigint / 100.0 AS paid,
                COALESCE(sum(total_cents) FILTER (WHERE invoice_issued_at IS NOT NULL AND invoice_paid_at IS NULL AND invoice_voided_at IS NULL), 0)::bigint / 100.0 AS owed
           FROM travel_bookings WHERE status <> 'cancelled' GROUP BY currency
         UNION ALL
         SELECT currency, 'events',
                COALESCE(sum(total_cents) FILTER (WHERE invoice_paid_at IS NOT NULL AND invoice_voided_at IS NULL), 0)::bigint / 100.0,
                COALESCE(sum(total_cents) FILTER (WHERE invoice_issued_at IS NOT NULL AND invoice_paid_at IS NULL AND invoice_voided_at IS NULL), 0)::bigint / 100.0
           FROM event_orders WHERE status <> 'cancelled' GROUP BY currency
         UNION ALL
         SELECT currency, 'shop',
                COALESCE(sum(total_cents) FILTER (WHERE invoice_paid_at IS NOT NULL AND invoice_voided_at IS NULL), 0)::bigint / 100.0,
                COALESCE(sum(total_cents) FILTER (WHERE invoice_issued_at IS NOT NULL AND invoice_paid_at IS NULL AND invoice_voided_at IS NULL), 0)::bigint / 100.0
           FROM shop_orders WHERE status <> 'cancelled' GROUP BY currency
         UNION ALL
         SELECT currency, 'logistics',
                COALESCE(sum(total) FILTER (WHERE status = 'paid'), 0),
                COALESCE(sum(total) FILTER (WHERE status = 'issued'), 0)
           FROM invoices GROUP BY currency`),
    one(`SELECT id, at, actor_name, actor_role, summary, action FROM audit_log ORDER BY at DESC, id DESC LIMIT 8`),
    one(`SELECT count(*) FILTER (WHERE action = 'owner.login_failed' AND at > now() - interval '24 hours')::int AS failed_owner_logins,
                count(*) FILTER (WHERE action LIKE 'staff.%' AND at > now() - interval '7 days')::int AS staff_changes
           FROM audit_log`),
  ]);

  const A = Object.fromEntries(accounts.map((r) => [r.type, r]));
  const get = (map, k) => map[k] || 0;
  const L = byStatus(logistics), B = byStatus(bookings), E = byStatus(eventOrders), S = byStatus(shopOrders), V = byStatus(vendors), P = byStatus(products), EV = byStatus(events), R = byStatus(rosters), C = byStatus(custom);

  res.json({
    data: {
      accounts: Object.fromEntries(["team_admin", "vendor", "customer", "organiser", "manager", "shop_manager", "owner"].map((t) => [t, { total: A[t]?.total || 0, active: A[t]?.active || 0, unverified: A[t]?.unverified || 0 }])),
      signups: signups.map((r) => ({ day: r.day.toISOString ? r.day.toISOString().slice(0, 10) : r.day, count: r.n })),
      needsAttention: {
        newLogisticsRequests: get(L, "new"),
        pendingTravelBookings: get(B, "pending"),
        pendingEventOrders: get(E, "pending"),
        pendingShopOrders: get(S, "pending"),
        vendorApplications: get(V, "pending"),
        productsToReview: get(P, "pending_review"),
        eventsToReview: get(EV, "pending_review"),
        squadsToReview: get(R, "submitted"),
        newCustomTripRequests: get(C, "new"),
      },
      pipelines: { logistics: L, travelBookings: B, eventOrders: E, shopOrders: S, vendors: V, customTrips: C },
      money: money.map((m) => ({ source: m.source, currency: String(m.currency).trim(), paid: Number(m.paid), owed: Number(m.owed) })).filter((m) => m.paid || m.owed),
      recentActivity: recent.map((r) => ({ id: Number(r.id), at: r.at, actorName: r.actor_name, actorRole: r.actor_role, summary: r.summary, action: r.action })),
      security: { failedOwnerLogins24h: security[0].failed_owner_logins, staffChanges7d: security[0].staff_changes },
      system: {
        database: "ok",
        mail: !!process.env.RESEND_API_KEY,
        googleSignIn: !!process.env.GOOGLE_CLIENT_ID,
        imageStorage: !!(process.env.CLOUDINARY_URL || process.env.CLOUDINARY_CLOUD_NAME),
        version: require("../../../package.json").version,
        uptimeSeconds: Math.round(process.uptime()),
      },
    },
  });
});

module.exports = { overview };
