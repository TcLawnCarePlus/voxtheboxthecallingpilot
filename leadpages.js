// VoxTheBoxTheCallingPilot — 45-second auto-build lead pages.
//
// Ron's rule (Nov 12, 2026): a call that runs over 45 seconds
// auto-starts building a lead page from the call info. Idempotent per
// (customer, call): webhook retries / duplicate end events never create
// a second page for the same call.

const AUTO_BUILD_THRESHOLD_SECONDS = 45;

function shouldAutoBuild(durationSeconds) {
  return Number.isFinite(Number(durationSeconds)) && Number(durationSeconds) > AUTO_BUILD_THRESHOLD_SECONDS;
}

// store: { createLeadPageIdempotent(customerId, fields) -> {leadPage, created} }
async function autoBuildLeadPage(store, { customerId, callId, name, phone, email, notes, outcome, durationSeconds, source }) {
  if (!customerId || !callId) {
    return { leadPage: null, created: false, reason: "missing_customer_or_call" };
  }
  if (!shouldAutoBuild(durationSeconds)) {
    return { leadPage: null, created: false, reason: "under_threshold", thresholdSeconds: AUTO_BUILD_THRESHOLD_SECONDS };
  }
  const { leadPage, created } = await store.createLeadPageIdempotent(customerId, {
    callId: String(callId),
    name: name ? String(name).slice(0, 200) : null,
    phone: phone ? String(phone).slice(0, 50) : null,
    email: email ? String(email).slice(0, 200) : null,
    notes: notes ? String(notes).slice(0, 2000) : null,
    outcome: outcome ? String(outcome).slice(0, 200) : null,
    durationSeconds: Math.round(Number(durationSeconds)),
    source: source || "call_auto_build",
  });
  return { leadPage, created, reason: created ? "created" : "already_exists" };
}

module.exports = { AUTO_BUILD_THRESHOLD_SECONDS, shouldAutoBuild, autoBuildLeadPage };
