// 16_kgf_prepaid_automation/tests/test_withdrawal_flow.js
const assert = require('assert');
const fs = require('fs');
const DatabaseEngine = require('../database');

async function runWithdrawalFlowTest() {
  console.log('\n--- [TEST 6] End-to-End Withdrawal Flow & Channel 1 Settlement Test ---');
  const testDbPath = './test_wd.db';
  if (fs.existsSync(testDbPath)) fs.unlinkSync(testDbPath);

  const db = new DatabaseEngine(testDbPath);
  await db.init();

  try {
    const testUserId = 88888;
    await db.getOrCreateUser(testUserId, 'wd_user');

    // 1. Manually seed wallet balance with ₹150.00 via initial credit
    await db.run('UPDATE users SET wallet_balance = 150.00 WHERE telegram_id = ?', [testUserId]);
    await db.run(
      'INSERT INTO ledger (user_id, entry_type, amount, balance_after, reference_id, created_at) VALUES (?, "CREDIT_TASK_BONUS", 150.00, 150.00, "SEED", ?)',
      [testUserId, Math.floor(Date.now() / 1000)]
    );

    let user = await db.getUser(testUserId);
    assert.strictEqual(parseFloat(user.wallet_balance), 150.00);

    // 2. Request ₹50.00 Withdrawal via UPI
    console.log('User submits ₹50 UPI withdrawal request...');
    const req1 = await db.requestWithdrawal(testUserId, 50.00, 'upi', 'user@okaxis');
    assert.strictEqual(req1.success, true);
    assert.strictEqual(req1.amount, 50.00);
    assert.strictEqual(req1.newBalance, 100.00);

    // Verify wallet balance immediately debited to prevent double-spending
    user = await db.getUser(testUserId);
    assert.strictEqual(parseFloat(user.wallet_balance), 100.00, 'Wallet must be debited to ₹100.00 immediately');

    // Verify pending withdrawal record in database
    let wdRecord = await db.get('SELECT * FROM withdrawals WHERE id = ?', [req1.withdrawalId]);
    assert.strictEqual(wdRecord.status, 'pending');
    assert.strictEqual(wdRecord.method, 'upi');

    // Verify Ledger Debit
    const debitEntry = await db.get('SELECT * FROM ledger WHERE reference_id = ?', [`WD_${req1.withdrawalId}`]);
    assert.strictEqual(debitEntry.entry_type, 'DEBIT_WITHDRAWAL');
    assert.strictEqual(parseFloat(debitEntry.amount), 50.00);
    assert.strictEqual(parseFloat(debitEntry.balance_after), 100.00);

    // 3. Admin clicks [ ✅ Mark Paid ] on Channel 1 Card
    console.log(`Admin approves Withdrawal #${req1.withdrawalId} via Channel 1 button...`);
    const approveRes = await db.approveWithdrawal(req1.withdrawalId);
    assert.strictEqual(approveRes.success, true);

    wdRecord = await db.get('SELECT * FROM withdrawals WHERE id = ?', [req1.withdrawalId]);
    assert.strictEqual(wdRecord.status, 'approved');
    assert.ok(wdRecord.processed_at > 0);

    // 4. User requests another ₹50.00 Withdrawal via Bank
    console.log('User submits ₹50 Bank withdrawal request...');
    const req2 = await db.requestWithdrawal(testUserId, 50.00, 'bank', 'Acc: 9876543210, IFSC: SBIN0001234, Name: WD User');
    assert.strictEqual(req2.success, true);
    assert.strictEqual(req2.newBalance, 50.00);

    // 5. Admin rejects and refunds withdrawal (simulating [ ❌ Reject ] on Channel 1 Card)
    console.log(`Admin rejects Withdrawal #${req2.withdrawalId} due to invalid IFSC. Triggering refund...`);
    const rejectRes = await db.rejectWithdrawal(req2.withdrawalId, 'Invalid IFSC');
    assert.strictEqual(rejectRes.success, true);
    assert.strictEqual(rejectRes.newBalance, 100.00, 'Wallet must be refunded back to ₹100.00');

    // Verify Rollback Ledger Entry
    const rollbackEntry = await db.get('SELECT * FROM ledger WHERE reference_id = ?', [`WD_REJECT_${req2.withdrawalId}`]);
    assert.strictEqual(rollbackEntry.entry_type, 'ROLLBACK_CREDIT');
    assert.strictEqual(parseFloat(rollbackEntry.amount), 50.00);
    assert.strictEqual(parseFloat(rollbackEntry.balance_after), 100.00);

    // 6. Test Policy Restrictions:
    // A) Below Minimum Withdrawal (₹15 < ₹30)
    console.log('Testing withdrawal below minimum threshold (₹15 < ₹30)...');
    const lowWd = await db.requestWithdrawal(testUserId, 15.00, 'upi', 'user@upi');
    assert.strictEqual(lowWd.success, false);
    assert.strictEqual(lowWd.reason, 'BELOW_MINIMUM');

    // B) Method Disabled Toggle Test
    console.log('Testing method toggle: Admin disables UPI...');
    await db.setSetting('upi_enabled', '0');
    const disabledWd = await db.requestWithdrawal(testUserId, 40.00, 'upi', 'user@upi');
    assert.strictEqual(disabledWd.success, false);
    assert.strictEqual(disabledWd.reason, 'METHOD_DISABLED');

    console.log('✅ End-to-End Withdrawal Flow Test Passed with 100% financial accuracy.');
    return true;
  } finally {
    await db.close();
    if (fs.existsSync(testDbPath)) fs.unlinkSync(testDbPath);
    try { fs.unlinkSync(testDbPath + '-wal'); } catch(e){}
    try { fs.unlinkSync(testDbPath + '-shm'); } catch(e){}
  }
}

if (require.main === module) {
  runWithdrawalFlowTest().catch(err => {
    console.error('❌ Test failed:', err);
    process.exit(1);
  });
}

module.exports = runWithdrawalFlowTest;
