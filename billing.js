// VoxTheBoxTheCallingPilot — Stripe billing (mode-gated test/live).
//
// Subscription Checkout, Lead Pool Checkout, and the Stripe webhook for
// the bundled-model build. Pricing and standing rules match the settled
// product rules (Oct 26, 2026):
//   - Subscription: $129/month base + $112/agent/month, calling bundled
//     in. Yearly base $1,290/year (10 x $129, two months free).
//     Yearly per-agent $1,025/year. The agent count at checkout is the
//     billing record.
//   - Lead Pool: one-time prices by category and size (table below).
//     A successful payment NEVER auto-delivers a Lead Pool order: the
//     order moves to "pending_owner" ("awaiting owner review") and only
//     the platform owner releases it. No scrub, no delivery.
//   - Deactivation proration: a deactivated seat owes $112 / days in
//     month x days active. This module computes that amount (and the
//     matching credit for prepaid days) and records it; it does not issue
//     Stripe refunds or credits automatically.
//   - Payout destination is NEVER in code. Money goes wherever the
//     operator configures inside their own Stripe dashboard — never put
//     bank, routing, or account numbers in this file.
//
// MODE GATE: BILLING_MODE=test (default) accepts only sk_test_/pk_test_.
// BILLING_MODE=live accepts only sk_live_/pk_live_. Any mismatch refuses
// billing with a clear log — flipping to live is an explicit env change
// by the operator, never just pasting a live key.

const SUBSCRIPTION_PRICES = {
  monthly: { base: 129, perAgent: 112 },
  yearly: { base: 1290, perAgent: 1025 },
};

const LEAD_POOL_SIZES = [1000, 2500, 5000, 10000, 20000, 40000, 60000, 100000];

const LEAD_POOL_PRICES = {
  "Home Improvement": [500, 1100, 1900, 3200, 5000, 8000, 9000, 10000],
  Insurance: [600, 1300, 2200, 3600, 6000, 9500, 10800, 12000],
  Solar: [700, 1500, 2600, 4400, 7000, 11200, 12600, 14000],
  "Real Estate": [800, 1700, 2800, 4800, 8000, 12800, 14400, 16000],
  Auto: [400, 900, 1500, 2400, 4000, 6400, 7200, 8000],
  Healthcare: [600, 1300, 2200, 3600, 6000, 9500, 10800, 12000],
  Legal: [1000, 2200, 3800, 6400, 10000, 16000, 18000, 20000],
  "Electric Suppliers": [650, 1400, 2400, 4100, 6500, 10400, 11700, 13000],
  "Natural Gas Suppliers": [550, 1200, 2000, 3500, 5500, 8800, 9900, 11000],
};

const MAX_AGENTS_PER_CHECKOUT = 500;

function subscriptionTotal(billingPeriod, agentCount) {
  const price = SUBSCRIPTION_PRICES[billingPeriod];
  if (!price) throw Object.assign(new Error("Unknown billing period: " + billingPeriod), { statusCode: 400 });
  if (!Number.isInteger(agentCount) || agentCount < 1 || agentCount > MAX_AGENTS_PER_CHECKOUT) {
    throw Object.assign(new Error("Agent count must be a whole number between 1 and " + MAX_AGENTS_PER_CHECKOUT + "."), { statusCode: 400 });
  }
  return price.base + price.perAgent * agentCount;
}

function leadPoolPrice(category, size) {
  const table = LEAD_POOL_PRICES[category];
  if (!table) throw Object.assign(new Error("Unknown Lead Pool category: " + category), { statusCode: 400 });
  const idx = LEAD_POOL_SIZES.indexOf(size);
  if (idx === -1) {
    throw Object.assign(new Error("Unknown Lead Pool size: " + size + " (sizes: " + LEAD_POOL_SIZES.join(", ") + ")."), { statusCode: 400 });
  }
  return table[idx];
}

// Settled proration rule. Returns whole cents, rounded to nearest cent.
function prorationOwedCents({ daysActive, daysInMonth }) {
  if (!Number.isInteger(daysActive) || !Number.isInteger(daysInMonth) || daysInMonth < 28 || daysInMonth > 31) {
    throw new Error("Proration needs whole days and a 28-31 day month.");
  }
  const active = Math.max(0, Math.min(daysActive, daysInMonth));
  return Math.round((11200 * active) / daysInMonth);
}

function prorationCreditCents({ daysActive, daysInMonth }) {
  return 11200 - prorationOwedCents({ daysActive, daysInMonth });
}

// --- Stripe client: explicit mode gate ----------------------------------
function resolveBillingConfig(env) {
  const mode = String(env.BILLING_MODE || "test").toLowerCase();
  const secret = env.STRIPE_SECRET_KEY || "";
  const publishable = env.STRIPE_PUBLISHABLE_KEY || "";
  const webhookSecret = env.STRIPE_WEBHOOK_SECRET || "";
  if (mode !== "test" && mode !== "live") {
    return { mode, configured: false, reason: "invalid_mode", secret, publishable, webhookSecret,
      message: "BILLING_MODE must be 'test' or 'live' (got an unsupported value). Billing is disabled." };
  }
  if (!secret) {
    return { mode, configured: false, reason: "missing_secret", secret, publishable, webhookSecret,
      message: "STRIPE_SECRET_KEY is not set. Billing is disabled until " + mode + "-mode keys are set." };
  }
  const wantSecret = mode === "live" ? "sk_live_" : "sk_test_";
  const wantPublishable = mode === "live" ? "pk_live_" : "pk_test_";
  if (!secret.startsWith(wantSecret) || (publishable && !publishable.startsWith(wantPublishable))) {
    return { mode, configured: false, reason: "key_mode_mismatch", secret, publishable, webhookSecret,
      message: "Stripe key/mode mismatch: BILLING_MODE=" + mode + " requires " + wantSecret + " / " + wantPublishable +
        " keys, but the configured keys are a different type. Billing is disabled; no charge can be created." };
  }
  return { mode, configured: true, reason: "ok", secret, publishable, webhookSecret,
    message: "Stripe " + mode + " mode is configured." };
}

const billingConfig = resolveBillingConfig(process.env);
const BILLING_MODE = billingConfig.mode;
const STRIPE_SECRET_KEY = billingConfig.secret;
const STRIPE_PUBLISHABLE_KEY = billingConfig.publishable;
const STRIPE_WEBHOOK_SECRET = billingConfig.webhookSecret;

let stripeSdk = null;
let stripeSdkMissing = false;
try {
  stripeSdk = require("stripe");
} catch {
  stripeSdkMissing = true;
}

const stripeHasLiveKey =
  STRIPE_SECRET_KEY.startsWith("sk_live_") || STRIPE_PUBLISHABLE_KEY.startsWith("pk_live_");

let stripe = null;
if (!stripeSdkMissing && billingConfig.configured) {
  stripe = stripeSdk(STRIPE_SECRET_KEY);
}
if (!billingConfig.configured && billingConfig.reason !== "missing_secret") {
  console.warn("[vox] " + billingConfig.message);
}

const billingConfigured = Boolean(stripe);
const billingMode = billingConfigured ? BILLING_MODE : "not_configured";
const webhookConfigured = Boolean(stripe && STRIPE_WEBHOOK_SECRET);

function billingStatus() {
  return { configured: billingConfigured, mode: billingMode, requestedMode: BILLING_MODE,
    webhookConfigured, reason: billingConfigured ? "ok" : billingConfig.reason };
}

function billingNotConfiguredMessage() {
  if (stripeSdkMissing) return "Stripe payments are not set up on this server yet: the Stripe SDK is not installed (run `npm install`).";
  return "Stripe payments are not set up on this server yet: " + billingConfig.message;
}

function checkoutBaseUrl(publicBaseUrl, port) {
  if (publicBaseUrl) return publicBaseUrl;
  return "http://localhost:" + port;
}

async function createSubscriptionCheckout({ customer, billingPeriod, agentCount, baseUrl, createOrder, trialRun }) {
  if (!billingConfigured) throw Object.assign(new Error(billingNotConfiguredMessage()), { statusCode: 503 });
  const totalCents = subscriptionTotal(billingPeriod, agentCount) * 100;
  const price = SUBSCRIPTION_PRICES[billingPeriod];
  const interval = billingPeriod === "yearly" ? "year" : "month";
  const session = await stripe.checkout.sessions.create({
    mode: "subscription",
    customer_email: customer.email,
    line_items: [
      ...(trialRun ? [{ price_data: { currency: "usd", product_data: { name: "VoxTheCallingPilot 3-day test run" }, unit_amount: 4900 + 5600 * Number(agentCount) }, quantity: 1 }] : []),
      { price_data: { currency: "usd", product_data: { name: "VoxTheCallingPilot platform subscription" }, recurring: { interval }, unit_amount: price.base * 100 }, quantity: 1 },
      { price_data: { currency: "usd", product_data: { name: "VoxTheCallingPilot agent seat" }, recurring: { interval }, unit_amount: price.perAgent * 100 }, quantity: agentCount },
    ],
    ...(trialRun ? { subscription_data: { trial_period_days: 3 } } : {}),
    success_url: baseUrl + "/billing/success?session_id={CHECKOUT_SESSION_ID}",
    cancel_url: baseUrl + "/billing/cancel",
    metadata: { kind: "subscription", customerId: customer.id, billingPeriod, agentCount: String(agentCount), trialRun: trialRun ? "49_3day" : "none" },
  });
  const order = await createOrder({ customerId: customer.id, kind: "subscription", details: { billingPeriod, agentCount, amountCents: totalCents, trialRun: Boolean(trialRun), trialAmountCents: trialRun ? 4900 + 5600 * Number(agentCount) : 0 } });
  return { order, checkoutUrl: session.url, sessionId: session.id };
}

async function createLeadPoolCheckout({ customer, category, size, baseUrl, createOrder }) {
  if (!billingConfigured) throw Object.assign(new Error(billingNotConfiguredMessage()), { statusCode: 503 });
  const amountCents = leadPoolPrice(category, size) * 100;
  const session = await stripe.checkout.sessions.create({
    mode: "payment",
    customer_email: customer.email,
    line_items: [
      { price_data: { currency: "usd", product_data: { name: "VoxTheCallingPilot Lead Pool — " + category + " (" + size.toLocaleString("en-US") + " leads)" }, unit_amount: amountCents }, quantity: 1 },
    ],
    success_url: baseUrl + "/billing/success?session_id={CHECKOUT_SESSION_ID}",
    cancel_url: baseUrl + "/billing/cancel",
    metadata: { kind: "lead_pool", customerId: customer.id, category, size: String(size) },
  });
  const order = await createOrder({ customerId: customer.id, kind: "lead_pool", details: { category, size, amountCents } });
  return { order, checkoutUrl: session.url, sessionId: session.id };
}

function verifyStripeWebhook(rawBody, signatureHeader) {
  if (!webhookConfigured) throw Object.assign(new Error(billingNotConfiguredMessage()), { statusCode: 503 });
  if (!signatureHeader) throw Object.assign(new Error("Missing Stripe signature header."), { statusCode: 400 });
  try {
    return stripe.webhooks.constructEvent(rawBody, signatureHeader, STRIPE_WEBHOOK_SECRET);
  } catch {
    throw Object.assign(new Error("Invalid Stripe webhook signature."), { statusCode: 400 });
  }
}

// Pure order-state transition for a completed checkout. Takes the order
// store functions so this module stays free of storage details. A paid
// Lead Pool order NEVER jumps straight to released.
async function applyCheckoutCompleted(event, { findOrderBySessionId, updateOrder }) {
  const session = event.data && event.data.object ? event.data.object : {};
  const order = session.id ? await findOrderBySessionId(session.id) : null;
  if (!order) return { order: null, customerId: null, subscriptionChange: null };
  if (order.paid) return { order, customerId: order.customerId, subscriptionChange: null };

  const now = new Date().toISOString();
  const patch = { paid: true, paidAt: now, updatedAt: now };
  if (session.subscription) patch.stripeSubscriptionId = session.subscription;
  let subscriptionChange = null;
  if (order.kind === "lead_pool") {
    patch.status = "pending_owner";
  } else if (order.kind === "subscription") {
    patch.status = "released";
    subscriptionChange = {
      status: "active",
      billingPeriod: order.details.billingPeriod,
      agentCount: order.details.agentCount,
      stripeSubscriptionId: patch.stripeSubscriptionId || order.stripeSubscriptionId || null,
      stripeCustomerId: typeof session.customer === "string" ? session.customer : null,
      updatedAt: now,
    };
  }
  const updated = await updateOrder(order.id, patch);
  return { order: updated, customerId: order.customerId, subscriptionChange };
}

function applySubscriptionEvent(event) {
  const sub = event.data && event.data.object ? event.data.object : {};
  const type = event.type || "";
  if (type === "customer.subscription.deleted") return { status: "canceled", stripeSubscriptionId: sub.id || null };
  if (type === "customer.subscription.updated") return { status: sub.status || "active", stripeSubscriptionId: sub.id || null };
  return null;
}

module.exports = {
  SUBSCRIPTION_PRICES, LEAD_POOL_SIZES, LEAD_POOL_PRICES, MAX_AGENTS_PER_CHECKOUT,
  subscriptionTotal, leadPoolPrice, prorationOwedCents, prorationCreditCents,
  billingConfigured, billingMode, BILLING_MODE, billingStatus, resolveBillingConfig,
  webhookConfigured, stripeHasLiveKey, stripeSdkMissing,
  billingNotConfiguredMessage, checkoutBaseUrl,
  createSubscriptionCheckout, createLeadPoolCheckout,
  verifyStripeWebhook, applyCheckoutCompleted, applySubscriptionEvent,
};
