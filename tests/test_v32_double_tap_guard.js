// 16_kgf_prepaid_automation/tests/test_v32_double_tap_guard.js
// v3.2 — duplicate "I Paid" tap guard (bot.js task_paid handler) + hardcoded
// Windows path removal (scripts/import_accounts.js).
//
// Behavioural test: drives the real Telegraf handler with a stubbed Telegram
// client, SIMULATE_MODE on a TEMP DB (never production). No network, no real
// payments, no real Meesho calls.
process.env.NODE_ENV = 'test';
process.env.BOT_TOKEN = '123456:TESTTOKEN_DO_NOT_USE';
process.env.MASTER_ADMIN_ID = '111222';
process.env.SIMULATE_MODE = 'true';
process.env.ALLOW_SIMULATE = 'true';

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const testDbPath = path.join(__dirname, 'test_v32_double_tap.db');

function makeUpdate(taskId, userId) {
  return {
    update_id: Math.floor(Math.random() * 1000000),
    callback_query: {
      id: `cb_${taskId}_${Date.now()}_${Math.random()}`,
      from: { id: userId, is_bot: false, first_name: 'Test' },
      chat_instance: 'test',
      message: { message_id: 10, chat: { id: userId, type: 'private' }, date: Math.floor(Date.now() / 1000), text: 'task' },
      data: `task_paid_${taskId}`
    }
  };
}

async function runV32DoubleTapTest() {
  console.log('\n--- [TEST 11] v3.2 Double-Tap Guard: concurrent I Paid + pending_review + import path ---');
  if (fs.existsSync(testDbPath)) fs.unlinkSync(testDbPath);
  process.env.DB_PATH = testDbPath;

  // 1. import_accounts.js with NO argument must fail fast with usage, not a
  //    hardcoded Windows path (and not a MODULE crash on a clean VPS).
  console.log('🔹 Check 1: import_accounts.js with no file argument...');
  const noArg = spawnSync('node', [path.join(__dirname, '..', 'scripts', 'import_accounts.js')], { encoding: 'utf8' });
  assert.strictEqual(noArg.status, 1, 'import_accounts.js with no argument must exit 1');
  assert.ok(/Usage: node scripts\/import_accounts\.js/.test(noArg.stderr), 'must print usage on stderr');
  const importSrc = fs.readFileSync(path.join(__dirname, '..', 'scripts', 'import_accounts.js'), 'utf8');
  assert.ok(!importSrc.includes("|| 'C:/"), 'no hardcoded Windows path may remain as a fallback default (the usage message may mention the old path in words only)');
  assert.ok(!importSrc.includes('606722374_vault'), 'hardcoded vault filename must be gone');
  console.log('   ✅ No-arg import exits 1 with usage; no hardcoded Windows path.');

  // 2. Load the real bot (constructor only — no start(), no prewarmer, no proxy).
  const KgfPrepaidBot = require('../bot');
  const bot = new KgfPrepaidBot('123456:TESTTOKEN_DO_NOT_USE', testDbPath);
  await bot.db.init();

  // Stub the Telegram client at the PROTOTYPE level: Telegraf creates a fresh
  // Telegram instance per update (telegraf.js handleUpdate), so stubbing
  // bot.telegram alone never reaches ctx.telegram. Record everything, no network.
  const calls = { answerCbQuery: [], sendMessage: [], deleteMessage: 0 };
  const { Telegram } = require('telegraf');
  Telegram.prototype.getMe = async () => ({ id: 123456, is_bot: true, first_name: 'TestBot', username: 'CashBachatBot' });
  Telegram.prototype.answerCbQuery = async function (id, text) { calls.answerCbQuery.push(String(text || '')); return true; };
  Telegram.prototype.sendMessage = async function (chatId, text) { calls.sendMessage.push({ chatId, text: String(text || '') }); return { message_id: 99 }; };
  Telegram.prototype.deleteMessage = async function () { calls.deleteMessage += 1; return true; };
  Telegram.prototype.editMessageCaption = async () => true;
  Telegram.prototype.editMessageText = async () => true;
  Telegram.prototype.sendPhoto = async () => ({ message_id: 98 });

  bot.registerCallbackHandlers();

  // 3. Seed a campaign + account + claimed task (same shape as test_double_spend).
  const campId = await bot.db.createCampaign({ productUrl: 'https://meesho.com/s/p/8hnwo5', bonusPayout: 10.0, maxQrAmount: 45.0 });
  await bot.db.addAccountsBatch([
    { phone: '919876543210', uid: 9999, xo: 'test_token' },
    { phone: '919876543211', uid: 9998, xo: 'test_token_2' },
    { phone: '919876543212', uid: 9997, xo: 'test_token_3' }
  ], campId);
  const testUserId = 77777;
  const claimRes = await bot.db.claimTaskForUser(testUserId, 'rapid_payer');
  assert.strictEqual(claimRes.success, true, 'claim must succeed');
  const taskId = claimRes.task.task_id;
  await bot.db.updateTaskPreorder(taskId, {
    orderId: '357999888777666',
    juspayOrderId: 'jp_ord_test_v32',
    clientAuthToken: 'tok_test',
    upiIntentUrl: 'upi://pay?pa=x@y&am=39',
    qrAmount: 39.0
  });

  // Do NOT depend on config.SIMULATE_MODE: by the time this test runs inside
  // run_all.js, config was already loaded by earlier tests, so env vars set
  // here would arrive too late. Instead stub the two external calls the
  // handler makes, and COUNT placeOrderAndCredit invocations — the duplicate
  // Meesho order is the bug, so "called exactly once" is the assertion that
  // matters. The stubbed credit path still runs the real DB guard.
  const meeshoApi = require('../meesho_api');
  const origCheckJuspay = meeshoApi.checkJuspayStatus;
  meeshoApi.checkJuspayStatus = async () => ({
    success: true, status: 'CHARGED', paidAmount: 39.0,
    utr: 'TESTUTR123456', utrSource: 'test', juspayTxnId: 'test_txn_1',
    simulated: false, presentKeys: ['amount', 'rrn']
  });
  let placeCalls = 0;
  bot.placeOrderAndCredit = async (task) => {
    placeCalls += 1;
    const creditRes = await bot.db.completeTaskAndCredit(task.task_id, task.order_id, task.utr || null, task.paid_amount ?? null, task.juspay_txn_id || null);
    return { success: creditRes.success, creditRes, error: creditRes.success ? null : creditRes.message };
  };

  // 4. Two CONCURRENT I Paid taps on the same pending task.
  console.log('🔹 Check 2: two concurrent I Paid taps — exactly one credit, second blocked in-flight...');
  const alertsBefore = calls.sendMessage.length;
  await Promise.allSettled([
    bot.bot.handleUpdate(makeUpdate(taskId, testUserId)),
    bot.bot.handleUpdate(makeUpdate(taskId, testUserId))
  ]);
  const task = await bot.db.get('SELECT * FROM tasks WHERE task_id = ?', [taskId]);
  assert.strictEqual(task.status, 'ordered', 'task must end ordered after the race');
  assert.strictEqual(placeCalls, 1, 'placeOrderAndCredit must run exactly once for two concurrent taps — a second run would place a duplicate Meesho order');
  const user = await bot.db.getUser(testUserId);
  assert.strictEqual(parseFloat(user.wallet_balance), 49.0, 'wallet must be exactly ₹49 (₹39 + ₹10 bonus) — zero double-credit');
  const ledger = await bot.db.all('SELECT * FROM ledger WHERE user_id = ?', [testUserId]);
  assert.strictEqual(ledger.length, 2, 'exactly 2 ledger rows (principal + bonus)');
  assert.strictEqual(bot.paidProcessing.size, 0, 'in-flight set must be empty after the handler settles');
  assert.ok(
    calls.answerCbQuery.some(t => t.includes('verify ho rahi hai')),
    'the blocked concurrent tap must be told verification is already running'
  );
  console.log('   ✅ One credit only; concurrent tap blocked without a second Juspay/placeOrder run.');

  // 5. A third, sequential tap on the settled task: original ordered path
  //    (DOUBLE_SPEND alert + already-credited answer), NOT the in-flight message.
  console.log('🔹 Check 3: sequential tap on ordered task — already-credited path...');
  const cbBefore = calls.answerCbQuery.length;
  await bot.bot.handleUpdate(makeUpdate(taskId, testUserId));
  assert.ok(
    calls.answerCbQuery.slice(cbBefore).some(t => t.includes('pehle hi credit')),
    'ordered tap must answer that payment was already credited'
  );
  assert.ok(
    calls.sendMessage.slice(alertsBefore).some(m => m.text.includes('DOUBLE_SPEND_ATTEMPT')),
    'ordered tap must still send the DOUBLE_SPEND_ATTEMPT admin alert'
  );
  const user2 = await bot.db.getUser(testUserId);
  assert.strictEqual(parseFloat(user2.wallet_balance), 49.0, 'wallet must stay ₹49 after the ordered re-tap');
  console.log('   ✅ Ordered re-tap keeps the original alert + answer; wallet unchanged.');

  // 6. Tap on a pending_review task: NO Juspay re-check, NO duplicate CRITICAL alert.
  console.log('🔹 Check 4: tap on pending_review task — short-circuit, no re-alert...');
  const claim2 = await bot.db.claimTaskForUser(testUserId, 'review_payer');
  assert.strictEqual(claim2.success, true, 'second claim must succeed');
  const taskId2 = claim2.task.task_id;
  await bot.db.run('UPDATE tasks SET status = "pending_review", failure_reason = ? WHERE task_id = ?', ['AMOUNT_MISSING_REVIEW', taskId2]);
  const msgsBefore = calls.sendMessage.length;
  const cbBefore2 = calls.answerCbQuery.length;
  await bot.bot.handleUpdate(makeUpdate(taskId2, testUserId));
  assert.ok(
    calls.answerCbQuery.slice(cbBefore2).some(t => t.includes('manual review')),
    'pending_review tap must answer that payment is in manual review'
  );
  assert.strictEqual(calls.sendMessage.length, msgsBefore, 'pending_review tap must NOT send any new admin alert');
  const task2 = await bot.db.get('SELECT * FROM tasks WHERE task_id = ?', [taskId2]);
  assert.strictEqual(task2.status, 'pending_review', 'pending_review task must stay pending_review');
  console.log('   ✅ pending_review tap short-circuits: no Juspay, no duplicate CRITICAL alert.');

  // 7. Tap on a FAILED (terminal) task: short-circuit, no re-verify, no alert.
  // Fresh user + third seeded account: a user may already hold active tasks.
  console.log('🔹 Check 5: tap on failed task — short-circuit, no re-verify...');
  const testUserId2 = 77778;
  const claim3 = await bot.db.claimTaskForUser(testUserId2, 'failed_payer');
  assert.strictEqual(claim3.success, true, 'third claim must succeed');
  const taskId3 = claim3.task.task_id;
  await bot.db.run('UPDATE tasks SET status = "failed", failure_reason = ? WHERE task_id = ?', ['FAILED_PAYMENT', taskId3]);
  const msgsBefore3 = calls.sendMessage.length;
  const cbBefore3 = calls.answerCbQuery.length;
  await bot.bot.handleUpdate(makeUpdate(taskId3, testUserId2));
  assert.ok(
    calls.answerCbQuery.slice(cbBefore3).some(t => t.includes('close ho chuka')),
    'failed tap must answer that the task is closed'
  );
  assert.strictEqual(calls.sendMessage.length, msgsBefore3, 'failed tap must NOT send any new admin alert');
  const task3 = await bot.db.get('SELECT * FROM tasks WHERE task_id = ?', [taskId3]);
  assert.strictEqual(task3.status, 'failed', 'failed task must stay failed');
  console.log('   ✅ Failed tap short-circuits: no Juspay, no alert, status unchanged.');

  meeshoApi.checkJuspayStatus = origCheckJuspay;
  await bot.db.close();
  if (fs.existsSync(testDbPath)) fs.unlinkSync(testDbPath);
  console.log('✅ v3.2 Double-Tap Guard Test Passed.');
}

if (require.main === module) {
  runV32DoubleTapTest().catch((e) => { console.error(e); process.exit(1); });
}

module.exports = runV32DoubleTapTest;
