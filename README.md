# 🚀 KGF Prepaid Order Automation — Production Bot Engine

High-performance, distributed, crowdsourced prepaid order fulfillment system built on **Node.js (v20)**, **Telegraf**, **SQLite (WAL Mode with AsyncMutex Transactions)**, **Sticky Residential Proxies**, and **Juspay Gateway Hooks**.

Target Scale: **10,000 – 20,000 orders/day** distributed across **~5,000 Telegram users**.

---

## ⚠️ CRITICAL SECURITY NOTICE — TOKEN ROTATION REQUIRED

> [!CAUTION]
> **BOT TOKEN LEAK MITIGATION:**
> In previous staging builds, a staging bot token was stored in code and shipped in repository bundles.
> 1. Per Security Rule Issue 3, **all hardcoded token fallbacks have been removed**. The bot strictly refuses to start without a valid `BOT_TOKEN` defined in `.env`.
> 2. **BEFORE GOING LIVE IN PRODUCTION**, you **MUST rotate your bot token** via Telegram [@BotFather](https://t.me/BotFather) (`/revoke` -> `/token`).
> 3. Enter the new token in your local `.env` file. **NEVER commit `.env` or paste live tokens into code or public chats.**
> 4. Ensure all GitHub repositories containing this codebase are set to **PRIVATE**.
>
> ⚠️ **URGENT — STILL UNROTATED:** the bot token that leaked inside the v1 and v2
> distribution zips (`.env` + hardcoded fallback in `config.js`) has **NOT been
> rotated yet** as of this build. Anyone who received those zips can still control
> the bot until you revoke it. Rotating is a **manual BotFather action, not a code
> change** — do it before any live run, then put the NEW token in `.env` only.
> Also: never ship `.env`, `*.db`, or `node_modules/` again — use
> `npm run bundle` (`scripts/package_clean.js`) for clean exports.

---

## 🏗️ Architecture & Order Lifecycle Flow

```mermaid
flowchart TD
    Admin([Master Admin]) -->|Sets Campaign, Target, Cap & Mandatory Address| Campaigns[(Campaign Manager)]
    Campaigns --> AccountPool[(11,000 Verified Accounts Pool)]
    
    User([Crowdsourced User]) -->|1. Taps 'Get Task'| TaskEngine[Task Claim Engine]
    AccountPool -->|Atomic Row Lock| TaskEngine
    TaskEngine -->|2. Real Cart Preorder + Dynamic UPI QR| User
    
    User -->|3. Pays via UPI & Taps 'I Paid'| JuspayCheck[Juspay Payment Verification]
    
    JuspayCheck -->|Status: CHARGED| MeeshoConfirm[Meesho confirmPayment]
    MeeshoConfirm -->|Ordered| MeeshoPlace[Meesho placeOrder]
    
    MeeshoPlace -->|Order Successfully Placed| Ledger[(Double-Entry Ledger)]
    Ledger -->|Credit Principal + Campaign Bonus| UserWallet[User Wallet]
    Ledger -->|Credit Referral ₹2| ReferrerWallet[Referrer Wallet]
    Ledger -->|Live Telemetry| OrdersChannel[Channel 2: Live Orders Stream]
    
    MeeshoPlace -.->|Order Fails After CHARGED| CriticalAlert[🚨 CRITICAL ADMIN ALERT]
    CriticalAlert -->|Dual Delivery + 15m Repeat Reminder| AdminAlert[Admin DM & System Logs Channel]
    CriticalAlert -->|Action Buttons| AdminActions[🔄 Retry Order / 💰 Manual Refund]
    
    TaskEngine -.->|Price > Max Cap / Expired / Unpaid| Quarantine[45-Min FOD Cooldown Quarantine]
    Quarantine -.->|Cooldown Expired| AccountPool
    
    User -->|Withdrawal Request| WithdrawalChannel[Channel 1: Payout Approvals]
    WithdrawalChannel -->|Instant UPI / 48h Bank| Admin
```

---

## 📂 Project Structure

```
16_kgf_prepaid_automation/
├── .env.example             # Safe template with placeholder values (No secrets)
├── .gitignore               # Strict exclusion of .env, *.db*, node_modules/, logs
├── config.js                # Secret enforcement, dynamic defaults & endpoints
├── database.js              # SQLite WAL mode schema with AsyncMutex serialization
├── meesho_api.js            # Sticky residential proxy, preorder, Juspay & order APIs
├── qr_engine.js             # Zero-dependency in-memory PNG QR buffer generator (< 2ms)
├── quarantine.js            # 45-Minute FOD hold quarantine isolation & auto-recovery engine
├── channels.js              # Real-time Dual Admin Alert Engine & 3-Channel Segregated Hub
├── ui.js                    # Rich formatting, native color buttons & admin dashboard
├── bot.js                   # Main bot engine, user workflows & interactive admin panel
├── index.js                 # Production entry point with auto-seeding
├── package.json             # Dependencies and npm test scripts
├── scripts/
│   └── import_accounts.js   # Secure tool to import bulk account vaults into database
└── tests/                   # Automated Master Test Suite (100% Pass Rate)
    ├── test_concurrency.js         # Concurrency & race condition stress test
    ├── test_double_spend.js        # Rapid "I Paid" duplicate prevention test
    ├── test_quarantine_cooldown.js # 45-min First Order Discount quarantine test
    ├── test_max_price_cap.js       # Strict QR ceiling price cap enforcement test
    ├── test_ledger_integrity.js    # 1,000 micro-transactions double-entry audit
    ├── test_withdrawal_flow.js     # User payout request -> Admin approval flow
    ├── test_security_guards.js     # 6 Security guards & negative path checks
    ├── test_admin_alerts.js        # 7 Real-time admin alert behaviors & rate limiting
    ├── test_full_system_live.js    # 9-Step SIMULATED integration audit on 11,000 account pool (temp DB only)
    ├── test_audit_fixes.js         # Audit fixes verification (P0, P1, P2 & proxy-down simulation)
    ├── test_v32_double_tap_guard.js # v3.2 behavioural double-tap guard (concurrent I Paid, pending_review, import path)
    └── run_all.js                  # Master test runner & scorecard
```

---

## 🧪 Master Test Suite Results & Scorecard

Run the complete test suite across all unit, simulated, and live audit scenarios:
```bash
npm test
```

### Official Audit Scorecard: **11 / 11 PASSED (100% Pass Rate)**

> Honesty note: tests 1–11 are **SIMULATED** (no live Meesho/Juspay calls, no real
> payment). Test 9 was previously labelled "LIVE AUDIT" — that was wrong; it is
> now correctly labelled `SIMULATED`. A single **real live ₹39 order** is still
> required before this build can be called production-ready, because the real
> Juspay response field names for amount/UTR are still unconfirmed.

| # | Test Suite | Category | Scenario & Verification Target | Status |
|---|---|---|---|:---:|
| 1 | `test_concurrency.js` | `UNIT / SIMULATED` | 50 parallel users claiming tasks simultaneously (0% race condition) | **PASSED** |
| 2 | `test_double_spend.js` | `UNIT / SIMULATED` | 10 rapid duplicate "I Paid" clicks on same task (0% double-credit) | **PASSED** |
| 3 | `test_quarantine_cooldown.js` | `UNIT / SIMULATED` | Expired/unpaid task quarantined for 45 mins to protect FOD discount | **PASSED** |
| 4 | `test_max_price_cap.js` | `UNIT / SIMULATED` | Cart rate > ₹45 cap suppressed, QR withheld & account quarantined | **PASSED** |
| 5 | `test_ledger_integrity.js` | `UNIT / SIMULATED` | 1,000 simulated micro-transactions double-entry reconciliation (0.00% error) | **PASSED** |
| 6 | `test_withdrawal_flow.js` | `UNIT / SIMULATED` | User withdrawal request -> Channel 1 button settlement & debiting | **PASSED** |
| 7 | `test_security_guards.js` | `UNIT / SIMULATED` | **6 Negative Path Guards**: No credit without CHARGED, no credit on wrong amount, no double credit on double tap, over-cap QR never shown, dead proxy zero direct fallback, missing token stops startup | **PASSED** |
| 8 | `test_admin_alerts.js` | `UNIT / SIMULATED` | **7 Part B Alert Behaviors**: Persistent DB logging, preorder failure alerts, CHARGED order fail with 15-min repeat loop & inline actions, double-spend warnings, heartbeat downtime crash detection, 60s warning rate-limiting grouping, 100% secret redaction | **PASSED** |
| 10 | `test_audit_fixes.js` | `UNIT / SIMULATED` | **Audit-Fix Verification**: QR via `copy_text` (never `upi://` URL), amount-mismatch & duplicate-UTR guards, manual-refund guards, withdrawal race protection, no ₹39 fallback, strict proxy enforcement, proxy-down prewarmer quarantines ZERO accounts, Juspay amount/UTR extraction across key variants, `ADDRESS_MISSING` refusal, infra-quarantine release, settings cache, UI cleanups, duplicate I Paid short-circuits + per-task lock (Check 9) | **PASSED** |
| 9 | `test_full_system_live.js` | `SIMULATED` | **Full 9-Step Simulated Integration** on an 11,000-account pool (temp DB, self-seeding when empty; corrupt sessions skipped; both `mobile`/`user_id` and `phone`/`uid` session schemas accepted), in-memory QR engine, Juspay verification hooks, and ledger integrity | **PASSED** |
| 11 | `test_v32_double_tap_guard.js` | `UNIT / SIMULATED` | **v3.2 Double-Tap Guard (behavioural)**: two concurrent I Paid taps = exactly one credit (₹49 wallet, 2 ledger rows), ordered re-tap keeps DOUBLE_SPEND alert, pending_review tap sends no re-alert, failed tap short-circuits, import script with no argument exits 1 with usage | **PASSED** |

---

## 🚨 Real-Time Admin Alert System (Part B)

The bot contains a zero-compromise real-time alert engine (`channels.js`) ensuring that **no failure, crash, or suspicious activity is swallowed silently**.

### 1. Dual Delivery Channels
Every alert is dispatched simultaneously to:
- **Admin DM**: Direct message to Master Admin (`MASTER_ADMIN_ID`).
- **System Logs Channel**: Dedicated Telegram Channel/Group (`alert_chat_id` / `CHANNEL_SYSTEM_LOGS`).

### 2. Alert Severity Tiers
- **🚨 CRITICAL (Instant Delivery + 15-Minute Repeat Reminders)**:
  - Fired when payment is `CHARGED` on Juspay but Meesho `confirmPayment` or `placeOrder` fails.
  - Fired on bot crash / unexpected reboot (reports exact downtime in minutes).
  - Fired when `SIMULATE_MODE=true` is detected at startup in production.
  - Fired on database write lock errors (> 5 seconds).
  - Fired when the account pool is completely exhausted.
  - **Repeat Mechanism**: Re-dispatches every 15 minutes to Admin DM until the admin clicks `[ 👁️ Acknowledge Alert ]`.
- **⚠️ WARNING (Instant Delivery with Rate-Limit Grouping)**:
  - Fired on preorder creation failure / Akamai 403 challenge.
  - Fired on cart rate exceeding campaign cap (`PRICE_CAP_EXCEEDED`).
  - Fired on Juspay failed payment or user payment abandonment.
  - Fired on user double-spend attempts or reaching failed payment limit (3 strikes).
  - Fired on withdrawal requests pending verification.
  - **Rate-Limit Safety**: If > 5 warning alerts of the same type occur within 60 seconds, they are grouped into a single summary alert to prevent Telegram flood limits. CRITICAL alerts are **never grouped**.
- **ℹ️ INFO (Informational)**:
  - Daily summaries, campaign lifecycle status, and withdrawal settlements.

### 3. Inline Action Buttons on Alerts
Admins can act immediately from the Telegram alert without opening the database:
- `[ 👁️ Acknowledge Alert ]`: Halts the 15-minute repeat reminder loop.
- `[ 🔄 Retry Order ]`: Re-attempts Meesho `confirmPayment` and `placeOrder` for charged tasks.
- `[ 💰 Manual Refund ]`: Directly credits user wallet for paid principal without ordering.
- `[ 🚫 Block User ]` / `[ ✅ Unblock User ]`: Instantly revokes task-claiming privileges.
- `[ 👤 View User ]`: Renders complete user dossier with balance and task history.

### 4. Zero Secret Leaks in Alerts
All alert messages and database logs pass through `maskSecrets()` which strictly strips and masks:
- Telegram Bot Tokens (`***MASKED_BOT_TOKEN***`)
- Proxy Passwords (`http://user:***@host:port`)
- Meesho Authentication Tokens (`x-auth-token: ***MASKED***`)
- Sensitive User Phone Numbers (`98******10`)

---

## 🌐 Sticky Residential Proxy Architecture (Issue 2)

All network traffic to Meesho and Juspay endpoints is routed through sticky residential proxies loaded strictly from `.env`:
- **Sticky Session Isolation**: Each account and task is bound to a unique sticky proxy session key (`user-session-<key>`).
- **Zero Fallback Guarantee**: If a proxy fails, times out, or Meesho returns an Akamai 403 challenge, the engine **strictly refuses to fall back to direct connections**. The task fails safely, the account is quarantined, and an instant alert is dispatched to the admin.
- **Admin Proxy Tools**:
  - Live proxy toggle (`ON` / `OFF`) in Admin Settings.
  - One-tap `Test Proxy` button verifying public IP and latency.

---

## 📍 Delivery Address Enforcement (Issue 5)

Per audit requirements, every campaign requires a verified delivery address:
- Address selection is a **mandatory step** during campaign creation. Campaign creation is blocked if address is missing.
- Saved addresses are stored in the database `addresses` table and selectable with one tap.
- Active campaign delivery address is visible on the `/admin` dashboard.
- Delivery address is automatically registered on Meesho accounts prior to preorder generation.

---

## 💼 Dynamic Admin Settings Panel

Admin settings are dynamic and stored in SQLite, allowing modifications without bot restarts or campaign recreation:
- **Task Bonus Payout**: Editable dynamically (`/admin` -> Settings -> Edit Bonus). Automatically updates active campaign.
- **Referral Reward**: Editable dynamically (default ₹2 per completed task).
- **Minimum Withdrawal**: Configurable (default ₹30).
- **Withdrawal Methods**: UPI (Instant) and Bank Account (48 Hours) can be toggled on/off independently. Users only see enabled methods.
- **Failed Payment Limit**: Max consecutive unpaid tasks before auto-quarantine (default 3).
- **System Logs Channel ID**: Configurable via admin panel.

---

## 🚀 Production Deployment on Linux

### 1. Prerequisites
- Linux (Ubuntu 22.04 LTS recommended)
- Node.js v20.x LTS or higher
- Git

### 2. Setup Steps
```bash
# 1. Clone repository (Ensure repository is PRIVATE)
git clone <your_private_repo_url>
cd 16_kgf_prepaid_automation

# 2. Fresh npm install on Linux (Never copy Windows node_modules)
npm install

# 3. Configure environment variables
cp .env.example .env
nano .env
```

### 3. Environment Variables Configuration (`.env`)
```ini
# Telegram Bot Credentials
BOT_TOKEN=your_revoked_and_rotated_bot_token_here
BOT_USERNAME=your_bot_username
MASTER_ADMIN_ID=5720673756

# Segregated Channels (Channel IDs: -100xxxxxxxxxx)
CHANNEL_WITHDRAWALS=-100xxxxxxxxxx
CHANNEL_ORDERS=-100xxxxxxxxxx
CHANNEL_SYSTEM_LOGS=-100xxxxxxxxxx

# Residential Proxy Configuration
PROXY_URL=http://username:password@proxy.example.com:port

# Execution Mode (false for Live Production)
SIMULATE_MODE=false

# Database File Path
DB_PATH=./kgf_prepaid.db
```

### 4. Running Tests & Starting Daemon
```bash
# Run full master test suite
npm test

# Start production bot daemon with PM2
pm2 start index.js --name "kgf-prepaid-bot"
pm2 save
pm2 startup
```

---

## 📜 License & Compliance
This software is built strictly for crowdsourced high-frequency micro-payments and order automation under private authorization. All rights reserved.
