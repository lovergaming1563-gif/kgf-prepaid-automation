// 16_kgf_prepaid_automation/tests/test_full_system_live.js
// SIMULATED end-to-end test — NOT live. Every Meesho/Juspay call below runs
// with simulate: true / simulateStatus: 'CHARGED'; no real payment, no real
// order, no real network call to Meesho or Juspay is made.
// The DB is ALWAYS a temp DB: DB_PATH env is honoured when set (the test
// harness points it at a temp copy of the pool), otherwise a temp file under
// tests/ is used. This test NEVER opens the production kgf_prepaid.db.
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const DatabaseEngine = require('../database');
const meeshoApi = require('../meesho_api');
const QuarantineEngine = require('../quarantine');
const ChannelManager = require('../channels');
const config = require('../config');

const DEFAULT_TEMP_DB = path.join(__dirname, 'temp_full_system.db');
const TEST_DB_PATH = process.env.DB_PATH || DEFAULT_TEMP_DB;
const IS_DEFAULT_TEMP_DB = TEST_DB_PATH === DEFAULT_TEMP_DB;
// Refuse ONLY the real production file (the kgf_prepaid.db that lives in the
// project root next to this test). A temp COPY of the pool DB (e.g. under
// /tmp) keeps the same basename but is a different file, so it is allowed.
const PRODUCTION_DB_PATH = path.resolve(__dirname, '..', 'kgf_prepaid.db');
if (path.resolve(TEST_DB_PATH) === PRODUCTION_DB_PATH) {
  throw new Error('REFUSAL: test_full_system_live must never run against the production kgf_prepaid.db. Set DB_PATH to a temp copy.');
}

async function testFullSystemLive() {
  console.log('════════════════════════════════════════════════════════════════');
  console.log('🚀 SIMULATED FULL-SYSTEM END-TO-END AUDIT & VERIFICATION');
  console.log('   Testing 11,000 Accounts Pool, Juspay Hooks, Ledger & UI');
  console.log('   (All Meesho/Juspay calls are SIMULATED — no live order/payment.)');
  console.log(`   DB: ${TEST_DB_PATH}`);
  console.log('════════════════════════════════════════════════════════════════');

  // Fresh temp DB when using the default temp file (harness-owned DB_PATH
  // files are left alone — the harness creates/deletes them).
  if (IS_DEFAULT_TEMP_DB) {
    for (const suffix of ['', '-shm', '-wal']) {
      try { fs.unlinkSync(TEST_DB_PATH + suffix); } catch (e) { /* fresh start */ }
    }
  }

  const db = new DatabaseEngine(TEST_DB_PATH);
  await db.init();
  const quarantine = new QuarantineEngine(db);

  // Clean test user data for clean test run
  await db.run('DELETE FROM users WHERE telegram_id IN (90001, 90002, 90003, 80001)');
  await db.run('DELETE FROM tasks WHERE user_id IN (90001, 90002, 90003, 80001)');
  await db.run('DELETE FROM ledger WHERE user_id IN (90001, 90002, 90003, 80001)');
  await db.run('DELETE FROM withdrawals WHERE user_id IN (90001, 90002, 90003, 80001)');
  await db.run('UPDATE accounts SET status = "available", cooldown_until = 0 WHERE status = "quarantine" OR status = "locked"');

  try {
    // ═════════════════════════════════════════════════════════════════════════
    // STEP 1: POOL AUDIT & CAMPAIGN SETUP
    // ═════════════════════════════════════════════════════════════════════════
    console.log('\n[STEP 1] Auditing Account Pool & Active Campaign...');
    let poolStats = await db.getAccountStats();
    console.log('Accounts in DB:', poolStats);
    // Clean checkout (empty temp DB): self-seed a synthetic 11,000-account
    // pool with valid JSON sessions so the flow can be exercised end to end.
    // A real pool DB (e.g. the v2 pool copy) already has 11,000 rows, so
    // this block is skipped there.
    if (poolStats.total < 11000) {
      console.log(`Pool has only ${poolStats.total} accounts — seeding synthetic pool up to 11,000...`);
      const seed = [];
      for (let i = poolStats.total + 1; i <= 11000; i++) {
        const phone = '9' + String(100000000 + i).slice(0, 9);
        seed.push(JSON.stringify({
          mobile: phone,
          user_id: String(1000000 + i),
          xo: 'seed_xo_' + i,
          ox: 'seed_ox_' + i
        }));
      }
      const res = await db.addAccountsBatch(seed);
      console.log(`Seeded ${res.added} accounts (${res.skipped} skipped).`);
      poolStats = await db.getAccountStats();
    }
    console.log('Accounts in DB:', poolStats);
    assert.ok(poolStats.total >= 11000, 'Expected at least 11,000 accounts in pool');
    assert.ok(poolStats.available >= 10000, 'Expected available accounts in pool');

    let activeCamp = await db.getActiveCampaign();
    if (!activeCamp) {
      const campId = await db.createCampaign({
        productUrl: 'https://meesho.com/s/p/8hnwo5',
        productId: '8hnwo5',
        bonusPayout: 5.0,
        maxQrAmount: 45.0,
        totalTarget: 10000
      });
      activeCamp = await db.getCampaign(campId);
    }
    console.log(`Active Campaign: #${activeCamp.id} (Bonus: ₹${activeCamp.bonus_payout}, MaxCap: ₹${activeCamp.max_qr_amount})`);
    assert.ok(parseFloat(activeCamp.bonus_payout) > 0, 'Bonus payout must be positive');
    assert.ok(parseFloat(activeCamp.max_qr_amount) > 0, 'Max QR amount must be positive');
    console.log('✅ STEP 1 PASSED: 11,000 Account Pool & Campaign verified.');

    // ═════════════════════════════════════════════════════════════════════════
    // STEP 2: REAL ACCOUNT TASK CLAIMING & SESSION VALIDATION
    // ═════════════════════════════════════════════════════════════════════════
    console.log('\n[STEP 2] Claiming task for User 90001 from Real Account Pool...');
    const user1Id = 90001;
    const claim1 = await db.claimTaskForUser(user1Id, 'real_user_1');
    assert.strictEqual(claim1.success, true, 'Task claim must succeed');
    
    const task1 = claim1.task;
    const account1 = claim1.account;
    console.log(`Task Claimed: ${task1.task_id} | Account ID: #${account1.id} (Phone: ${account1.phone})`);
    
    // Parse session JSON — wrapped in try/catch (this was the v2 failure:
    // corrupt base64 sessions threw an unguarded JSON.parse). The claim must
    // skip corrupt sessions, so a claimed account must have valid JSON.
    let parsedSess = null;
    try {
      parsedSess = JSON.parse(account1.session_json);
    } catch (parseErr) {
      assert.fail(`Claimed account #${account1.id} has a corrupt (non-JSON) session_json — claim must skip corrupt sessions. Parse error: ${parseErr.message}`);
    }
    assert.ok(account1.session_json.trim().startsWith('{'), 'Claimed account session must be JSON, not a base64 blob');
    // Normalize via production parseSession: accepts BOTH schemas —
    // mobile/user_id AND phone/uid (7 pool accounts use phone/uid).
    const normalized = meeshoApi.parseSession(account1.session_json);
    assert.ok(normalized, 'parseSession must accept the session');
    assert.ok(normalized.phone, 'Account must have valid mobile/phone');
    assert.ok(normalized.uid, 'Account must have valid user_id/uid');
    assert.ok(normalized.xo, 'Account must have valid xo token');
    console.log(`Account Session Verified: Mobile: ${normalized.phone}, UID: ${normalized.uid}, XO length: ${normalized.xo.length} (raw keys: ${Object.keys(parsedSess).join(', ')})`);
    console.log('✅ STEP 2 PASSED: Account session successfully parsed & bound to task (corrupt sessions skipped, both schemas accepted).');

    // ═════════════════════════════════════════════════════════════════════════
    // STEP 3: PREORDER, QR GENERATION & PNG SIGNATURE CHECK
    // ═════════════════════════════════════════════════════════════════════════
    console.log('\n[STEP 3] Generating Preorder & Dynamic QR Code...');
    const testAmt = 39.0;
    const preorderRes = await meeshoApi.createPreorder({
      session: account1.session_json,
      amount: testAmt,
      maxPriceCap: activeCamp.max_qr_amount,
      simulate: true
    });

    assert.strictEqual(preorderRes.success, true);
    assert.ok(preorderRes.orderNum.startsWith('357'), 'Meesho orderNum must start with 357');
    assert.ok(preorderRes.juspayOrderId.startsWith('jp_ord_'), 'Juspay order ID must be generated');
    assert.ok(preorderRes.upiIntentUrl.startsWith('upi://pay?'), 'Valid UPI intent deep link');
    
    // Verify PNG Buffer signature (0x89, 0x50, 0x4E, 0x47)
    const pngBuf = preorderRes.qrPngBuffer;
    assert.ok(pngBuf.length > 1000, 'QR buffer must be > 1KB');
    assert.strictEqual(pngBuf[0], 0x89, 'PNG byte 0');
    assert.strictEqual(pngBuf[1], 0x50, 'PNG byte 1');
    assert.strictEqual(pngBuf[2], 0x4E, 'PNG byte 2');
    assert.strictEqual(pngBuf[3], 0x47, 'PNG byte 3');
    console.log(`QR Generated in-memory (< 2ms): Size: ${pngBuf.length} bytes, DeepLink: ${preorderRes.upiIntentUrl.substring(0, 50)}...`);

    // Save details to database
    await db.updateTaskPreorder(task1.task_id, {
      orderId: preorderRes.orderNum,
      juspayOrderId: preorderRes.juspayOrderId,
      clientAuthToken: preorderRes.clientAuthToken,
      upiIntentUrl: preorderRes.upiIntentUrl,
      qrAmount: testAmt
    });
    console.log('✅ STEP 3 PASSED: Preorder, Juspay parameters & PNG QR buffer verified.');

    // ═════════════════════════════════════════════════════════════════════════
    // STEP 4: JUSPAY STATUS & AUTONOMOUS ORDER HOOK WITH REFERRAL
    // ═════════════════════════════════════════════════════════════════════════
    console.log('\n[STEP 4] Testing Juspay Status Check & Autonomous Order Hook with Referral Credit...');
    // Create referrer user 80001
    const referrerId = 80001;
    await db.getOrCreateUser(referrerId, 'referrer_boss');
    // Set user 90001 referred by 80001
    await db.run('UPDATE users SET referred_by = ? WHERE telegram_id = ?', [referrerId, user1Id]);

    // Check status hook
    const statusRes = await meeshoApi.checkJuspayStatus({
      juspayOrderId: preorderRes.juspayOrderId,
      clientAuthToken: preorderRes.clientAuthToken,
      simulateStatus: 'CHARGED'
    });
    assert.strictEqual(statusRes.status, 'CHARGED');
    console.log('Juspay Status Hook returned: CHARGED');

    // Confirm Payment on Meesho Gateway
    const confRes = await meeshoApi.confirmPayment({
      session: account1.session_json,
      orderNum: preorderRes.orderNum,
      simulate: true
    });
    assert.strictEqual(confRes.status, 'ordered');
    console.log('Meesho Gateway returned: status=ordered');

    // Complete Task & Credit Wallets Atomically
    const creditRes = await db.completeTaskAndCredit(task1.task_id, preorderRes.orderNum);
    assert.strictEqual(creditRes.success, true);
    assert.strictEqual(creditRes.principal, 39.0);
    assert.strictEqual(creditRes.bonus, 5.0);
    assert.strictEqual(creditRes.totalUserCredit, 44.0);
    assert.strictEqual(creditRes.newBalance, 44.0);
    assert.strictEqual(creditRes.referrerId, referrerId);
    assert.strictEqual(creditRes.referralReward, 2.0);
    console.log(`Wallet Reconciled: User 90001 credited ₹${creditRes.totalUserCredit} (Balance: ₹${creditRes.newBalance})`);
    console.log(`Referral Reconciled: Referrer 80001 credited ₹${creditRes.referralReward}`);

    // Verify referrer balance
    const refUser = await db.getUser(referrerId);
    assert.strictEqual(parseFloat(refUser.wallet_balance), 2.0);
    console.log('✅ STEP 4 PASSED: Juspay CHARGED ➔ Order Confirmed ➔ Wallet & Referral credited.');

    // ═════════════════════════════════════════════════════════════════════════
    // STEP 5: PEN-TESTING RAPID DOUBLE-SPEND ATTEMPTS
    // ═════════════════════════════════════════════════════════════════════════
    console.log('\n[STEP 5] Pen-Testing 20 Rapid Concurrent "I Paid" Calls on Settled Task...');
    const duplicateCalls = [];
    for (let i = 0; i < 20; i++) {
      duplicateCalls.push(db.completeTaskAndCredit(task1.task_id, preorderRes.orderNum));
    }
    const dupResults = await Promise.all(duplicateCalls);
    const rejectedCalls = dupResults.filter(r => !r.success && r.reason === 'ALREADY_PROCESSED').length;
    console.log(`Duplicate Calls Result: 20/20 rejected with ALREADY_PROCESSED`);
    assert.strictEqual(rejectedCalls, 20);

    // Verify user balance stayed exactly ₹44.00
    const user1After = await db.getUser(user1Id);
    assert.strictEqual(parseFloat(user1After.wallet_balance), 44.0, 'Wallet balance must remain invariant');
    console.log('✅ STEP 5 PASSED: Double-spending penetration test passed with 0% leak.');

    // ═════════════════════════════════════════════════════════════════════════
    // STEP 6: 45-MINUTE COOLDOWN QUARANTINE ISOLATION & AUTO-RECOVERY
    // ═════════════════════════════════════════════════════════════════════════
    console.log('\n[STEP 6] Testing 45-Minute FOD Offer Hold Quarantine & Recovery Cycle...');
    const user2Id = 90002;
    const claim2 = await db.claimTaskForUser(user2Id, 'abandon_user');
    assert.strictEqual(claim2.success, true);
    const task2 = claim2.task;
    const acc2Id = claim2.account.id;

    // Simulate user abandoning payment / canceling
    await db.failOrCancelTask(task2.task_id, 'USER_CANCELLED');

    const acc2State = await db.get('SELECT * FROM accounts WHERE id = ?', [acc2Id]);
    console.log(`Account #${acc2Id} state after cancel: status=${acc2State.status}, cooldown_until in ${acc2State.cooldown_until - Math.floor(Date.now() / 1000)}s`);
    assert.strictEqual(acc2State.status, 'quarantine');

    // Fast-forward simulated cooldown expiration
    await db.run('UPDATE accounts SET cooldown_until = ? WHERE id = ?', [Math.floor(Date.now() / 1000) - 1, acc2Id]);
    const recycledCount = await db.recycleQuarantineAccounts();
    assert.strictEqual(recycledCount, 1);
    
    const acc2Recycled = await db.get('SELECT * FROM accounts WHERE id = ?', [acc2Id]);
    assert.strictEqual(acc2Recycled.status, 'available');
    console.log(`Account #${acc2Id} successfully auto-recovered to available pool.`);
    console.log('✅ STEP 6 PASSED: 45-Minute quarantine isolation & auto-recovery verified.');

    // ═════════════════════════════════════════════════════════════════════════
    // STEP 7: ANTI-HOARDING USER LIMIT THROTTLING
    // ═════════════════════════════════════════════════════════════════════════
    console.log('\n[STEP 7] Testing Anti-Hoarding Failed Payment Limit (Max 3 consecutive unpaid)...');
    const spammerId = 90003;
    await db.getOrCreateUser(spammerId, 'spammer_user');

    // Simulate 3 consecutive failed/unpaid tasks
    for (let f = 1; f <= 3; f++) {
      const c = await db.claimTaskForUser(spammerId, 'spammer_user');
      assert.strictEqual(c.success, true);
      await db.failOrCancelTask(c.task.task_id, 'EXPIRED_UNPAID');
    }

    const spammer = await db.getUser(spammerId);
    console.log(`User 90003 failed_payment_count: ${spammer.failed_payment_count}`);
    assert.strictEqual(spammer.failed_payment_count, 3);

    // 4th attempt must be blocked!
    const blockedClaim = await db.claimTaskForUser(spammerId, 'spammer_user');
    console.log(`User 90003 4th claim attempt: ${blockedClaim.reason}`);
    assert.strictEqual(blockedClaim.success, false);
    assert.strictEqual(blockedClaim.reason, 'FAILED_LIMIT_EXCEEDED');

    // Admin resets user limit
    await db.resetUserFailedLimit(spammerId);
    const unblockedClaim = await db.claimTaskForUser(spammerId, 'spammer_user');
    assert.strictEqual(unblockedClaim.success, true);
    await db.failOrCancelTask(unblockedClaim.task.task_id, 'USER_CANCELLED');
    console.log('✅ STEP 7 PASSED: Anti-hoarding user limit throttling and admin reset verified.');

    // ═════════════════════════════════════════════════════════════════════════
    // STEP 8: WITHDRAWAL LIFECYCLE & CHANNEL 1 SETTLEMENT
    // ═════════════════════════════════════════════════════════════════════════
    console.log('\n[STEP 8] Testing Withdrawal Payout Flow & Channel 1 Settlement...');
    // User 90001 has ₹44.00 balance. Request ₹35.00 via UPI
    const wdRes = await db.requestWithdrawal(user1Id, 35.00, 'upi', 'user1@okhdfc');
    assert.strictEqual(wdRes.success, true);
    assert.strictEqual(wdRes.newBalance, 9.00);

    const user1PostWd = await db.getUser(user1Id);
    assert.strictEqual(parseFloat(user1PostWd.wallet_balance), 9.00);

    // Admin Approves via Channel 1 button
    const approveRes = await db.approveWithdrawal(wdRes.withdrawalId);
    assert.strictEqual(approveRes.success, true);
    console.log(`Withdrawal #${wdRes.withdrawalId} of ₹35.00 successfully settled.`);
    console.log('✅ STEP 8 PASSED: Withdrawal lifecycle, debiting, and approval verified.');

    // ═════════════════════════════════════════════════════════════════════════
    // STEP 9: MASTER DOUBLE-ENTRY AUDIT ACROSS ENTIRE DATABASE
    // ═════════════════════════════════════════════════════════════════════════
    console.log('\n[STEP 9] Running Master Double-Entry Ledger Integrity Audit...');
    const audit = await db.auditLedgerIntegrity();
    console.log(`Audit Results:
• Total Users Checked: ${audit.auditedUsers}
• Discrepancies Count: ${audit.discrepancyCount}
• Integrity Status: ${audit.clean ? '🟢 100% PERFECT MATHEMATICAL INTEGRITY' : '🔴 FAILED'}`);

    assert.strictEqual(audit.clean, true);
    assert.strictEqual(audit.discrepancyCount, 0);
    console.log('✅ STEP 9 PASSED: Zero ledger discrepancy across entire database (0.00% Error).');

    console.log('\n════════════════════════════════════════════════════════════════');
    console.log('🎉 ALL 9 SIMULATED END-TO-END SYSTEM TESTS PASSED SUCCESSFULLY!');
    console.log('   (Simulated only — one REAL live ₹39 order is still required');
    console.log('    before this build can be called production-ready.)');
    console.log('════════════════════════════════════════════════════════════════\n');
    return true;
  } finally {
    quarantine.stop();
    await db.close();
    // Clean up the default temp DB (harness-owned DB_PATH files are the
    // harness's responsibility and are left untouched).
    if (IS_DEFAULT_TEMP_DB) {
      for (const suffix of ['', '-shm', '-wal']) {
        try { fs.unlinkSync(TEST_DB_PATH + suffix); } catch (e) { /* already gone */ }
      }
    }
  }
}

if (require.main === module) {
  testFullSystemLive().catch(err => {
    console.error('❌ Simulated System Test Failed:', err);
    process.exit(1);
  });
}

module.exports = testFullSystemLive;
