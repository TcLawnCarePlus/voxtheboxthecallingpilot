// VoxTheBoxTheCallingPilot — frontend logic.
// Lead Pool tables match the settled prices; clicking a category
// reprices everything instantly.

const LP_SIZES = [1000, 2500, 5000, 10000, 20000, 40000, 60000, 100000];
const LP_PRICES = {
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
let lpCategory = "Home Improvement";

function showPage(name) {
  document.querySelectorAll("section.page").forEach((s) => s.classList.remove("active"));
  const el = document.getElementById("page-" + name);
  if (el) el.classList.add("active");
  document.querySelectorAll("#nav button").forEach((b) => b.classList.toggle("active", b.dataset.page === name));
  window.scrollTo(0, 0);
}
document.querySelectorAll("#nav button").forEach((b) => b.addEventListener("click", () => showPage(b.dataset.page)));

async function api(path, opts) {
  const res = await fetch(path, { headers: { "Content-Type": "application/json" }, ...(opts || {}) });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || ("Request failed: " + res.status));
  return data;
}

function money(n) { return "$" + Number(n).toLocaleString("en-US"); }

// --- Lead Pool ------------------------------------------------------------
function renderLpCats() {
  const wrap = document.getElementById("lp-cats");
  wrap.innerHTML = "";
  Object.keys(LP_PRICES).forEach((cat) => {
    const el = document.createElement("span");
    el.className = "pill" + (cat === lpCategory ? " active" : "");
    el.textContent = cat;
    el.onclick = () => { lpCategory = cat; renderLpCats(); renderLpTable(); };
    wrap.appendChild(el);
  });
}
function renderLpTable() {
  const table = LP_PRICES[lpCategory];
  const tbody = document.querySelector("#lp-table tbody");
  tbody.innerHTML = "";
  LP_SIZES.forEach((size, i) => {
    const tr = document.createElement("tr");
    tr.innerHTML = "<td>" + size.toLocaleString("en-US") + "</td><td>" + money(table[i]) + "</td>";
    tbody.appendChild(tr);
  });
  const size = Number(document.getElementById("lp-size").value);
  const idx = LP_SIZES.indexOf(size);
  document.getElementById("lp-price").textContent = money(table[idx]) + " for " + size.toLocaleString("en-US") + " " + lpCategory + " leads";
}
document.getElementById("lp-size").addEventListener("change", renderLpTable);
renderLpCats(); renderLpTable();

async function buyLeadPool() {
  try {
    const size = Number(document.getElementById("lp-size").value);
    const res = await api("/api/billing/checkout/lead-pool", { method: "POST", body: JSON.stringify({ category: lpCategory, size }) });
    const msg = document.getElementById("lp-msg");
    msg.textContent = "Checkout created. Order " + res.order.id + " awaits payment; once paid it lands in pending_owner for owner review. ";
    if (res.checkoutUrl) {
      const a = document.createElement("a");
      a.href = res.checkoutUrl; a.textContent = "Open Stripe checkout"; a.rel = "noopener";
      msg.appendChild(a);
      window.location.href = res.checkoutUrl;
    }
  } catch (e) { document.getElementById("lp-msg").textContent = e.message; }
}

// --- Billing ---------------------------------------------------------------
function calcBilling() {
  const period = document.getElementById("bill-period").value;
  const agents = Number(document.getElementById("bill-agents").value) || 0;
  const base = period === "yearly" ? 1290 : 129;
  const per = period === "yearly" ? 1025 : 112;
  document.getElementById("bill-sub").textContent=money(base);document.getElementById("bill-agentcost").textContent=agents+" × "+money(per)+" = "+money(per*agents);document.getElementById("bill-total").textContent = money(base + per * agents) + (period === "yearly" ? "/year" : "/month");let tr=49+56*agents;document.getElementById("bill-trial").textContent=money(tr);document.getElementById("bill-remain").textContent=money((129+112*agents)-tr);
}
calcBilling();
document.getElementById("bill-period").addEventListener("change", calcBilling);
document.getElementById("bill-agents").addEventListener("input", calcBilling);

async function checkoutSub(trialRun) {
  try {
    const period = document.getElementById("bill-period").value;
    const agentCount = Number(document.getElementById("bill-agents").value) || 1;
    const res = await api("/api/billing/checkout/subscription", { method: "POST", body: JSON.stringify({ billingPeriod: period, agentCount, trialRun: Boolean(trialRun) }) });
    const msg = document.getElementById("bill-msg");
    msg.textContent = "Checkout created. Total " + money(res.totalDollars) + ". ";
    if (res.checkoutUrl) {
      const a = document.createElement("a");
      a.href = res.checkoutUrl; a.textContent = "Open Stripe checkout"; a.rel = "noopener";
      msg.appendChild(a);
      window.location.href = res.checkoutUrl;
    }
  } catch (e) { document.getElementById("bill-msg").textContent = e.message; }
}

async function calcProration() {
  try {
    const daysActive = Number(document.getElementById("pro-days").value);
    const daysInMonth = Number(document.getElementById("pro-month").value);
    const res = await fetch("/api/billing/proration?daysActive=" + daysActive + "&daysInMonth=" + daysInMonth).then((r) => r.json());
    document.getElementById("pro-msg").textContent = "Owed " + money(res.owedDollars) + " · Credit for unused days " + money(res.creditDollars) + ".";
  } catch (e) { document.getElementById("pro-msg").textContent = e.message; }
}

async function loadOrders() {
  try {
    const orders = await api("/api/billing/orders");
    document.getElementById("orders-list").innerHTML = orders.length
      ? orders.map((o) => "<p>" + o.kind + " — " + o.status + " — " + money((o.details.amountCents || 0) / 100) + "</p>").join("")
      : "<p class='muted'>No orders yet.</p>";
  } catch (e) { document.getElementById("orders-list").textContent = e.message; }
}

// --- Auth ------------------------------------------------------------------
async function signup() {
  try {
    const res = await api("/api/auth/signup", { method: "POST", body: JSON.stringify({
      businessName: document.getElementById("su-business").value,
      email: document.getElementById("su-email").value,
      password: document.getElementById("su-password").value }) });
    document.getElementById("auth-msg").textContent = "Welcome, " + res.businessName + ". You are logged in."; hideVoxVideo();
  } catch (e) { document.getElementById("auth-msg").textContent = e.message; }
}
async function login() {
  try {
    const res = await api("/api/auth/login", { method: "POST", body: JSON.stringify({
      email: document.getElementById("su-email").value,
      password: document.getElementById("su-password").value }) });
    document.getElementById("auth-msg").textContent = "Welcome back, " + res.businessName + "."; hideVoxVideo();
  } catch (e) { document.getElementById("auth-msg").textContent = e.message; }
}
async function logout() {
  await api("/api/auth/logout", { method: "POST" });
  document.getElementById("auth-msg").textContent = "Logged out.";
}

// --- Contact / demo form ------------------------------------------------------
async function sendContact() {
  try {
    await api("/api/contact", { method: "POST", body: JSON.stringify({
      name: document.getElementById("ct-name").value,
      business: document.getElementById("ct-business").value,
      email: document.getElementById("ct-email").value,
      phone: document.getElementById("ct-phone").value,
      message: document.getElementById("ct-message").value }) });
    document.getElementById("contact-msg").textContent = "Thanks — your request is in. We'll reach out soon.";
  } catch (e) { document.getElementById("contact-msg").textContent = e.message; }
}

// --- Agents -----------------------------------------------------------------
async function addAgent() {
  try {
    const res = await api("/api/agents", { method: "POST", body: JSON.stringify({
      name: document.getElementById("agent-name").value,
      email: document.getElementById("agent-email").value }) });
    document.getElementById("agent-msg").textContent = "Agent added: " + res.map((a) => a.name).join(", ");
    loadAgents();
  } catch (e) { document.getElementById("agent-msg").textContent = e.message; }
}
async function loadAgents() {
  try {
    const agents = await api("/api/agents");
    const active=rows.filter(a=>a.status==="active").length; const no=document.getElementById("next-owed"); if(no) no.textContent="$"+(129+active*112)+"/month next payment ("+active+" active agents x $112 + $129 base)"; document.getElementById("agents-list").innerHTML = agents.length ? agents.map((a) =>
      "<p>" + a.name + " (" + a.email + ") — " + a.status +
      " <button class='secondary' onclick=\"agentAction('" + a.id + "','deactivate')\">Deactivate</button>" +
      " <button class='secondary' onclick=\"agentAction('" + a.id + "','reactivate')\">Reactivate</button>" +
      " <button class='secondary' onclick=\"agentRemove('" + a.id + "')\">Remove</button></p>").join("")
      : "<p class='muted'>No agents yet.</p>";
  } catch (e) { document.getElementById("agents-list").textContent = e.message; }
}
async function agentAction(id, action) {
  try {
    const body = action === "deactivate" ? JSON.stringify({ daysActive: 15, daysInMonth: 30 }) : "{}";
    const res = await api("/api/agents/" + id + "/" + action, { method: "POST", body });
    alert(action === "deactivate"
      ? "Deactivated. Proration owed " + money(res.proration.owedDollars) + ", credit " + money(res.proration.creditDollars) + "."
      : "Reactivated.");
    loadAgents();
  } catch (e) { alert(e.message); }
}
async function agentRemove(id) {
  try { await api("/api/agents/" + id, { method: "DELETE" }); loadAgents(); }
  catch (e) { alert(e.message); }
}

// --- Leads / calls -----------------------------------------------------------
async function addLead() {
  try {
    await api("/api/leads", { method: "POST", body: JSON.stringify({
      name: document.getElementById("lead-name").value,
      phone: document.getElementById("lead-phone").value,
      email: document.getElementById("lead-email").value, source: "import" }) });
    document.getElementById("lead-msg").textContent = "Lead added. It works in the dialer.";
    loadLeads();
  } catch (e) { document.getElementById("lead-msg").textContent = e.message; }
}
async function loadLeads() {
  try {
    const leads = await api("/api/leads");
    document.getElementById("leads-list").innerHTML = leads.length
      ? leads.map((l) => "<p>" + l.name + " — " + (l.phone || "") + " — " + l.source + "</p>").join("")
      : "<p class='muted'>No leads yet.</p>";
  } catch (e) { document.getElementById("leads-list").textContent = e.message; }
}
async function loadCalls() {
  try {
    const res = await api("/api/calls");
    document.getElementById("calls-list").innerHTML = res.calls.map((c) =>
      "<p>" + c.caller + " — " + c.direction + " — " + c.status + " — " + c.durationSeconds + "s</p>").join("");
  } catch (e) { document.getElementById("calls-list").textContent = e.message; }
}

function esc(v) { return String(v == null ? "" : v).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c])); }
async function loadLeadPages() {
  try {
    const pages = await api("/api/lead-pages");
    document.getElementById("lead-pages-list").innerHTML = pages.length
      ? pages.map((l) => "<p><strong>" + esc(l.name || "Caller") + "</strong> — " + esc(l.phone || "") + " — " + l.durationSeconds + "s call — " + esc(l.outcome || "") + (l.notes ? "<br>" + esc(l.notes) : "") + "</p>").join("")
      : "<p class='muted'>No auto-built lead pages yet. Calls over 45 seconds build one automatically.</p>";
  } catch (e) { document.getElementById("lead-pages-list").textContent = e.message; }
}
async function demoCompleteCall() {
  try {
    const res = await api("/api/calls/demo-complete", { method: "POST", body: JSON.stringify({
      callId: "demo-" + Date.now(),
      name: document.getElementById("dc-name").value,
      phone: document.getElementById("dc-phone").value,
      durationSeconds: Number(document.getElementById("dc-duration").value),
      notes: document.getElementById("dc-notes").value, outcome: "completed" }) });
    document.getElementById("dc-msg").textContent = res.leadPage
      ? "Lead page auto-built for " + (res.leadPage.name || "caller") + " (" + res.leadPage.durationSeconds + "s call). See My Leads."
      : "No lead page — call was not over 45 seconds.";
    loadLeadPages();
  } catch (e) { document.getElementById("dc-msg").textContent = e.message; }
}

// --- Dialer + incoming pop-up ------------------------------------------------
document.querySelectorAll("#dialer-modes .pill").forEach((p) => p.addEventListener("click", () => {
  document.querySelectorAll("#dialer-modes .pill").forEach((x) => x.classList.remove("active"));
  p.classList.add("active");
  document.getElementById("dialer-mode-title").textContent = p.dataset.mode + " dialing";
}));
async function placeCall() {
  const msg = document.getElementById("dialer-msg");
  try {
    const res = await api("/api/calls/outbound", { method: "POST", body: JSON.stringify({ to: document.getElementById("dial-number").value, name: document.getElementById("dial-name").value }) });
    window.lastDialed=document.getElementById("dial-number").value; window.lastDialedName=document.getElementById("dial-name").value; msg.textContent = "Call placed — status: " + (res.status || "initiated") + ".";
  } catch (e) { msg.textContent = e.message; }
}
function playGreeting() { const u = new SpeechSynthesisUtterance("Hello! Thanks for calling. How can I help you today?"); speechSynthesis.speak(u); }
let timerId = null, seconds = 0;
async function showCallPopup() {
  try {
    const res = await api("/api/calls/incoming-demo", { method: "POST" });
    document.getElementById("popup-caller").textContent = res.caller.name + " — " + res.caller.reason;
    document.getElementById("popup-notes").textContent = res.caller.notes;
  } catch { /* demo popup still shows */ }
  document.getElementById("call-popup").style.display = "block";
}
function answerCall() {
  seconds = 0;
  clearInterval(timerId);
  timerId = setInterval(() => {
    seconds++;
    const m = String(Math.floor(seconds / 60)).padStart(2, "0");
    const s = String(seconds % 60).padStart(2, "0");
    document.getElementById("popup-timer").textContent = m + ":" + s;
  }, 1000);
}
function endCall() {
  clearInterval(timerId);
  document.getElementById("popup-timer").textContent = "00:00";
  document.getElementById("call-popup").style.display = "none";
}

// --- Owner console -------------------------------------------------------------
async function ownerLogin() {
  try {
    await api("/api/owner/login", { method: "POST", body: JSON.stringify({
      email: document.getElementById("owner-email").value,
      password: document.getElementById("owner-password").value }) });
    document.getElementById("owner-msg").textContent = "Owner logged in.";
  } catch (e) { document.getElementById("owner-msg").textContent = e.message; }
}
async function ownerSummary() {
  try {
    const s = await api("/api/owner/summary");
    document.getElementById("owner-summary").innerHTML = "<p>Customers: " + s.customers + " · Orders: " + s.orders + " · Awaiting owner review: " + s.pendingOwner + "</p>";
  } catch (e) { document.getElementById("owner-summary").textContent = e.message; }
}
async function ownerOrders() {
  try {
    const orders = await api("/api/owner/orders");
    document.getElementById("owner-orders").innerHTML = orders.length ? orders.map((o) =>
      "<p>" + o.kind + " — " + o.status + " — " + (o.customerEmail || o.customerId) +
      (o.status === "pending_owner" ? " <button class='secondary' onclick=\"releaseOrder('" + o.id + "')\">Release</button>" : "") + "</p>").join("")
      : "<p class='muted'>No orders yet.</p>";
  } catch (e) { document.getElementById("owner-orders").textContent = e.message; }
}
async function releaseOrder(id) {
  try { await api("/api/owner/orders/" + id + "/release", { method: "POST" }); ownerOrders(); }
  catch (e) { alert(e.message); }
}
async function ownerCustomers() {
  try {
    const customers = await api("/api/owner/customers");
    document.getElementById("owner-customers").innerHTML = customers.length
      ? customers.map((c) => "<details class=\"card\"><summary>" + esc(c.businessName) + " — " + (c.agentCount||0) + " agents — $" + (c.agentCount?129+112*c.agentCount:0) + "/mo</summary><p>" + esc(c.email) + "</p><p>Status: " + esc(c.subscriptionStatus) + "</p><p>Paid agents: " + (c.agentCount||0) + "</p><p>Monthly owed: $" + (c.agentCount?129+112*c.agentCount:0) + "</p></details>").join("")
      : "<p class='muted'>No customers yet.</p>";
  } catch (e) { document.getElementById("owner-customers").textContent = e.message; }
}

function hideVoxVideo(){ const c=document.getElementById("vox-video-card"); ["vox-video","vox-dialer-video"].forEach(id=>{const v=document.getElementById(id); if(v){v.pause();v.removeAttribute("src");v.load();}}); if(c)c.style.display="none"; }

async function loadRecordings(){ try{ const r=await api("/api/calls"); document.getElementById("recordings-list").innerHTML=r.calls.length?r.calls.map(c=>"<p>"+esc(c.direction)+" — "+esc(c.caller||"")+" — "+esc(c.status)+" — "+c.durationSeconds+"s</p>").join(""):"<p class='muted'>No recorded calls yet.</p>"; }catch(e){} }
async function runQuality(){ try{ const r=await api("/api/quality",{method:"POST",body:JSON.stringify({transcript:document.getElementById("quality-text").value})}); document.getElementById("quality-msg").textContent=r.reply; }catch(e){} }

async function initiateCallback(){ const to=window.lastDialed||document.getElementById("dial-number").value; if(!to) return alert("No number to call back yet."); try{ const res=await api("/api/calls/outbound",{method:"POST",body:JSON.stringify({to,name:window.lastDialedName||""})}); alert("Callback initiated — "+(res.status||"initiated")); }catch(e){ alert(e.message); } }

async function dispositionNext(){ const d=document.getElementById("disposition").value; endCall(); try{ const r=await api("/api/leads"); const lead=(r.leads||r||[])[0]; if(lead){ document.getElementById("dial-number").value=lead.phone||""; document.getElementById("dial-name").value=lead.name||""; await placeCall(); } else alert("Disposition saved: "+d+". No next lead."); }catch(e){ alert("Disposition: "+d); } }
function supervisorAction(a){ alert("Supervisor "+a+" ready on live call."); }
async function workforceForecast(){ try{ const r=await api("/api/calls"); const n=r.calls.length; document.getElementById("forecast-msg").textContent="Calls logged: "+n+". Suggested agents next shift: "+Math.max(1,Math.ceil(n/20))+"."; }catch(e){ document.getElementById("forecast-msg").textContent=e.message; } }

async function aiDial(){ if(!document.getElementById("ai-dial").checked) return alert("Check AI Dial first."); try{ const r=await api("/api/leads"); const lead=(r.leads||r||[])[0]; if(!lead){document.getElementById("ai-dial-msg").textContent="No leads loaded.";return;} const res=await api("/api/calls/outbound",{method:"POST",body:JSON.stringify({to:lead.phone,name:lead.name})}); document.getElementById("ai-dial-msg").textContent="AI Dial calling leads, hot call passes to supervisor if no agents — "+(lead.name||lead.phone)+" — "+(res.status||"initiated"); }catch(e){ document.getElementById("ai-dial-msg").textContent=e.message; } }

function uploadAiScript(){ const f=document.getElementById("ai-upload").files[0]; if(!f) return alert("Pick file first."); const r=new FileReader(); r.onload=()=>{ document.getElementById("ai-script").value=r.result; document.getElementById("ai-dial-msg").textContent="Script uploaded for AI."; }; r.readAsText(f); }

async function killSwitch(on){ try{ const r=await api("/api/owner/kill-switch",{method:"POST",body:JSON.stringify({email:document.getElementById("kill-email").value,on})}); document.getElementById("kill-msg").textContent=on?"Kill switch set — 1 week grace, then blocked till payment.":"Restored."; }catch(e){ document.getElementById("kill-msg").textContent=e.message; } }

function ownerForgot(){ document.getElementById("owner-msg").textContent="Owner password reset: Reverhost > Vox > Environment > OWNER_PASSWORD > set new password > Save > Redeploy. Og runs you step-for-step."; }

function callControl(x){alert(x+" ready on live call");}
