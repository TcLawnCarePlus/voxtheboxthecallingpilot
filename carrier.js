// VoxTheBoxTheCallingPilot — platform carrier (bundled model, Telnyx).
//
// Bundled calling: customers bring NO telephony account. Vox provides
// calling through ONE platform Telnyx account, cost included in the
// subscription. Ready-for-key: set TELNYX_API_KEY, TELNYX_CONNECTION_ID,
// TELNYX_FROM_NUMBER (PLATFORM_CARRIER_* aliases also accepted) and
// outbound calling turns on. Until then: honest unconfigured/demoOnly,
// no call is placed. Webhook signature verification (Ed25519) runs when
// TELNYX_PUBLIC_KEY is set.

const crypto = require("crypto");

function carrierConfig(env = process.env) {
  return {
    apiKey: env.TELNYX_API_KEY || env.PLATFORM_CARRIER_API_KEY || "",
    connectionId: env.TELNYX_CONNECTION_ID || env.PLATFORM_CARRIER_CONNECTION_ID || env.PLATFORM_CARRIER_ACCOUNT_ID || "",
    fromNumber: env.TELNYX_FROM_NUMBER || env.PLATFORM_CARRIER_FROM_NUMBER || "",
    publicKey: env.TELNYX_PUBLIC_KEY || env.PLATFORM_CARRIER_PUBLIC_KEY || "",
    apiBase: (env.TELNYX_API_BASE_URL || "https://api.telnyx.com/v2").replace(/\/$/, ""),
  };
}

function carrierConfigured(env = process.env) {
  const c = carrierConfig(env);
  return Boolean(c.apiKey && c.connectionId && c.fromNumber);
}

function carrierStatus(env = process.env) {
  const configured = carrierConfigured(env);
  return {
    model: "bundled",
    configured,
    carrier: configured ? "telnyx" : "deferred",
    callingIncluded: true,
    demoOnly: !configured,
    message: configured
      ? "Platform carrier (Telnyx) is configured. Calling is included in the subscription."
      : "Calling is included in the subscription. The platform carrier connection is not set up yet, so live calls are not placed from this build — everything shown is sample data.",
  };
}

function unconfiguredError() {
  return Object.assign(
    new Error("Carrier is not configured yet (TELNYX_API_KEY / TELNYX_CONNECTION_ID / TELNYX_FROM_NUMBER). No live call was placed."),
    { statusCode: 503, code: "carrier_unconfigured" }
  );
}

async function telnyxRequest(path, { method = "GET", body } = {}, fetchImpl = fetch, env = process.env) {
  const c = carrierConfig(env);
  if (!carrierConfigured(env)) throw unconfiguredError();
  const res = await fetchImpl(c.apiBase + path, {
    method,
    headers: { Authorization: "Bearer " + c.apiKey, "Content-Type": "application/json" },
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const detail = data && data.errors && data.errors[0] ? data.errors[0].detail || data.errors[0].title : "";
    throw Object.assign(new Error("Telnyx request failed (" + res.status + ")" + (detail ? ": " + detail : "")), { statusCode: 502 });
  }
  return data;
}

// Outbound call via Telnyx Call Control. clientState carries our
// customer/call ids through webhooks (base64 JSON, Telnyx convention).
async function createOutboundCall({ to, customerId, callId, webhookUrl }, fetchImpl = fetch, env = process.env) {
  const c = carrierConfig(env);
  if (!carrierConfigured(env)) throw unconfiguredError();
  if (!to) throw Object.assign(new Error("A destination number (to) is required."), { statusCode: 400 });
  const body = {
    connection_id: c.connectionId,
    to: String(to),
    from: c.fromNumber,
    client_state: Buffer.from(JSON.stringify({ customerId: customerId || null, callId: callId || null })).toString("base64"),
  };
  if (webhookUrl) body.webhook_url = webhookUrl;
  const data = await telnyxRequest("/calls", { method: "POST", body }, fetchImpl, env);
  const call = data.data || {};
  return { callControlId: call.call_control_id || null, callLegId: call.call_leg_id || null, status: "initiated", to: String(to), from: c.fromNumber };
}

async function getCallStatus(callControlId, fetchImpl = fetch, env = process.env) {
  if (!callControlId) throw Object.assign(new Error("callControlId is required."), { statusCode: 400 });
  const data = await telnyxRequest("/calls/" + encodeURIComponent(callControlId), {}, fetchImpl, env);
  return data.data || data;
}

// Telnyx signs `${timestamp}|${rawBody}` with Ed25519; headers are
// telnyx-signature-ed25519 (base64) and telnyx-timestamp. The public key
// from the Telnyx portal is base64 raw 32-byte Ed25519.
function verifyTelnyxWebhook(rawBody, signatureB64, timestamp, publicKeyB64) {
  if (!publicKeyB64) return { verified: false, reason: "no_public_key" };
  if (!signatureB64 || !timestamp) return { verified: false, reason: "missing_signature_headers" };
  try {
    const raw = Buffer.from(publicKeyB64, "base64");
    const der = Buffer.concat([Buffer.from("302a300506032b6570032100", "hex"), raw]);
    const key = crypto.createPublicKey({ key: der, format: "der", type: "spki" });
    const payload = Buffer.concat([Buffer.from(String(timestamp) + "|"), Buffer.isBuffer(rawBody) ? rawBody : Buffer.from(String(rawBody))]);
    const ok = crypto.verify(null, payload, key, Buffer.from(signatureB64, "base64"));
    return { verified: ok, reason: ok ? "ok" : "bad_signature" };
  } catch {
    return { verified: false, reason: "verify_error" };
  }
}

function decodeClientState(value) {
  try { return JSON.parse(Buffer.from(String(value || ""), "base64").toString("utf8")); } catch { return {}; }
}

// Normalize a Telnyx webhook event into the fields Vox needs.
function parseCallEvent(payload) {
  const data = (payload && payload.data) || {};
  const p = data.payload || {};
  const state = decodeClientState(p.client_state);
  let durationSeconds = null;
  if (Number.isFinite(Number(p.duration_seconds))) durationSeconds = Number(p.duration_seconds);
  else if (p.start_time && p.end_time) {
    const secs = Math.round((new Date(p.end_time) - new Date(p.start_time)) / 1000);
    if (Number.isFinite(secs) && secs >= 0) durationSeconds = secs;
  }
  return {
    eventType: data.event_type || null,
    callControlId: p.call_control_id || null,
    callLegId: p.call_leg_id || null,
    direction: p.direction || null,
    from: p.from || null,
    to: p.to || null,
    hangupCause: p.hangup_cause || null,
    durationSeconds,
    customerId: state.customerId || null,
    callId: state.callId || p.call_control_id || null,
    ended: /hangup|ended|completed/i.test(data.event_type || ""),
  };
}

async function answerInbound(callControlId, fetchImpl) {
  const cfg = carrierConfig(); if (!cfg.apiKey || !callControlId) return { ok:false };
  const doFetch = fetchImpl || fetch;
  const headers = { Authorization: "Bearer " + cfg.apiKey, "Content-Type": "application/json" };
  await doFetch("https://api.telnyx.com/v2/calls/" + callControlId + "/actions/answer", { method:"POST", headers, body:"{}" });
  await doFetch("https://api.telnyx.com/v2/calls/" + callControlId + "/actions/speak", { method:"POST", headers, body: JSON.stringify({ payload:"Thank you for calling. An agent will be with you shortly.", voice:"female", language:"en-US" }) });
  return { ok:true };
}
module.exports = { answerInbound,
  carrierConfig, carrierConfigured, carrierStatus,
  createOutboundCall, getCallStatus, verifyTelnyxWebhook, parseCallEvent,
};
