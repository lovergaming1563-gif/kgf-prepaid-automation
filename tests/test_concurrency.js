// 16_kgf_prepaid_automation/tests/test_concurrency.js
const assert = require('assert');
const fs = require('fs');
const DatabaseEngine = require('../database');

async function runConcurrencyTest() {
  console.log('\n--- [TEST 1] Concurrency & Race Condition Stress Test ---');
  const testDbPath = './test_concurrency.db';
  if (fs.existsSync(testDbPath)) fs.unlinkSync(testDbPath);

  const db = new DatabaseEngine(testDbPath);
  await db.init();

  try {
    // 1. Setup Active Campaign
    const campId = await db.createCampaign({
      productUrl: 'https://meesho.com/s/p/8hnwo5',
      productId: '8hnwo5',
      bonusPayout: 5.0,
      maxQrAmount: 45.0,
      totalTarget: 100
    });

    // 2. Add 20 unique accounts into pool
    const accounts = [];
    for (let i = 1; i <= 20; i++) {
      accounts.push({
        phone: `9198765000${i.toString().padStart(2, '0')}`,
        uid: 1000 + i,
        xo: `xo_token_${i}`
      });
    }
    const batchRes = await db.addAccountsBatch(accounts, campId);
    assert.strictEqual(batchRes.added, 20, 'Expected 20 accounts added to pool');

    // 3. Simulate 50 concurrent users requesting tasks simultaneously
    console.log('⚡ Firing 50 simultaneous claimTaskForUser requests...');
    const userPromises = [];
    for (let u = 1; u <= 50; u++) {
      userPromises.push(db.claimTaskForUser(2000 + u, `user_${u}`));
    }

    const results = await Promise.all(userPromises);

    // 4. Verify outcomes:
    // Exactly 20 requests must succeed (since pool has 20 accounts)
    // Exactly 30 requests must fail with 'NO_ACCOUNTS_AVAILABLE'
    const successCount = results.filter(r => r.success).length;
    const failedCount = results.filter(r => !r.success && r.reason === 'NO_ACCOUNTS_AVAILABLE').length;

    console.log(`Results: ${successCount} tasks claimed, ${failedCount} cleanly rejected due to pool exhaustion.`);
    assert.strictEqual(successCount, 20, 'Exactly 20 tasks should be claimed');
    assert.strictEqual(failedCount, 30, 'Exactly 30 tasks should be rejected');

    // 5. Verify Zero Duplicate Account Assignments
    const claimedAccountIds = results.filter(r => r.success).map(r => r.account.id);
    const uniqueClaimed = new Set(claimedAccountIds);
    assert.strictEqual(uniqueClaimed.size, 20, 'Zero duplicate account assignments: All 20 accounts must be unique');

    console.log('✅ Concurrency & Race Condition Test Passed with 0% race condition.');
    return true;
  } finally {
    await db.close();
    if (fs.existsSync(testDbPath)) fs.unlinkSync(testDbPath);
    try { fs.unlinkSync(testDbPath + '-wal'); } catch(e){}
    try { fs.unlinkSync(testDbPath + '-shm'); } catch(e){}
  }
}

if (require.main === module) {
  runConcurrencyTest().catch(err => {
    console.error('❌ Test failed:', err);
    process.exit(1);
  });
}

module.exports = runConcurrencyTest;
