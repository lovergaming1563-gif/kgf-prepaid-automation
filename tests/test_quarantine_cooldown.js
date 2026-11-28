// 16_kgf_prepaid_automation/tests/test_quarantine_cooldown.js
const assert = require('assert');
const fs = require('fs');
const DatabaseEngine = require('../database');
const QuarantineEngine = require('../quarantine');

async function runQuarantineCooldownTest() {
  console.log('\n--- [TEST 3] 45-Minute Cooldown & Quarantine Isolation Test ---');
  const testDbPath = './test_quarantine.db';
  if (fs.existsSync(testDbPath)) fs.unlinkSync(testDbPath);

  const db = new DatabaseEngine(testDbPath);
  await db.init();
  const quarantine = new QuarantineEngine(db);

  try {
    // 1. Setup Campaign & 1 Account
    const campId = await db.createCampaign({
      productUrl: 'https://meesho.com/s/p/8hnwo5',
      bonusPayout: 5.0,
      maxQrAmount: 45.0
    });

    await db.addAccountsBatch([{ phone: '919111222333', uid: 5555, xo: 'test_token' }], campId);

    // 2. User 1 claims task
    const user1Id = 1001;
    const claim1 = await db.claimTaskForUser(user1Id, 'user1');
    assert.strictEqual(claim1.success, true);
    const taskId1 = claim1.task.task_id;
    const accountId = claim1.account.id;

    // 3. User 1 cancels / abandons payment (or payment fails)
    console.log(`User 1 abandons/cancels Task ${taskId1}. Triggering failOrCancelTask...`);
    const cancelRes = await db.failOrCancelTask(taskId1, 'USER_CANCELLED');
    assert.strictEqual(cancelRes.success, true);

    // 4. Verify Account State in DB:
    // Status must be 'quarantine' and cooldown_until must be approximately now + 45 minutes
    const now = Math.floor(Date.now() / 1000);
    const accState = await db.get('SELECT * FROM accounts WHERE id = ?', [accountId]);
    console.log(`Account #${accountId} status: ${accState.status}, Cooldown until: ${accState.cooldown_until} (in ${accState.cooldown_until - now}s)`);
    assert.strictEqual(accState.status, 'quarantine');
    assert.ok(accState.cooldown_until > now + (40 * 60), 'Cooldown should be around 45 mins in the future');

    // 5. User 2 immediately tries to claim task
    console.log('User 2 attempts to claim task while account is quarantined...');
    const user2Id = 1002;
    const claim2 = await db.claimTaskForUser(user2Id, 'user2');
    console.log(`User 2 claim result: ${claim2.success ? 'CLAIMED' : claim2.reason}`);
    assert.strictEqual(claim2.success, false, 'User 2 claim must fail');
    assert.strictEqual(claim2.reason, 'NO_ACCOUNTS_AVAILABLE', 'Account in quarantine must be skipped');

    // 6. Fast-forward / simulate cooldown expiration
    console.log('Simulating time travel: Setting account cooldown_until to past...');
    await db.run('UPDATE accounts SET cooldown_until = ? WHERE id = ?', [now - 10, accountId]);

    // Run Quarantine Maintenance Cycle (Recycle accounts)
    const recycled = await db.recycleQuarantineAccounts();
    console.log(`Recycled accounts: ${recycled}`);
    assert.strictEqual(recycled, 1, 'Account should be recycled');

    const accStateAfter = await db.get('SELECT * FROM accounts WHERE id = ?', [accountId]);
    assert.strictEqual(accStateAfter.status, 'available', 'Account must now be available');

    // 7. User 2 tries to claim again after cooldown has expired
    console.log('User 2 re-attempts to claim task after cooldown expired...');
    const claim3 = await db.claimTaskForUser(user2Id, 'user2');
    assert.strictEqual(claim3.success, true, 'User 2 must successfully claim recycled account');
    assert.strictEqual(claim3.account.id, accountId, 'Claimed account must be the recycled account');

    console.log('✅ 45-Minute Cooldown & Quarantine Test Passed with 100% offer protection.');
    return true;
  } finally {
    quarantine.stop();
    await db.close();
    if (fs.existsSync(testDbPath)) fs.unlinkSync(testDbPath);
    try { fs.unlinkSync(testDbPath + '-wal'); } catch(e){}
    try { fs.unlinkSync(testDbPath + '-shm'); } catch(e){}
  }
}

if (require.main === module) {
  runQuarantineCooldownTest().catch(err => {
    console.error('❌ Test failed:', err);
    process.exit(1);
  });
}

module.exports = runQuarantineCooldownTest;
