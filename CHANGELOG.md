# CHANGELOG — KGF Prepaid Automation v3 fixes (v3.2)

All fixes from the v3 audit + combined Goal Mode prompt, applied on top of the
v3 build (`16_kgf_prepaid_automation.zip`, 2026-11-28). No `.env`, no `.db`, no
`node_modules`, no secrets are included in this copy.

## v3.2 — duplicate "I Paid" + hardcoded import path (2026-11-28)

### 1. Duplicate "I Paid" tap hardened — `bot.js`
- I Paid handler (`task_paid_*`) previously short-circuited ONLY on
  `status === 'ordered'`. Now it also short-circuits:
  - `pending_review` → "manual review me hai" reply, NO Juspay re-check and
    NO duplicate CRITICAL alert (admin Approve/Reject handles it);
  - `failed` / `cancelled` / `refunded` → closed tasks never re-verify.
- New per-task lock `this.paidProcessing` (a `Set` of taskIds): only ONE I Paid
  run may proceed per task at a time, released in `finally` so every exit path
  (success, failure, early return, throw) frees it. This closes the `paid`
  race window: after Juspay CHARGED the task is set to `paid` before
  confirm+place+credit, and a double-tap in that window could previously
  re-run `placeOrder` (the DB credit guard allows `paid`, by design).
  A retry after a genuinely failed order placement still works — the lock is
  per-run, not per-task-forever.
- The shared `placeOrderAndCredit(task)` path uses the SAME lock
  (`ownLock` — acquired only when the caller doesn't already hold it), so an
  admin Retry Order / admin Approve-Review can no longer race a user's
  I Paid tap on the same task either.
- Regression guard: `tests/test_audit_fixes.js` Check 9 asserts all of the
  above statically (short-circuits + lock acquire/release in both places),
  AND a new behavioural test `tests/test_v32_double_tap_guard.js` (Test 11)
  drives the real Telegraf handler with a stubbed Telegram client: two
  CONCURRENT I Paid taps → exactly one credit (wallet ₹49 = ₹39 + ₹10 bonus,
  2 ledger rows), ordered re-tap keeps the DOUBLE_SPEND alert, pending_review
  tap sends no re-alert, failed tap short-circuits, and the import script
  with no argument exits 1 with usage. Suite is now **11/11** (README
  scorecard updated).

### 2. Hardcoded Windows path removed — `scripts/import_accounts.js`
- Default `C:/Users/KHAN/Downloads/606722374_vault_2000_250895.txt` removed.
  The script now REQUIRES the file as a CLI argument and prints usage + exits
  1 when none is given: `node scripts/import_accounts.js <path-to-accounts-file.txt>`.
  The usage check runs BEFORE `require('../database')`, so a no-arg run fails
  fast with usage even on a clean VPS where `npm install` hasn't run yet
  (previously it crashed with a sqlite3 MODULE_NOT_FOUND instead).
  No other hardcoded local path remains in the repo (verified by grep).

### Still NOT code-fixable (manual steps, unchanged)
- **1 live ₹39 order** on a real residential proxy is still required to
  confirm Juspay's real amount / rrn / utr JSON keys — all 10 tests are
  simulated.
- **BotFather token rotation** (`/revoke` → `/token`) is still pending — the
  token leaked in the v1/v2 zips is still unrotated.

## P0

### 1. README test count + token-rotation warning — `README.md`
- Scorecard corrected: **9/9 → 10/10** (new `test_audit_fixes.js` row added).
- Test 9 relabelled `LIVE AUDIT` → `SIMULATED` (it was never live) + honesty note
  that a real live ₹39 order is still required.
- Token-rotation warning strengthened: the token leaked in the v1/v2 zips is
  **still unrotated** — rotation is a manual BotFather action, not a code change.

### 2. Live test made honest + temp DB + corrupt-session safe — `tests/test_full_system_live.js`, `tests/run_all.js`
- `test_full_system_live.js`: uses a **temp DB** (respects `DB_PATH` env override,
  defaults to `tests/temp_full_system.db`, **refuses** to run against production
  `kgf_prepaid.db`, deletes the temp file at start/end); relabelled SIMULATED
  everywhere (header, console, final banner); line-65 `JSON.parse` wrapped in
  try/catch with an assertion that claim skipped corrupt sessions; session
  validated via production `meeshoApi.parseSession` (accepts both
  `mobile`/`user_id` and `phone`/`uid` schemas — accounts #27–33 use `phone`/`uid`);
  self-seeds a synthetic 11,000-account pool on a clean checkout.
- `tests/run_all.js`: test-9 label `LIVE AUDIT` → `SIMULATED`.

### 3. Juspay amount/UTR extraction + manual-review hold — `meesho_api.js`, `bot.js`, `database.js`
- `meesho_api.js` — new `extractJuspayAmountAndUtr(d)`: tries all plausible
  amount keys (`amount`, `paid_amount`, `txn_amount`, `total_amount`,
  `order_amount`, `amount_paid`, `value`, paise keys divided by 100, …) and
  UTR keys, plus nested `payment`/`txn`/`order`/`data` objects; returns
  `paidAmount`, `utr`, `utrSource`, `juspayTxnId`, `amountMissing`,
  `presentKeys` (masked). `checkJuspayStatus` now uses it (simulate branch too).
- `bot.js` — I Paid handler: **amount missing** (not mismatched) → task set to
  new status `pending_review` (no credit, no order) + CRITICAL
  `PAYMENT_AMOUNT_MISSING` alert with both amounts + present keys + Approve /
  Reject buttons; new admin actions `admin_approve_review_<taskId>` (admin
  confirms the amount = QR amount, then runs the shared order path) and
  `admin_reject_review_<taskId>` (fail task, release account, no quarantine).
  **Present-but-mismatched amount still hard-blocked** as before.
- `database.js`: tasks CHECK now includes `'pending_review'`; new
  `juspay_txn_id` column (migration + `ALTER TABLE` fallback); `support_username`
  setting seeded (default `Earndaily_admin`).

### 4. Garbage address defaults removed — `meesho_api.js`, `bot.js`, `prewarmer.js`
- `meesho_api.js` — `addAddress`: all fake defaults removed (pin 110001,
  "Prepaid Buyer", "Main Street", phone 9876543210, Delhi). Missing/incomplete
  campaign address → `{ success: false, reason: 'ADDRESS_MISSING' }`.
  `prepareCartSession` propagates `ADDRESS_MISSING`; `destPin` default `''`.
- `bot.js` — `processGetTaskJob`: on `ADDRESS_MISSING`, task fails, account is
  released (no quarantine), CRITICAL `CAMPAIGN_ADDRESS_MISSING` alert, user is
  told to try later.
- `prewarmer.js` — `replenish`: same handling (release, alert, 60s backoff).
- **`database.js` — `initSettings`: the fake default address seed is REMOVED**
  (it auto-inserted "Pooja Verma / 9876543210 / 110001 / Flat 102 Shanti Kunj"
  into `addresses` on every fresh DB). **`bot.js` — `admin_camp_quick` (Quick
  Launch Preset) now refuses to create a campaign when no real default address
  exists** instead of silently shipping 10,000 orders to that fake address;
  admin must add a real address via the Address Manager first.

## P1

### 5. Startup proxy gate + degraded mode — `bot.js`, `prewarmer.js`
- `bot.js` — `start()`: proxy health check first; proxy down → `degradedMode`,
  prewarmer NOT started, Get Task claims refused, CRITICAL
  `PROXY_DOWN_DEGRADED_STARTUP` alert (with Release Infra Quarantine button);
  `startProxyRecoveryLoop()` retries every 30s; on recovery → recovery alert +
  auto-resume prewarmer + claiming. `handleGetTask` (queue wrapper) also fails
  safe in degraded mode (user message + alert, never quarantine).
- `prewarmer.js`: `notifyProxyBackoff` escalates to CRITICAL
  `PROXY_DOWN_ESCALATED` after ≥4 consecutive failures (10-min rate limit);
  new `notifyProxyRecovered()` (INFO `PROXY_RECOVERED`); `replenish` success
  after downtime fires the recovery alert.

### 6. Infra-quarantine release — `database.js`, `bot.js`, `ui.js`
- `database.js` — new `INFRA_QUARANTINE_REASONS` list,
  `releaseInfraQuarantineAccounts()` (returns `{ released, byReason }`),
  `getInfraQuarantineCount()`; `quarantineAccount()` now records the reason;
  `accounts.quarantine_reason` column added.
- `bot.js` — new `admin_release_infra` action (count + by-reason report);
  wired into the admin panel, Pool Manager menu, degraded-startup alert and
  proxy-backoff alerts.
- `ui.js` — `makeAdminInlineKeyboard`: new "♻️ Release Infra Quarantine" row.

### 7. Simulate second guard — `config.js`
- `SIMULATE_MODE=true` only takes effect if `ALLOW_SIMULATE=true` **and**
  `DB_PATH` is not the production DB (`kgf_prepaid.db` basename → refuse to
  start with `process.exit(1)` unless `NODE_ENV=test`); loud refusal warnings;
  exports `ALLOW_SIMULATE`, `SIMULATE_REQUESTED`. Startup CRITICAL alert when
  simulate is on is kept.

### 8. UTR pre-place UPDATE race — `bot.js`
- I Paid pre-place UPDATE wrapped in try/catch: a UNIQUE violation is treated
  as duplicate-UTR (fail task, CRITICAL alert, user message) instead of a
  crash; other errors still propagate. The UPDATE now also persists
  `juspay_txn_id`.

### 9. Get Task queue + rate limit + settings cache — `bot.js`, `database.js`
- `bot.js` — `handleGetTask` is now a queue wrapper: per-user rate limit
  (1 Get Task per 30s, friendly message), degraded-mode gate, instant
  "preparing" reply, FIFO queue (max 20 pending), `processGetTaskQueue()` /
  `processGetTaskJob()` worker. Pending-task re-show also starts the countdown.
- `database.js` — settings cache (`_settingsCache`, 30s TTL): `getSetting`
  reads cache, `setSetting` invalidates, `getAllSettings` populates.

### 10. Prewarmer — `prewarmer.js`
- Buffer default 10 → 30 (`PREWARM_BUFFER_SIZE` env-overridable); eviction
  4 min → 600s to match task expiry; proxy-down classification / release /
  backoff from v3 kept.

## P2

### 11. Live countdown — `bot.js`
- New `startTaskCountdown()` / `stopTaskCountdown()`: edits the task message
  every 60s with remaining time (via `ui.buildTaskCard`); stops on expiry,
  payment/settlement, or deleted message. Hooked into both QR-send paths and
  pending-task re-show; stopped explicitly when the I Paid task settles;
  all timers cleared in `stop()`.

### 12. No hardcoded failed-limit / support — `bot.js`, `ui.js`, `database.js`
- "failed / 3" now reads the `failed_limit` setting; "Reset 3-Failed Limit"
  button renamed to "Reset Failed Limit".
- Support username now reads the `support_username` setting (default
  `Earndaily_admin`) at all 3 `buildSupportRichCard()` call sites;
  `ui.buildSupportRichCard(supportUsername)` takes it as a parameter.
- New `AWAIT_SETTING_SUPPORT` input + `admin_edit_support` action; settings
  card shows the support username; settings keyboard has an Edit Support button.

### 13. One shared order path — `bot.js`
- New `placeOrderAndCredit(task)`: confirm → place → credit, with the same
  amount/UTR/double-place guards. Used by the I Paid flow **and** the admin
  Retry Order handler (previously two separate `placeOrder` paths; retry
  previously skipped `confirmPayment` and had its own credit block).

### 14. History pagination + UI cleanups + sticky-agent LRU — `bot.js`, `ui.js`, `meesho_api.js`
- `bot.js` — `sendHistoryView(ctx, replaceMsgId, page)`: 10 per page with
  Prev/Next buttons (`nav_history_page_<n>` action).
- `ui.js` — `btn()` no longer emits the `style` field (parameter kept for
  call-site compatibility).
- `meesho_api.js` — `getProxyAgent`: LRU eviction at 200 entries for
  `stickyAgents`.

### 15. UTR semantics — `meesho_api.js`, `bot.js`, `database.js`
- Bank UTR/RRN fields (`rrn`, `bank_rrn`, `bank_ref_no`, `bank_ref`,
  `bank_reference`, `upi_txn_id`, `utr`, `utr_number`, `bank_utr`) are
  preferred; `txn_uuid` is a Juspay txn id, **not** a bank UTR — stored as
  `juspay_txn_id` (new tasks column, persisted by `completeTaskAndCredit` and
  the pre-place UPDATE); alerts label the UTR source (`bank_rrn` /
  `bank_utr` / `juspay_txn_id`).

## Tests added / extended
- `tests/test_audit_fixes.js` (Test 10): new Check 7 (Juspay extraction across
  key variants, paise conversion, RRN priority, `amountMissing` + `presentKeys`)
  and Check 8 (`ADDRESS_MISSING` refusal, infra release only releases infra
  reasons, settings-cache behaviour, `btn()` has no `style`, Release Infra
  button + Edit Support present).

## NOT changed (and why)
- `manualRefundTask` `ALREADY_CREDITED` guard left as-is: it correctly prevents
  double principal payment; its bonus/referral reversal loop only runs when no
  principal credit exists. Changing it risks double-pay.
- `test_full_system_live.js` still uses `simulate: true` / `simulateStatus:
  'CHARGED'` — it is a simulation by design; the real verification is one live
  ₹39 order (see below).
- No live Telegram/Meesho/Juspay behaviour was tested (no real credentials used).

## Still unverified — needs one real live order
- **Real Juspay response field names** for amount/UTR: the extractor tries every
  plausible key, but the true field names can only be confirmed from one real
  live ₹39 order. If the amount is still missing in that live response, the
  task will be held for manual admin review (by design) — not silently blocked,
  not wrongly credited.
- Live Telegram behaviour (countdown edits, queue under real load, proxy gate
  against the real residential proxy) was not exercised.
