// 16_kgf_prepaid_automation/tests/test_ledger_integrity.js
const assert = require('assert');
const fs = require('fs');
const DatabaseEngine = require('../database');

async function runLedgerIntegrityTest() {
  console.log('\n--- [TEST 5] 1,000 Micro-Transactions Double-Entry Ledger Audit ---');
  const testDbPath = './test_ledger.db';
  if (fs.existsSync(testDbPath)) fs.unlinkSync(testDbPath);

  const db = new DatabaseEngine(testDbPath);
  await db.init();

  try {
    // 1. Setup Campaign
    const campId = await db.createCampaign({
      productUrl: 'https://meesho.com/s/p/8hnwo5',
      bonusPayout: 5.0,
      maxQrAmount: 45.0
    });

    // 2. Setup 10 Users with referral tree
    const userIds = [5001, 5002, 5003, 5004, 5005, 5006, 5007, 5008, 5009, 5010];
    for (let i = 0; i < userIds.length; i++) {
      const uId = userIds[i];
      const refId = i > 0 ? userIds[i - 1] : 0; // Each user referred by previous user
      await db.getOrCreateUser(uId, `user_${uId}`, refId);
    }

    // 3. Populate 1,000 accounts for the simulation
    console.log('Generating 1,000 accounts for high-velocity simulation...');
    const accounts = [];
    for (let a = 1; a <= 1000; a++) {
      accounts.push({
        phone: `9197000${a.toString().padStart(5, '0')}`,
        uid: 50000 + a,
        xo: `tok_${a}`
      });
    }
    await db.addAccountsBatch(accounts, campId);

    // 4. Execute 1,000 diverse micro-transactions:
    // Task credits (Principal + Bonus + Referral), Withdrawals (Debits), and Rollbacks
    console.log('⚡ Executing 1,000 atomic transactions across 10 users...');
    const startTime = Date.now();

    for (let t = 1; t <= 1000; t++) {
      // Pick random user
      const userIdx = Math.floor(Math.random() * userIds.length);
      const uId = userIds[userIdx];

      // Claim Task
      const claim = await db.claimTaskForUser(uId, `user_${uId}`);
      if (!claim.success) continue;

      const taskId = claim.task.task_id;
      const qrAmt = 30.0 + (t % 15); // ₹30 to ₹44
      await db.updateTaskPreorder(taskId, {
        orderId: `ORD_${t}`,
        juspayOrderId: `JP_${t}`,
        clientAuthToken: `TOK_${t}`,
        upiIntentUrl: 'upi://pay?...',
        qrAmount: qrAmt
      });

      // Complete Task & Credit Wallet
      await db.completeTaskAndCredit(taskId, `ORD_${t}`);

      // Every 10th transaction, simulate a withdrawal request
      if (t % 10 === 0) {
        const user = await db.getUser(uId);
        if (user.wallet_balance >= 30.0) {
          const wdAmt = 30.0;
          const wdRes = await db.requestWithdrawal(uId, wdAmt, 'upi', `${uId}@upi`);
          
          // Every 30th transaction, simulate an admin rejection & refund
          if (t % 30 === 0 && wdRes.success) {
            await db.rejectWithdrawal(wdRes.withdrawalId, 'Test Refund');
          } else if (wdRes.success) {
            await db.approveWithdrawal(wdRes.withdrawalId);
          }
        }
      }
    }

    const elapsedMs = Date.now() - startTime;
    console.log(`⏱️ Completed 1,000 micro-transactions in ${elapsedMs}ms (${(1000 / (elapsedMs / 1000)).toFixed(1)} ops/sec).`);

    // 5. Rigorous Double-Entry Ledger Integrity Audit
    console.log('🔍 Running atomic double-entry reconciliation across all user accounts...');
    const audit = await db.auditLedgerIntegrity();

    console.log(`Audit Summary:
• Users Audited: ${audit.auditedUsers}
• Discrepancies Found: ${audit.discrepancyCount}
• Integrity Status: ${audit.clean ? '🟢 100% PERFECT' : '🔴 FAILED'}`);

    if (!audit.clean) {
      console.error('Discrepancy Details:', audit.discrepancies);
    }

    assert.strictEqual(audit.clean, true, 'Zero ledger discrepancy: SUM(ledger entries) must equal user.wallet_balance exactly');
    assert.strictEqual(audit.discrepancyCount, 0, 'Discrepancy count must be 0');

    console.log('✅ Double-Entry Ledger Integrity Test Passed with 0.00% discrepancy.');
    return true;
  } finally {
    await db.close();
    if (fs.existsSync(testDbPath)) fs.unlinkSync(testDbPath);
    try { fs.unlinkSync(testDbPath + '-wal'); } catch(e){}
    try { fs.unlinkSync(testDbPath + '-shm'); } catch(e){}
  }
}

if (require.main === module) {
  runLedgerIntegrityTest().catch(err => {
    console.error('❌ Test failed:', err);
    process.exit(1);
  });
}

module.exports = runLedgerIntegrityTest;
