// VoxTheBoxTheCallingPilot — AI provider wiring (ready-for-key).
//
// OpenAI-compatible chat completions. Set AI_API_KEY + AI_MODEL
// (AI_BASE_URL optional, defaults to OpenAI; AI_PROVIDER_API_KEY /
// AI_API_BASE_URL aliases accepted). When unset or on provider error,
// deterministic scripted fallback replies keep the product honest and
// working — never fake a live AI answer.

function aiConfig(env = process.env) {
  return {
    apiKey: env.AI_API_KEY || env.AI_PROVIDER_API_KEY || "",
    model: env.AI_MODEL || "",
    baseUrl: (env.AI_BASE_URL || env.AI_API_BASE_URL || "https://api.openai.com/v1").replace(/\/$/, ""),
  };
}

function aiConfigured(env = process.env) {
  const c = aiConfig(env);
  return Boolean(c.apiKey && c.model);
}

function aiStatus(env = process.env) {
  return { configured: aiConfigured(env), fallback: aiConfigured(env) ? "provider" : "scripted" };
}

function scriptedReply(message) {
  const text = String(message || "").toLowerCase();
  if (/price|cost|how much/.test(text)) {
    return "Vox is $129/month base plus $112/agent/month, and calling is included in the subscription. Yearly is $1,290 base plus $1,025/agent/year.";
  }
  if (/lead/.test(text)) {
    return "You can import your own leads free, and customers can buy leads anywhere including from us but wherever they buy them those leads will work in the dialer.";
  }
  if (/call|dial/.test(text)) {
    return "Calling is included — Vox provides it through its platform carrier, so you don't need your own telephony account. Every call, cleared for takeoff.";
  }
  if (/hello|hi\b|hey/.test(text)) {
    return "Hello! Thanks for calling. How can I help you today?";
  }
  return "Thanks for reaching out — I've noted that and a team member will follow up. If you never miss a call, you never miss a customer.";
}

async function generateReply({ message, context } = {}, fetchImpl = fetch, env = process.env) {
  if (!message) throw Object.assign(new Error("A message is required."), { statusCode: 400 });
  if (!aiConfigured(env)) {
    return { reply: scriptedReply(message), source: "scripted_fallback", configured: false };
  }
  const c = aiConfig(env);
  try {
    const res = await fetchImpl(c.baseUrl + "/chat/completions", {
      method: "POST",
      headers: { Authorization: "Bearer " + c.apiKey, "Content-Type": "application/json" },
      body: JSON.stringify({
        model: c.model,
        messages: [
          { role: "system", content: "You are the VoxTheBoxTheCallingPilot AI assistant for an AI contact center. Be brief, helpful, and accurate. Pricing: $129/month base + $112/agent/month, calling included." + (context ? " Context: " + String(context).slice(0, 1000) : "") },
          { role: "user", content: String(message).slice(0, 4000) },
        ],
      }),
    });
    const data = await res.json().catch(() => ({}));
    const reply = data && data.choices && data.choices[0] && data.choices[0].message && data.choices[0].message.content;
    if (!res.ok || !reply) throw new Error("provider_error_" + res.status);
    return { reply: String(reply).trim(), source: "provider", configured: true };
  } catch (err) {
    console.warn("[vox] AI provider failed (" + (err && err.message) + "); using scripted fallback.");
    return { reply: scriptedReply(message), source: "scripted_fallback", configured: true };
  }
}

module.exports = { aiConfig, aiConfigured, aiStatus, scriptedReply, generateReply };
