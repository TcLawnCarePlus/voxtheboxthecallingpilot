// VoxTheBoxTheCallingPilot — bundled-model server (Render-ready).
//
// What this is: the platform backend for the bundled calling model.
// Customers bring NO telephony account; Vox provides calling through
// one platform carrier account, cost included in the subscription
// (see carrier.js — unconfigured/deferred in this build, demo data
// only). The old per-customer telephony-connect layer is superseded
// and is NOT in this build: no per-customer telephony credentials,
// no per-customer connect endpoints, no per-customer webhooks.
//
// What this is not: a live calling product. No live calls are placed,
// no live payments are charged unless BILLING_MODE=live with live
// keys, and HIPAA / SOC 2 / SLA claims are roadmap-only.
//
// Secrets come only from the environment. Nothing secret is logged or
// returned by an API route.

const path = require("path");
const crypto = require("crypto");
const express = require("express");

const db = require("./db");
const billing = require("./billing");
const carrier = require("./carrier");
const { carrierStatus } = carrier;
const ai = require("./ai");
const leadpages = require("./leadpages");

const PORT = Number(process.env.PORT || 3000);
const PUBLIC_BASE_URL = (process.env.PUBLIC_BASE_URL || "").replace(/\/$/, "");

// --- sessions (stateless signed cookie) ----------------------------------
let SESSION_SECRET = process.env.SESSION_SECRET || "";
if (!SESSION_SECRET) {
  SESSION_SECRET = crypto.randomBytes(32).toString("base64");
  console.warn("[vox] SESSION_SECRET is not set; logins will be forgotten on restart. Set SESSION_SECRET in the environment.");
}

function signCookie(userId) {
  const sig = crypto.createHmac("sha256", SESSION_SECRET).update(userId).digest("base64url");
  return userId + "." + sig;
}

function verifyCookie(value) {
  if (!value) return null;
  const idx = value.lastIndexOf(".");
  if (idx <= 0) return null;
  const userId = value.slice(0, idx);
  const sig = value.slice(idx + 1);
  const expected = crypto.createHmac("sha256", SESSION_SECRET).update(userId).digest("base64url");
  try {
    if (sig.length !== expected.length) return null;
    if (!crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(expected))) return null;
  } catch { return null; }
  return userId;
}

function parseCookies(req) {
  const out = {};
  const header = req.headers.cookie || "";
  for (const part of header.split(";")) {
    const i = part.indexOf("=");
    if (i > 0) out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  }
  return out;
}

// --- passwords (scrypt, same convention as the starter) -------------------
function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString("hex");
  const hash = crypto.scryptSync(password, salt, 64).toString("hex");
  return "scrypt:" + salt + ":" + hash;
}

function verifyPassword(password, stored) {
  try {
    const [, salt, hash] = String(stored).split(":");
    const check = crypto.scryptSync(password, salt, 64).toString("hex");
    return crypto.timingSafeEqual(Buffer.from(check, "hex"), Buffer.from(hash, "hex"));
  } catch { return false; }
}

// --- owner login (environment only, hashed at boot) -----------------------
const OWNER_EMAIL = process.env.OWNER_EMAIL || "";
const OWNER_PASSWORD_HASH = process.env.OWNER_PASSWORD ? hashPassword(process.env.OWNER_PASSWORD) : null;
const ownerEnabled = Boolean(OWNER_EMAIL && OWNER_PASSWORD_HASH);

// --- owner email alerts (Resend; env-only, never blocks a request) --------
// Instant alerts fire on new signups and contact-form submissions, plus a
// daily visitor summary. With no RESEND_API_KEY or no recipient set, alerts
// log once and no-op. The key is never logged.
const RESEND_API_KEY = process.env.RESEND_API_KEY || "";
const ALERT_EMAIL = process.env.ALERT_EMAIL || OWNER_EMAIL;
const RESEND_FROM = process.env.RESEND_FROM || "onboarding@resend.dev";
let alertConfigWarned = false;

async function sendAlertEmail(subject, text) {
  if (!RESEND_API_KEY || !ALERT_EMAIL) {
    if (!alertConfigWarned) {
      alertConfigWarned = true;
      console.warn("[vox] Email alerts are not configured (RESEND_API_KEY / ALERT_EMAIL). Alerts will no-op until they are set.");
    }
    return false;
  }
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 5000);
    const res = await fetch("https://api.resend.com/emails", {
      method: "POST",
      headers: { Authorization: "Bearer " + RESEND_API_KEY, "Content-Type": "application/json" },
      body: JSON.stringify({ from: RESEND_FROM, to: [ALERT_EMAIL], subject, text }),
      signal: controller.signal,
    });
    clearTimeout(timer);
    if (!res.ok) {
      console.warn("[vox] Alert email failed with status " + res.status + ".");
      return false;
    }
    return true;
  } catch (err) {
    console.warn("[vox] Alert email failed: " + (err && err.message ? err.message : "unknown error"));
    return false;
  }
}

// Fire-and-forget: alerts must never delay or break the visitor's request.
function notify(subject, text) {
  sendAlertEmail(subject, text).catch(() => {});
}

// --- app ------------------------------------------------------------------
const app = express();
app.disable("x-powered-by");

// Stripe webhook FIRST (needs the raw body for signature verification).
app.post("/webhooks/stripe", express.raw({ type: "application/json" }), async (req, res) => {
  try {
    const event = billing.verifyStripeWebhook(req.body, req.headers["stripe-signature"]);
    if (event.type === "checkout.session.completed") {
      const { customerId, subscriptionChange } = await billing.applyCheckoutCompleted(event, {
        findOrderBySessionId: db.findOrderBySessionId,
        updateOrder: db.updateOrder,
      });
      if (subscriptionChange && customerId) await db.updateUserSubscription(customerId, subscriptionChange);
      return res.json({ received: true });
    }
    if (event.type === "customer.subscription.updated" || event.type === "customer.subscription.deleted") {
      const change = billing.applySubscriptionEvent(event);
      if (change) {
        // Sync status only; seat counts change through a new checkout.
        const orders = await db.allOrders();
        const match = orders.find((o) => o.stripeSubscriptionId === change.stripeSubscriptionId);
        if (match) await db.updateUserSubscription(match.customerId, {
          status: change.status, billingPeriod: (await db.getUserById(match.customerId))?.billingPeriod || null,
          agentCount: (await db.getUserById(match.customerId))?.agentCount || 0,
          stripeSubscriptionId: change.stripeSubscriptionId, stripeCustomerId: null,
        });
      }
      return res.json({ received: true });
    }
    return res.json({ received: true, ignored: event.type });
  } catch (err) {
    return res.status(err.statusCode || 400).json({ error: err.message });
  }
});

// Telnyx call webhook (raw body for Ed25519 verification when
// TELNYX_PUBLIC_KEY is set). Call-ended events over 45s auto-build a
// lead page (idempotent per call).
app.post("/webhooks/telnyx", express.raw({ type: "application/json" }), async (req, res) => {
  try {
    const cfg = carrier.carrierConfig();
    if (cfg.publicKey) {
      const check = carrier.verifyTelnyxWebhook(
        req.body, req.headers["telnyx-signature-ed25519"], req.headers["telnyx-timestamp"], cfg.publicKey);
      if (!check.verified) return res.status(401).json({ error: "Invalid Telnyx webhook signature." });
    }
    let payload = {};
    try { payload = JSON.parse(req.body.toString("utf8") || "{}"); } catch { return res.status(400).json({ error: "Invalid JSON." }); }
    const event = carrier.parseCallEvent(payload);
    if (event.direction === "incoming" && /initiated/i.test(event.eventType || "")) await carrier.answerInbound(event.callControlId);
    let autoBuild = null;
    if (event.customerId) await db.logCall(event.customerId, { id: event.callId, direction: event.direction === "incoming" ? "inbound" : "outbound", from: event.from, to: event.to, status: event.ended ? "completed" : (event.eventType || "in_progress"), durationSeconds: event.durationSeconds || 0, outcome: event.hangupCause || null });
    if (event.ended && event.customerId) {
      autoBuild = await leadpages.autoBuildLeadPage(db, {
        customerId: event.customerId, callId: event.callId,
        name: null, phone: event.direction === "incoming" ? event.from : event.to,
        notes: event.hangupCause ? "Hangup cause: " + event.hangupCause : null,
        outcome: event.hangupCause || "completed",
        durationSeconds: event.durationSeconds, source: "telnyx_webhook",
      });
    }
    return res.json({ received: true, eventType: event.eventType, leadPageCreated: Boolean(autoBuild && autoBuild.created) });
  } catch (err) {
    return res.status(err.statusCode || 400).json({ error: err.message });
  }
});

app.use(express.json({ limit: "1mb" }));

// --- visit logging (page views only; hashed IP, no raw IP stored) ---------
const STATIC_ASSET_RE = /\.(css|js|mjs|png|jpe?g|gif|svg|ico|webp|woff2?|ttf|map|txt|xml)$/i;
const BOT_UA_RE = /bot|crawler|spider|crawl|headless|curl|wget|python-requests|go-http|pingdom|uptimerobot|statuscake|facebookexternalhit|slackbot|discordbot|telegrambot|preview|lighthouse/i;

function hashedIp(req) {
  const forwarded = String(req.headers["x-forwarded-for"] || "").split(",")[0].trim();
  const ip = forwarded || (req.socket && req.socket.remoteAddress) || "";
  if (!ip) return null;
  return crypto.createHash("sha256").update(ip + "|vox-visit").digest("hex").slice(0, 32);
}

app.use((req, res, next) => {
  try {
    if (req.method === "GET" && !req.path.startsWith("/api/") && !req.path.startsWith("/webhooks/")
      && req.path !== "/api/health" && !STATIC_ASSET_RE.test(req.path)) {
      const ua = String(req.headers["user-agent"] || "");
      db.recordVisit({
        path: req.path,
        referrer: String(req.headers.referer || req.headers.referrer || "").slice(0, 500) || null,
        userAgent: ua.slice(0, 500) || null,
        ipHash: hashedIp(req),
        isBot: BOT_UA_RE.test(ua),
      }).catch(() => {});
    }
  } catch { /* logging must never break a page load */ }
  next();
});

app.use(express.static(path.join(__dirname, "public")));

async function requireCustomer(req, res, next) {
  const userId = verifyCookie(parseCookies(req).vox_session);
  if (!userId) return res.status(401).json({ error: "Please log in." });
  const user = await db.getUserById(userId);
  if (!user) return res.status(401).json({ error: "Please log in." });
  const ks=await db.getSetting(user.id,"kill_switch",null); if (ks && ks.at && Date.now()-new Date(ks.at).getTime()>7*24*3600*1000) return res.status(403).json({ error: "Account suspended — payment required. Contact support." });
  req.user = user;
  next();
}

function customerView(user) {
  return {
    id: user.id, businessName: user.businessName, email: user.email,
    subscriptionStatus: user.subscriptionStatus, billingPeriod: user.billingPeriod,
    agentCount: user.agentCount,
  };
}

function orderView(order) {
  return {
    id: order.id, kind: order.kind, status: order.status, paid: order.paid,
    createdAt: order.createdAt, paidAt: order.paidAt, releasedAt: order.releasedAt,
    details: order.details,
  };
}

app.get("/api/health", (req, res) => {
  res.json({ ok: true, db: db.dbKind(), billing: billing.billingMode, ai: ai.aiStatus(), carrier: carrierStatus() });
});

app.get("/api/carrier", (req, res) => res.json(carrierStatus()));

// --- customer auth --------------------------------------------------------
app.post("/api/auth/signup", async (req, res) => {
  const { businessName, email, password } = req.body || {};
  if (!businessName || !email || !password) return res.status(400).json({ error: "Business name, email, and password are required." });
  if (String(password).length < 10) return res.status(400).json({ error: "Password must be at least 10 characters." });
  const existing = await db.findUserByEmail(String(email).toLowerCase());
  if (existing) return res.status(400).json({ error: "An account with that email already exists." });
  const user = await db.createUser({
    businessName: String(businessName), email: String(email).toLowerCase(),
    passwordHash: hashPassword(String(password)),
  });
  res.setHeader("Set-Cookie", `vox_session=${encodeURIComponent(signCookie(user.id))}; HttpOnly; Path=/; SameSite=Lax`);
  res.status(201).json(customerView(user));
  notify(
    "Vox: new signup — " + user.businessName,
    ["A new Vox account was just created.", "",
     "Business: " + user.businessName,
     "Email: " + user.email,
     "Time: " + user.createdAt].join("\n")
  );
});

// --- public contact / demo form -------------------------------------------
app.post("/api/contact", async (req, res) => {
  const body = req.body || {};
  const email = String(body.email || "").trim().toLowerCase();
  if (!/^\S+@\S+\.\S+$/.test(email)) return res.status(400).json({ error: "A valid email is required so we can reply." });
  const contact = await db.createContact({
    name: String(body.name || "").trim().slice(0, 200) || null,
    business: String(body.business || "").trim().slice(0, 200) || null,
    email: email.slice(0, 200),
    phone: String(body.phone || "").trim().slice(0, 50) || null,
    message: String(body.message || "").trim().slice(0, 2000) || null,
  });
  res.status(201).json({ ok: true });
  notify(
    "Vox: new demo/contact request" + (contact.business ? " — " + contact.business : ""),
    ["Someone asked Vox to reach out.", "",
     "Name: " + (contact.name || "(not given)"),
     "Business: " + (contact.business || "(not given)"),
     "Email: " + contact.email,
     "Phone: " + (contact.phone || "(not given)"),
     "Message: " + (contact.message || "(none)"),
     "Time: " + contact.createdAt].join("\n")
  );
});

app.post("/api/auth/login", async (req, res) => {
  const { email, password } = req.body || {};
  const user = email ? await db.findUserByEmail(String(email).toLowerCase()) : null;
  if (!user || !verifyPassword(String(password || ""), user.passwordHash)) {
    return res.status(401).json({ error: "Email or password is incorrect." });
  }
  res.setHeader("Set-Cookie", `vox_session=${encodeURIComponent(signCookie(user.id))}; HttpOnly; Path=/; SameSite=Lax`);
  res.json(customerView(user));
});

app.post("/api/auth/logout", (req, res) => {
  res.setHeader("Set-Cookie", "vox_session=; HttpOnly; Path=/; SameSite=Lax; Max-Age=0");
  res.json({ ok: true });
});

app.get("/api/auth/me", requireCustomer, (req, res) => res.json(customerView(req.user)));

// --- billing: pricing, proration, checkout, orders ------------------------
app.get("/api/billing/pricing", (req, res) => {
  res.json({
    subscription: billing.SUBSCRIPTION_PRICES,
    exampleMonthly5Agents: billing.subscriptionTotal("monthly", 5),
    exampleYearly5Agents: billing.SUBSCRIPTION_PRICES.yearly.base + billing.SUBSCRIPTION_PRICES.yearly.perAgent * 5,
    leadPoolSizes: billing.LEAD_POOL_SIZES,
    leadPoolPrices: billing.LEAD_POOL_PRICES,
    billingConfigured: billing.billingConfigured, billingMode: billing.billingMode,
  });
});

app.get("/api/billing/proration", (req, res) => {
  try {
    const daysActive = Number(req.query.daysActive);
    const daysInMonth = Number(req.query.daysInMonth);
    const owed = billing.prorationOwedCents({ daysActive, daysInMonth });
    const credit = billing.prorationCreditCents({ daysActive, daysInMonth });
    res.json({ daysActive, daysInMonth, owedCents: owed, owedDollars: owed / 100, creditCents: credit, creditDollars: credit / 100 });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.post("/api/billing/checkout/subscription", requireCustomer, async (req, res) => {
  try {
    const { billingPeriod, agentCount, trialRun } = req.body || {};
    const total = billing.subscriptionTotal(billingPeriod, Number(agentCount));
    const { order, checkoutUrl, sessionId } = await billing.createSubscriptionCheckout({
      customer: req.user, billingPeriod, agentCount: Number(agentCount), trialRun: Boolean(trialRun),
      baseUrl: PUBLIC_BASE_URL || ("http://localhost:" + PORT),
      createOrder: db.createOrder,
    });
    await db.updateOrder(order.id, { stripeSessionId: sessionId, updatedAt: new Date().toISOString() });
    res.json({ order: orderView({ ...order, stripeSessionId: sessionId }), checkoutUrl, totalDollars: total });
  } catch (err) {
    res.status(err.statusCode || 400).json({ error: err.message });
  }
});

app.post("/api/billing/checkout/lead-pool", requireCustomer, async (req, res) => {
  try {
    const { category, size } = req.body || {};
    const price = billing.leadPoolPrice(category, Number(size));
    const { order, checkoutUrl, sessionId } = await billing.createLeadPoolCheckout({
      customer: req.user, category, size: Number(size),
      baseUrl: PUBLIC_BASE_URL || ("http://localhost:" + PORT),
      createOrder: db.createOrder,
    });
    await db.updateOrder(order.id, { stripeSessionId: sessionId, updatedAt: new Date().toISOString() });
    res.json({ order: orderView({ ...order, stripeSessionId: sessionId }), checkoutUrl, priceDollars: price });
  } catch (err) {
    res.status(err.statusCode || 400).json({ error: err.message });
  }
});

app.get("/api/billing/orders", requireCustomer, async (req, res) => {
  res.json((await db.ordersForCustomer(req.user.id)).map(orderView));
});

app.get("/api/billing/status", requireCustomer, (req, res) => {
  res.json({
    subscriptionStatus: req.user.subscriptionStatus, billingPeriod: req.user.billingPeriod,
    agentCount: req.user.agentCount, billingConfigured: billing.billingConfigured,
    billingMode: billing.billingMode,
    note: billing.billingConfigured
      ? "Stripe " + billing.billingMode + " mode is configured."
      : "Stripe is not configured on this server yet.",
  });
});

// --- agents ---------------------------------------------------------------
app.get("/api/agents", requireCustomer, async (req, res) => {
  res.json(await db.listAgents(req.user.id));
});

app.post("/api/agents", requireCustomer, async (req, res) => {
  const rows = Array.isArray(req.body.agents) ? req.body.agents : [req.body];
  const paidAgents = req.user.email===OWNER_EMAIL ? 999 : Number(req.user.agentCount || 0);
  if (paidAgents > 0) {
    const existing = await db.listAgents(req.user.id);
    const active = existing.filter(a => a.status === "active").length;
    if (active + rows.length > paidAgents) return res.status(402).json({ error: "You paid for " + paidAgents + " agent(s). Pay for more seats in Seats & Billing to add more agents." });
  }
  const created = [];
  for (const row of rows) {
    if (!row || !row.name || !row.email) return res.status(400).json({ error: "Each agent needs a name and an email." });
    created.push(await db.createAgent(req.user.id, { name: String(row.name), email: String(row.email) }));
  }
  res.status(201).json(created);
});

function daysInCurrentMonth() {
  const now = new Date();
  return new Date(now.getFullYear(), now.getMonth() + 1, 0).getDate();
}

app.post("/api/agents/:id/deactivate", requireCustomer, async (req, res) => {
  const agent = await db.getAgent(req.user.id, req.params.id);
  if (!agent) return res.status(404).json({ error: "Agent not found." });
  if (agent.status !== "active") return res.status(400).json({ error: "Only an active agent can be deactivated." });
  const daysInMonth = Number(req.body.daysInMonth) || daysInCurrentMonth();
  let daysActive = Number(req.body.daysActive);
  if (!Number.isInteger(daysActive)) {
    const created = new Date(agent.createdAt);
    const now = new Date();
    daysActive = Math.max(1, Math.min(daysInMonth, Math.ceil((now - created) / 86400000)));
  }
  let owed, credit;
  try {
    owed = billing.prorationOwedCents({ daysActive, daysInMonth });
    credit = billing.prorationCreditCents({ daysActive, daysInMonth });
  } catch (err) {
    return res.status(400).json({ error: err.message });
  }
  const updated = await db.updateAgent(req.user.id, agent.id, {
    status: "inactive", deactivatedAt: new Date().toISOString(),
    prorationOwedCents: owed, prorationCreditCents: credit,
  });
  res.json({
    ...updated,
    proration: {
      daysActive, daysInMonth, owedDollars: owed / 100, creditDollars: credit / 100,
      note: "Proration is recorded as a credit; no automatic refund is issued. The operator applies any credit in the Stripe dashboard.",
    },
  });
});

app.post("/api/agents/:id/reactivate", requireCustomer, async (req, res) => {
  const agent = await db.getAgent(req.user.id, req.params.id);
  if (!agent) return res.status(404).json({ error: "Agent not found." });
  const updated = await db.updateAgent(req.user.id, agent.id, {
    status: "active", deactivatedAt: null, prorationOwedCents: null, prorationCreditCents: null,
  });
  res.json(updated);
});

app.delete("/api/agents/:id", requireCustomer, async (req, res) => {
  const agent = await db.getAgent(req.user.id, req.params.id);
  if (!agent) return res.status(404).json({ error: "Agent not found." });
  await db.deleteAgent(req.user.id, agent.id);
  res.json({ ok: true, removed: agent.id });
});

// --- leads ----------------------------------------------------------------
app.get("/api/leads", requireCustomer, async (req, res) => {
  res.json(await db.listLeads(req.user.id));
});

app.post("/api/leads", requireCustomer, async (req, res) => {
  const { name, phone, email, source } = req.body || {};
  if (!name) return res.status(400).json({ error: "Lead name is required." });
  res.status(201).json(await db.addLead(req.user.id, { name: String(name), phone, email, source }));
});

app.post("/api/leads/import", requireCustomer, async (req, res) => {
  // Free Import My Own Leads path: leads from ANY source work in the
  // dialer. Accepts an array of { name, phone, email } rows.
  const rows = Array.isArray(req.body.leads) ? req.body.leads : [];
  if (!rows.length) return res.status(400).json({ error: "Provide leads as an array." });
  const created = [];
  for (const row of rows) {
    if (row && row.name) created.push(await db.addLead(req.user.id, { name: String(row.name), phone: row.phone, email: row.email, source: row.source || "import" }));
  }
  res.status(201).json({ imported: created.length, leads: created });
});

// --- calls (real carrier calls) ---
app.get("/api/calls", requireCustomer, async (req, res) => {
  res.json({ demo: false, carrier: carrierStatus(), calls: await db.listCalls(req.user.id) });
});

app.post("/api/calls/incoming-demo", requireCustomer, (req, res) => {
  // Demo incoming-call pop-up payload (sample caller, not a real call).
  res.json({
    demo: true,
    caller: { name: "Sample Caller", phone: "Sample number", reason: "Sample inquiry", notes: "Demo pop-up only — no live call is connected." },
    actions: ["Answer", "End"],
  });
});

// Outbound call: real Telnyx call only when carrier env is configured;
// otherwise honest 503 carrier_unconfigured and nothing is placed.
app.post("/api/calls/outbound", requireCustomer, async (req, res) => {
  try {
    const { to, name, notes } = req.body || {};
    const callId = db.newId("call");
    const result = await carrier.createOutboundCall({
      to, customerId: req.user.id, callId,
      webhookUrl: PUBLIC_BASE_URL ? PUBLIC_BASE_URL + "/webhooks/telnyx" : undefined,
    });
    await db.logCall(req.user.id, { id: callId, direction: "outbound", to, name, notes, status: result.status || "initiated", carrierCallId: result.callControlId || result.id || null });
    res.status(201).json({ ...result, callId, name: name || null, notes: notes || null, demo: false });
  } catch (err) {
    res.status(err.statusCode || 400).json({ error: err.message, code: err.code || null, demoOnly: !carrier.carrierConfigured() });
  }
});

app.get("/api/calls/:callControlId/status", requireCustomer, async (req, res) => {
  try {
    res.json(await carrier.getCallStatus(req.params.callControlId));
  } catch (err) {
    res.status(err.statusCode || 400).json({ error: err.message, code: err.code || null });
  }
});

// Demo call completion: exercises the 45-second auto-build without a
// live carrier. Duration > 45s creates the lead page (idempotent).
app.post("/api/calls/demo-complete", requireCustomer, async (req, res) => {
  try {
    const body = req.body || {};
    const result = await leadpages.autoBuildLeadPage(db, {
      customerId: req.user.id,
      callId: body.callId || db.newId("democall"),
      name: body.name, phone: body.phone, email: body.email,
      notes: body.notes, outcome: body.outcome || "completed",
      durationSeconds: Number(body.durationSeconds), source: "demo_call",
    });
    res.status(result.created ? 201 : 200).json({ demo: true, ...result });
  } catch (err) {
    res.status(err.statusCode || 400).json({ error: err.message });
  }
});

app.get("/api/lead-pages", requireCustomer, async (req, res) => {
  res.json(await db.listLeadPages(req.user.id));
});

// --- AI replies (provider when key set, scripted fallback otherwise) ----
app.get("/api/ai/status", requireCustomer, (req, res) => res.json(ai.aiStatus()));
app.post("/api/ai/reply", requireCustomer, async (req, res) => {
  try {
    res.json(await ai.generateReply({ message: (req.body || {}).message, context: (req.body || {}).context }));
  } catch (err) {
    res.status(err.statusCode || 400).json({ error: err.message });
  }
});

app.post("/api/quality", requireCustomer, async (req,res)=>{ const b=req.body||{}; res.json(await ai.generateReply({message:"Score this call for quality 1-10 and give coaching notes: "+String(b.transcript||b.notes||"").slice(0,4000),context:"Quality scoring, coaching only"})); });
// --- owner console --------------------------------------------------------
function requireOwner(req, res, next) {
  if (!ownerEnabled) return res.status(503).json({ error: "Owner access is not enabled on this server (OWNER_EMAIL / OWNER_PASSWORD are not set)." });
  const userId = verifyCookie(parseCookies(req).vox_owner);
  if (userId !== "owner") return res.status(401).json({ error: "Owner login required." });
  next();
}

app.post("/api/owner/login", (req, res) => {
  if (!ownerEnabled) return res.status(503).json({ error: "Owner access is not enabled on this server." });
  const { email, password } = req.body || {};
  if (String(email).toLowerCase() !== OWNER_EMAIL.toLowerCase() || !verifyPassword(String(password || ""), OWNER_PASSWORD_HASH)) {
    return res.status(401).json({ error: "Email or password is incorrect." });
  }
  res.setHeader("Set-Cookie", `vox_owner=${encodeURIComponent(signCookie("owner"))}; HttpOnly; Path=/; SameSite=Lax`);
  res.json({ ok: true, owner: true });
});

app.get("/api/owner/summary", requireOwner, async (req, res) => {
  const customers = await db.listUsers();
  const orders = await db.allOrders();
  res.json({
    customers: customers.length,
    orders: orders.length,
    pendingOwner: orders.filter((o) => o.status === "pending_owner").length,
    billing: customers.map(c => ({ businessName: c.businessName, email: c.email, paidAgents: c.agentCount || 0, monthlyOwed: c.agentCount ? 129 + 112 * c.agentCount : 0 })),
    totalMonthlyOwed: customers.reduce((sum,c)=>sum+(c.agentCount?129+112*c.agentCount:0),0),
    carrier: carrierStatus(),
  });
});

app.get("/api/owner/customers", requireOwner, async (req, res) => res.json(await db.listUsers()));

app.get("/api/owner/orders", requireOwner, async (req, res) => {
  const orders = await db.allOrders();
  const customers = await db.listUsers();
  const byId = Object.fromEntries(customers.map((c) => [c.id, c.email]));
  res.json(orders.map((o) => ({ ...orderView(o), customerId: o.customerId, customerEmail: byId[o.customerId] || null })));
});

app.post("/api/owner/orders/:id/release", requireOwner, async (req, res) => {
  const order = await db.findOrderById(req.params.id);
  if (!order) return res.status(404).json({ error: "Order not found." });
  if (order.kind !== "lead_pool") return res.status(400).json({ error: "Only Lead Pool orders go through owner release." });
  if (!order.paid || order.status !== "pending_owner") {
    return res.status(400).json({ error: "This order cannot be released yet — it must be paid and awaiting owner review first." });
  }
  const now = new Date().toISOString();
  const released = await db.updateOrder(order.id, { status: "released", releasedAt: now, updatedAt: now });
  res.json(orderView(released));
});

// --- billing result pages --------------------------------------------------
app.get("/billing/success", (req, res) => {
  res.send("<h1>Payment received" + (billing.billingMode === "test" ? " (test mode)" : "") + "</h1><p>Thank you. Lead Pool orders wait for owner review before delivery — no scrub, no delivery.</p>");
});

app.get("/billing/cancel", (req, res) => {
  res.send("<h1>Checkout canceled</h1><p>No charge was made. You can return and try again.</p>");
});

// SPA fallback (after API + static).
app.get("*", (req, res) => {
  res.sendFile(path.join(__dirname, "public", "index.html"));
});

// --- daily visitor summary --------------------------------------------------
// One summary per 24h window when there were human visits. Last-summary
// time persists in settings (customer_id "system"), so restarts and free
// host sleep/wake cycles don't double-send; a startup catch-up covers
// windows that passed while the host slept.
const SUMMARY_INTERVAL_MS = 60 * 60 * 1000;
const SUMMARY_WINDOW_MS = 24 * 60 * 60 * 1000;

function topCounts(values, limit) {
  const counts = new Map();
  for (const v of values) counts.set(v, (counts.get(v) || 0) + 1);
  return [...counts.entries()].sort((a, b) => b[1] - a[1]).slice(0, limit);
}

async function maybeSendDailySummary() {
  try {
    const now = new Date();
    const last = await db.getSetting("system", "last_visit_summary_at", null);
    if (!last) {
      await db.setSetting("system", "last_visit_summary_at", now.toISOString());
      return;
    }
    if (now - new Date(last) < SUMMARY_WINDOW_MS) return;
    const visits = await db.visitsSince(last);
    const human = visits.filter((v) => !v.isBot);
    if (!human.length) {
      await db.setSetting("system", "last_visit_summary_at", now.toISOString());
      return;
    }
    const uniques = new Set(human.map((v) => v.ipHash).filter(Boolean)).size;
    const pages = topCounts(human.map((v) => v.path), 5);
    const referrers = topCounts(human.map((v) => v.referrer || "(direct)"), 5);
    const signups = await db.countUsersSince(last);
    const contacts = await db.countContactsSince(last);
    const lines = [
      "Vox visitor summary for the last 24 hours (since " + last + ").",
      "",
      "Page views: " + human.length,
      "Rough unique visitors: " + uniques,
      "New signups: " + signups,
      "Contact/demo requests: " + contacts,
      "",
      "Top pages:",
      ...pages.map(([p, n]) => "  " + p + " — " + n),
      "",
      "Top referrers:",
      ...referrers.map(([r, n]) => "  " + r + " — " + n),
    ];
    const sent = await sendAlertEmail("Vox: daily visitor summary — " + human.length + " views", lines.join("\n"));
    // Advance only on success (or a no-visit window above) so a failed
    // send retries next hour instead of losing the window.
    if (sent) await db.setSetting("system", "last_visit_summary_at", now.toISOString());
  } catch (err) {
    console.warn("[vox] Daily summary check failed: " + (err && err.message ? err.message : "unknown error"));
  }
}

async function main() {
  await db.init();
  maybeSendDailySummary();
  setInterval(maybeSendDailySummary, SUMMARY_INTERVAL_MS).unref();
  if (!billing.billingConfigured) {
    console.warn("[vox] Stripe is not configured (" + billing.billingStatus().reason + "). Billing endpoints answer 503 until BILLING_MODE-matching keys are set.");
  } else {
    console.log("[vox] Stripe billing mode: " + billing.billingMode + ".");
  }
  app.listen(PORT, () => {
    console.log(`[vox] Listening on port ${PORT} (db: ${db.dbKind()}, carrier: ${carrierStatus().configured ? "configured" : "deferred"})`);
  });
}

if (require.main === module) main();

module.exports = { app, hashPassword, verifyPassword };

app.post("/api/owner/kill-switch", requireOwner, async (req, res) => {
  const { email, on } = req.body || {};
  const user = await db.findUserByEmail(email);
  if (!user) return res.status(404).json({ error: "Customer not found." });
  await db.setSetting(user.id, "kill_switch", on?{at:new Date().toISOString()}:null);
  res.json({ ok: true, email, killSwitch: !!on });
});
