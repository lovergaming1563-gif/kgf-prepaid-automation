// 16_kgf_prepaid_automation/tests/test_double_spend.js
const assert = require('assert');
const fs = require('fs');
const DatabaseEngine = require('../database');

async function runDoubleSpendTest() {
  console.log('\n--- [TEST 2] Double-Spending Prevention & Rapid "I Paid" Test ---');
  const testDbPath = './test_double_spend.db';
  if (fs.existsSync(testDbPath)) fs.unlinkSync(testDbPath);

  const db = new DatabaseEngine(testDbPath);
  await db.init();

  try {
    // 1. Setup Campaign & Account
    const campId = await db.createCampaign({
      productUrl: 'https://meesho.com/s/p/8hnwo5',
      bonusPayout: 10.0,
      maxQrAmount: 45.0
    });

    await db.addAccountsBatch([{ phone: '919876543210', uid: 9999, xo: 'test_token' }], campId);

    // 2. User claims task
    const testUserId = 77777;
    const claimRes = await db.claimTaskForUser(testUserId, 'rapid_payer');
    assert.strictEqual(claimRes.success, true);
    const taskId = claimRes.task.task_id;

    // Update with preorder details
    await db.updateTaskPreorder(taskId, {
      orderId: '357999888777666',
      juspayOrderId: 'jp_ord_test_double_spend',
      clientAuthToken: 'tok_test',
      upiIntentUrl: 'upi://pay?...',
      qrAmount: 39.0
    });

    // 3. Simulate 10 Rapid Concurrent "I Paid" Verification Invocations
    console.log('⚡ Firing 10 rapid simultaneous completeTaskAndCredit calls for taskId:', taskId);
    const promises = [];
    for (let i = 0; i < 10; i++) {
      promises.push(db.completeTaskAndCredit(taskId, '357999888777666'));
    }

    const results = await Promise.all(promises);

    // 4. Verify outcomes:
    // Exactly 1 call must succeed (success = true)
    // Exactly 9 calls must be rejected with 'ALREADY_PROCESSED'
    const successCount = results.filter(r => r.success).length;
    const rejectedCount = results.filter(r => !r.success && r.reason === 'ALREADY_PROCESSED').length;

    console.log(`Results: ${successCount} processed successfully, ${rejectedCount} rejected as already processed.`);
    assert.strictEqual(successCount, 1, 'Only exactly 1 "I Paid" call should succeed');
    assert.strictEqual(rejectedCount, 9, 'Remaining 9 calls must be cleanly rejected');

    // 5. Verify User Wallet Balance:
    // User wallet should be exactly ₹39 (principal) + ₹10 (bonus) = ₹49.00
    const user = await db.getUser(testUserId);
    console.log(`Final user wallet balance: ₹${user.wallet_balance}`);
    assert.strictEqual(parseFloat(user.wallet_balance), 49.0, 'Wallet balance must be exactly ₹49.00 (Zero double-credit)');

    // 6. Verify Ledger Entries Count:
    // Exactly 2 ledger entries (1 principal, 1 bonus)
    const ledger = await db.all('SELECT * FROM ledger WHERE user_id = ?', [testUserId]);
    console.log(`Total ledger entries created: ${ledger.length}`);
    assert.strictEqual(ledger.length, 2, 'Exactly 2 ledger rows should exist');

    console.log('✅ Double-Spending Test Passed with 0% double-credit.');
    return true;
  } finally {
    await db.close();
    if (fs.existsSync(testDbPath)) fs.unlinkSync(testDbPath);
    try { fs.unlinkSync(testDbPath + '-wal'); } catch(e){}
    try { fs.unlinkSync(testDbPath + '-shm'); } catch(e){}
  }
}

if (require.main === module) {
  runDoubleSpendTest().catch(err => {
    console.error('❌ Test failed:', err);
    process.exit(1);
  });
}

module.exports = runDoubleSpendTest;
