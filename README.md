# VoxTheBoxTheCallingPilot — Render-ready standalone build

AI contact-center software, **bundled calling model**: customers bring no
telephony account. Vox provides calling through one platform carrier
account, cost included in the subscription.

**Tagline:** "Smarter conversations. Greater results."
**Motto:** "Every call, cleared for takeoff." / "If you never miss a call, you never miss a customer."
**Theme:** black `#0B0B0B` + red `#E10600` + gray `#BABABA`, faint gold-tinted
dollar signs + faint gold-outlined headsets, red glow deeper at top/bottom
and softer in the middle. Wordmark in Montserrat: Vox, Box, and Pilot red;
The and Calling silver/gray. App text in Outfit.

## This build is NOT the published demo

The published demo artifact is untouched. This is a separate codebase
assembled to **match** that demo for hosting on Render. It is also not a
live calling product yet: no live calls are placed and no live payments
are charged until the operator completes the go-live checklist below
(mode-gated billing, Telnyx carrier, AI provider — all ready-for-key in
code). HIPAA / SOC 2 / SLA are roadmap-only, never claimed.

## Pricing (settled)

- Monthly: **$129/month base + $112/agent/month** (5 agents = **$689/mo**).
- Yearly: **$1,290/year base** (10 × $129, two months free) + **$1,025/agent/year**
  (5 agents = $6,415/yr).
- Proration: **$112 ÷ days in month × days active** (halfway through a
  30-day month = **$56**, three-quarters = **$84**). Deactivation keeps the
  agent listed as Inactive with the prorated breakdown; reactivation
  restores the seat; removal drops the seat. Proration is recorded as a
  credit — no automatic Stripe refunds. Per-agent work time is
  tracking/reporting only, never hourly billing.
- Calling is included. The only telephony line a customer sees is that
  they don't need their own telephony account.

## Lead Pool (settled)

9 categories, sizes 1,000 / 2,500 / 5,000 / 10,000 / 20,000 / 40,000 /
60,000 / 100,000. Clicking a category reprices everything instantly.

| Category | Prices by size |
|---|---|
| Home Improvement | 500 / 1100 / 1900 / 3200 / 5000 / 8000 / 9000 / 10000 |
| Insurance | 600 / 1300 / 2200 / 3600 / 6000 / 9500 / 10800 / 12000 |
| Solar | 700 / 1500 / 2600 / 4400 / 7000 / 11200 / 12600 / 14000 |
| Real Estate | 800 / 1700 / 2800 / 4800 / 8000 / 12800 / 14400 / 16000 |
| Auto | 400 / 900 / 1500 / 2400 / 4000 / 6400 / 7200 / 8000 |
| Healthcare | 600 / 1300 / 2200 / 3600 / 6000 / 9500 / 10800 / 12000 |
| Legal | 1000 / 2200 / 3800 / 6400 / 10000 / 16000 / 18000 / 20000 |
| Electric Suppliers | 650 / 1400 / 2400 / 4100 / 6500 / 10400 / 11700 / 13000 |
| Natural Gas Suppliers | 550 / 1200 / 2000 / 3500 / 5500 / 8800 / 9900 / 11000 |

- "customers can buy leads anywhere including from us but wherever they buy them those leads will work in the dialer."
- Free Import My Own Leads path — leads from ANY source work in the dialer.
- **Owner hold:** every Lead Pool order lands in `pending_owner`
  ("awaiting owner review") and is NEVER auto-delivered. The owner
  releases it; only then does fulfillment begin (provider pull, dedupe,
  DNC scrub). **No scrub, no delivery.**

## Agent lifecycle

Owner creates agent logins at purchase (agent count plus name/email rows,
one by one or in bulk). Created active logins are the billing record.
Deactivate / Reactivate / Remove as above. Agents log in from any
computer. Incoming-call pop-up shows full caller info with Answer/End
and a timer (demo data in this build).

## Screens in this build

Website; Customer App (Dashboard, Live Dialer with 4 modes, My Leads +
free import, Lead Pool, Seats & Billing, Live Calls, Agents, Supervisor
wallboard with Listen/Whisper/Barge, omnichannel Inbox, IVR & Queues,
CRM Integrations + screen-pop, Workforce, Analytics, Scripts,
Interactions, Recordings & Quality, Campaigns, GenAI Studio, Genius
Routing, Vox AI voice demo, incoming-call pop-up); Owner Console.

## Run locally

```bash
npm install
npm start
# Open http://localhost:3000
```

With no Stripe keys set, billing endpoints answer 503 and everything
else keeps working. With no carrier variables set, `/api/carrier`
reports the carrier as deferred and all call data is sample data.

## Render service settings

Create ONE web service (free plan is fine to start):

| Setting | Value |
|---|---|
| Environment | Node (22 or newer) |
| Build command | `npm install` |
| Start command | `npm start` |
| Plan | Free |

Or deploy from the included `render.yaml` Blueprint (dashboard → New →
Blueprint), which also provisions the Postgres database below.

> Note from a sibling deployment: Render has required a card on file
> before ANY deploy, even on the free plan (a small temporary
> authorization was stated, with no charge). If that dialog appears, it
> is Render's requirement, not this app's — no card details belong in
> this repo or in any environment file here.

### Database

With `DATABASE_URL` set (Render Postgres attached), all customers,
agents, orders, leads, and settings persist in Postgres. Without it, the
app falls back to a local SQLite file — for local testing only. On
Render's free plan the web service sleeps when idle and the free
Postgres database is time-limited, so a persistent database is worth
confirming before relying on it for real bookings.

### Environment variables (host dashboard → Environment; names only)

| Variable | Required? | Purpose |
|---|---|---|
| `DATABASE_URL` | Yes in production | Postgres connection string. |
| `SESSION_SECRET` | Yes | Long random value signing login cookies. |
| `OWNER_EMAIL` / `OWNER_PASSWORD` | For Owner Console | Owner login; password hashed at boot, never stored. |
| `PUBLIC_BASE_URL` | For Stripe/Telnyx webhooks | Public HTTPS address, no trailing slash. |
| `BILLING_MODE` | For billing | `test` (default) or `live`. Explicit gate: keys must match the mode or billing refuses with a clear log. |
| `STRIPE_SECRET_KEY` | For billing | `sk_test_` in test mode, `sk_live_` only with `BILLING_MODE=live`. |
| `STRIPE_PUBLISHABLE_KEY` | For billing | `pk_test_` / `pk_live_` matching the mode. |
| `STRIPE_WEBHOOK_SECRET` | For billing | Webhook secret (`whsec_`) for `/webhooks/stripe` in the same mode. |
| `TELNYX_API_KEY` | For live calling | Platform Telnyx API key (alias `PLATFORM_CARRIER_API_KEY`). |
| `TELNYX_CONNECTION_ID` | For live calling | Telnyx Call Control connection/app ID (alias `PLATFORM_CARRIER_CONNECTION_ID`). |
| `TELNYX_FROM_NUMBER` | For live calling | Platform outbound number, E.164 (alias `PLATFORM_CARRIER_FROM_NUMBER`). |
| `TELNYX_PUBLIC_KEY` | Recommended | Telnyx webhook Ed25519 public key; when set, `/webhooks/telnyx` verifies signatures. |
| `AI_API_KEY` / `AI_MODEL` | For live AI | OpenAI-compatible provider (aliases `AI_PROVIDER_API_KEY`). Empty = scripted fallback. |
| `AI_BASE_URL` | No | Provider base URL (alias `AI_API_BASE_URL`); defaults to OpenAI. |
| `RESEND_API_KEY` / `ALERT_EMAIL` / `RESEND_FROM` | No | Owner email alerts; empty = no-op. |

## API summary

- `GET /api/health` — `{ ok, db, billing: test|live|not_configured, ai: {configured}, carrier }`.
- `POST /api/auth/signup|login|logout`, `GET /api/auth/me`.
- `GET /api/billing/pricing|proration|orders|status`,
  `POST /api/billing/checkout/subscription|lead-pool`.
- `GET/POST /api/agents`, deactivate/reactivate/delete.
- `GET/POST /api/leads`, `POST /api/leads/import` (free import; leads work in the dialer).
- `GET /api/calls`, `POST /api/calls/incoming-demo` (sample data),
  `POST /api/calls/outbound` (real Telnyx call only when carrier env is
  set; otherwise 503 `carrier_unconfigured`, nothing placed),
  `GET /api/calls/:callControlId/status`,
  `POST /api/calls/demo-complete` (demo completion; >45s auto-builds lead page).
- `GET /api/lead-pages` — auto-built lead pages (calls over 45 seconds,
  idempotent per call).
- `GET /api/ai/status`, `POST /api/ai/reply` (provider or scripted fallback).
- `POST /webhooks/stripe` — signature-verified; Lead Pool → `pending_owner`, never delivered.
- `POST /webhooks/telnyx` — Ed25519-verified when `TELNYX_PUBLIC_KEY` set;
  call-ended >45s auto-builds the lead page.
- Owner: login, summary, customers, orders, order release.

## Tests

`npm test` — billing mode gate, carrier unconfigured + Telnyx request/
webhook verification (mocked), AI fallback/provider (mocked), 45-second
auto-build (44s no / 45s no / 46s yes / duplicate idempotent), lead import.

## Go-live checklist (operator-only steps; code is ready)

1. **Stripe live** — operator activates live payments in the Vox Stripe
   account (identity/tax/payout inside Stripe), creates the live webhook
   → `PUBLIC_BASE_URL/webhooks/stripe`, pastes live keys + webhook secret
   into host env, sets `BILLING_MODE=live`, redeploys, verifies
   `/api/health` shows `billing: "live"`, one small real charge + refund.
2. **Telnyx** — operator creates the Telnyx account, buys a number,
   creates a Call Control connection with webhook
   `PUBLIC_BASE_URL/webhooks/telnyx`, pastes `TELNYX_API_KEY` /
   `TELNYX_CONNECTION_ID` / `TELNYX_FROM_NUMBER` / `TELNYX_PUBLIC_KEY`,
   redeploys, test call to the operator's verified number first.
3. **AI provider** — operator creates provider account, pastes
   `AI_API_KEY` + `AI_MODEL` (+ `AI_BASE_URL` if not OpenAI), redeploys,
   verifies health `ai.configured: true`.
4. **Domain** — register/point domain, update `PUBLIC_BASE_URL` and
   Stripe/Telnyx webhook URLs if it changes.
5. **Lead Pool supply** — before selling leads: FTC SAN registration,
   DNC scrubbing service, data provider. Orders stay `pending_owner`;
   no scrub, no delivery.
6. **Final reveal** — full end-to-end test shown to the owner before launch.

## What was deliberately left out (superseded)

The old per-customer telephony-connect layer from the starter zips —
per-customer telephony credentials, per-customer connect endpoints, and
per-customer webhook verification — is NOT in this build. It belongs to
the old model (customers bring their own telephony account) and was
replaced by the bundled model (Vox provides calling through one
platform carrier account). Nothing in this build asks a customer for a
telephony account, key, or number.
