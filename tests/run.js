// Vox automated tests — no network, no real keys/charges/calls.
process.env.SQLITE_FILE = require("path").join(__dirname, "test-" + process.pid + ".sqlite");
delete process.env.DATABASE_URL;

const assert = require("assert");
const fs = require("fs");
const crypto = require("crypto");

let passed = 0;
async function t(name, fn) {
  await fn();
  passed++;
  console.log("ok - " + name);
}

(async () => {
  const billing = require("../billing");
  const carrier = require("../carrier");
  const ai = require("../ai");
  const leadpages = require("../leadpages");
  const db = require("../db");

  // --- billing mode gate ---
  await t("billing default test mode accepts test keys", () => {
    const c = billing.resolveBillingConfig({ STRIPE_SECRET_KEY: "sk_test_x", STRIPE_PUBLISHABLE_KEY: "pk_test_x" });
    assert.strictEqual(c.configured, true); assert.strictEqual(c.mode, "test");
  });
  await t("billing live keys refused in test mode", () => {
    const c = billing.resolveBillingConfig({ STRIPE_SECRET_KEY: "sk_live_x", STRIPE_PUBLISHABLE_KEY: "pk_live_x" });
    assert.strictEqual(c.configured, false); assert.strictEqual(c.reason, "key_mode_mismatch");
  });
  await t("billing BILLING_MODE=live accepts live keys", () => {
    const c = billing.resolveBillingConfig({ BILLING_MODE: "live", STRIPE_SECRET_KEY: "sk_live_x", STRIPE_PUBLISHABLE_KEY: "pk_live_x" });
    assert.strictEqual(c.configured, true); assert.strictEqual(c.mode, "live");
  });
  await t("billing test keys refused in live mode + invalid mode refused", () => {
    assert.strictEqual(billing.resolveBillingConfig({ BILLING_MODE: "live", STRIPE_SECRET_KEY: "sk_test_x" }).configured, false);
    assert.strictEqual(billing.resolveBillingConfig({ BILLING_MODE: "prod", STRIPE_SECRET_KEY: "sk_live_x" }).reason, "invalid_mode");
    assert.strictEqual(billing.resolveBillingConfig({}).reason, "missing_secret");
  });
  await t("pricing $129+$112, 5 agents $689, proration $56", () => {
    assert.strictEqual(billing.subscriptionTotal("monthly", 1), 241);
    assert.strictEqual(billing.subscriptionTotal("monthly", 5), 689);
    assert.strictEqual(billing.prorationOwedCents({ daysActive: 15, daysInMonth: 30 }), 5600);
  });

  // --- carrier unconfigured + Telnyx layer ---
  await t("carrier unconfigured is honest demoOnly", () => {
    const s = carrier.carrierStatus({});
    assert.strictEqual(s.configured, false); assert.strictEqual(s.demoOnly, true); assert.strictEqual(s.carrier, "deferred");
  });
  await t("carrier outbound refuses without key (no call placed)", async () => {
    await assert.rejects(() => carrier.createOutboundCall({ to: "+15550001111" }, async () => { throw new Error("must not fetch"); }, {}),
      (e) => e.code === "carrier_unconfigured" && e.statusCode === 503);
  });
  await t("carrier outbound builds Telnyx request when configured (mock fetch)", async () => {
    const env = { TELNYX_API_KEY: "KEY_test", TELNYX_CONNECTION_ID: "conn1", TELNYX_FROM_NUMBER: "+15550002222" };
    let seen = null;
    const mock = async (url, opts) => { seen = { url, opts }; return { ok: true, json: async () => ({ data: { call_control_id: "cc1", call_leg_id: "leg1" } }) }; };
    const r = await carrier.createOutboundCall({ to: "+15550001111", customerId: "cus1", callId: "call1" }, mock, env);
    assert.strictEqual(r.callControlId, "cc1");
    assert.ok(seen.url.endsWith("/calls"));
    const body = JSON.parse(seen.opts.body);
    assert.strictEqual(body.connection_id, "conn1"); assert.strictEqual(body.from, "+15550002222");
    assert.strictEqual(JSON.parse(Buffer.from(body.client_state, "base64").toString()).customerId, "cus1");
    assert.strictEqual(carrier.carrierStatus(env).carrier, "telnyx");
  });
  await t("telnyx webhook Ed25519 verification", () => {
    const { publicKey, privateKey } = crypto.generateKeyPairSync("ed25519");
    const der = publicKey.export({ type: "spki", format: "der" });
    const rawPub = der.subarray(der.length - 32).toString("base64");
    const body = Buffer.from(JSON.stringify({ data: { event_type: "call.hangup" } }));
    const ts = "1700000000";
    const sig = crypto.sign(null, Buffer.concat([Buffer.from(ts + "|"), body]), privateKey).toString("base64");
    assert.strictEqual(carrier.verifyTelnyxWebhook(body, sig, ts, rawPub).verified, true);
    assert.strictEqual(carrier.verifyTelnyxWebhook(body, sig, "1700000001", rawPub).verified, false);
  });
  await t("telnyx event parse: duration from start/end, client_state", () => {
    const ev = carrier.parseCallEvent({ data: { event_type: "call.hangup", payload: {
      call_control_id: "cc9", from: "+1", to: "+2", direction: "incoming",
      start_time: "2026-12-15T00:00:00Z", end_time: "2026-12-15T00:01:00Z",
      client_state: Buffer.from(JSON.stringify({ customerId: "cus9", callId: "call9" })).toString("base64"),
    } } });
    assert.strictEqual(ev.durationSeconds, 60); assert.strictEqual(ev.customerId, "cus9"); assert.strictEqual(ev.ended, true);
  });

  // --- AI fallback ---
  await t("ai unconfigured uses scripted fallback", async () => {
    assert.strictEqual(ai.aiStatus({}).configured, false);
    const r = await ai.generateReply({ message: "how much does it cost?" }, async () => { throw new Error("must not fetch"); }, {});
    assert.strictEqual(r.source, "scripted_fallback"); assert.ok(r.reply.includes("$129"));
  });
  await t("ai provider path (mock fetch) + error falls back", async () => {
    const env = { AI_API_KEY: "k", AI_MODEL: "m" };
    const ok = await ai.generateReply({ message: "hi" }, async () => ({ ok: true, json: async () => ({ choices: [{ message: { content: "Hello from provider" } }] }) }), env);
    assert.strictEqual(ok.source, "provider"); assert.strictEqual(ok.reply, "Hello from provider");
    const bad = await ai.generateReply({ message: "hi" }, async () => ({ ok: false, status: 500, json: async () => ({}) }), env);
    assert.strictEqual(bad.source, "scripted_fallback");
  });

  // --- 45s auto-build + lead import (sqlite) ---
  await db.init();
  const user = await db.createUser({ businessName: "Test Co", email: "test@example.com", passwordHash: "x" });
  await t("44s call: no lead page", async () => {
    const r = await leadpages.autoBuildLeadPage(db, { customerId: user.id, callId: "c44", name: "A", durationSeconds: 44 });
    assert.strictEqual(r.leadPage, null); assert.strictEqual(r.reason, "under_threshold");
  });
  await t("45s exactly: no lead page (over 45 required)", async () => {
    const r = await leadpages.autoBuildLeadPage(db, { customerId: user.id, callId: "c45", name: "A", durationSeconds: 45 });
    assert.strictEqual(r.leadPage, null);
  });
  await t("46s call: lead page built with call info", async () => {
    const r = await leadpages.autoBuildLeadPage(db, { customerId: user.id, callId: "c46", name: "Jane", phone: "+1555", notes: "wants quote", outcome: "interested", durationSeconds: 46 });
    assert.strictEqual(r.created, true); assert.strictEqual(r.leadPage.name, "Jane"); assert.strictEqual(r.leadPage.durationSeconds, 46);
  });
  await t("duplicate call end: idempotent, still one page", async () => {
    const r = await leadpages.autoBuildLeadPage(db, { customerId: user.id, callId: "c46", name: "Jane", durationSeconds: 90 });
    assert.strictEqual(r.created, false);
    const pages = await db.listLeadPages(user.id);
    assert.strictEqual(pages.length, 1);
  });
  await t("lead import lands in dialer list", async () => {
    await db.addLead(user.id, { name: "Imported One", phone: "+15550003333", source: "import" });
    await db.addLead(user.id, { name: "Imported Two", source: "import" });
    const leads = await db.listLeads(user.id);
    assert.strictEqual(leads.length, 2);
    assert.ok(leads.some((l) => l.name === "Imported One" && l.phone === "+15550003333"));
  });

  await t("SEO landing pages, sitemap, pricing truth", () => {
    const slugs = ["ai-contact-center-software","call-center-dialer-software","contact-center-software-calling-included","five9-alternative","missed-calls-costing-business","remote-mobile-call-center-software","call-center-software-small-business","bpo-contact-center-software","insurance-solar-sales-dialer-software"];
    const sitemap = fs.readFileSync("public/sitemap.xml", "utf8");
    for (const slug of slugs) {
      const page = fs.readFileSync("public/" + slug + ".html", "utf8");
      assert.ok(page.includes("$49") && page.includes("$56") && page.includes("$129") && page.includes("$112"));
      assert.ok(!page.toLowerCase().includes("lives on your phone"));
      assert.ok(sitemap.includes("https://voxtheboxthecallingpilot.com/" + slug + ".html"));
    }
    const home = fs.readFileSync("public/index.html", "utf8");
    assert.ok(home.includes("AI contact center software with a CRM web dialer"));
    assert.ok(home.includes("/five9-alternative.html"));
  });

  fs.unlinkSync(process.env.SQLITE_FILE);
  console.log("\n" + passed + " tests passed");
})().catch((e) => { console.error(e); process.exit(1); });
