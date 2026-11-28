// 16_kgf_prepaid_automation/tests/test_max_price_cap.js
const assert = require('assert');
const fs = require('fs');
const DatabaseEngine = require('../database');
const meeshoApi = require('../meesho_api');

async function runMaxPriceCapTest() {
  console.log('\n--- [TEST 4] Maximum QR Price Cap Enforcement Test ---');
  const testDbPath = './test_price_cap.db';
  if (fs.existsSync(testDbPath)) fs.unlinkSync(testDbPath);

  const db = new DatabaseEngine(testDbPath);
  await db.init();

  try {
    // 1. Setup Campaign with Strict Max Price Cap = ₹45.00
    const maxCap = 45.0;
    const campId = await db.createCampaign({
      productUrl: 'https://meesho.com/s/p/8hnwo5',
      bonusPayout: 5.0,
      maxQrAmount: maxCap
    });

    await db.addAccountsBatch([
      { phone: '919000000001', uid: 8881, xo: 'tok1' },
      { phone: '919000000002', uid: 8882, xo: 'tok2' }
    ], campId);

    // 2. User claims task
    const userId = 99001;
    const claimRes = await db.claimTaskForUser(userId, 'cap_tester');
    assert.strictEqual(claimRes.success, true);
    const taskId = claimRes.task.task_id;
    const accountId = claimRes.account.id;

    // 3. Scenario A: Item cart amount is ₹58.00 (Exceeds ₹45 cap!)
    const highAmount = 58.0;
    console.log(`Testing preorder creation with high cart rate: ₹${highAmount} (Cap: ₹${maxCap})...`);

    const preorderRes = await meeshoApi.createPreorder({
      session: claimRes.account.session_json,
      amount: highAmount,
      maxPriceCap: maxCap,
      simulate: true
    });

    console.log(`Preorder result: success=${preorderRes.success}, reason=${preorderRes.reason}`);
    assert.strictEqual(preorderRes.success, false, 'Preorder must fail when amount > maxPriceCap');
    assert.strictEqual(preorderRes.reason, 'MAX_PRICE_CAP_EXCEEDED');

    // System fails task and quarantines the account
    await db.failOrCancelTask(taskId, 'PRICE_CAP_EXCEEDED');

    // 4. Verify Account Quarantined:
    const acc = await db.get('SELECT * FROM accounts WHERE id = ?', [accountId]);
    console.log(`Violating Account #${accountId} status: ${acc.status}`);
    assert.strictEqual(acc.status, 'quarantine', 'Account must be quarantined after price cap violation');

    // 5. Scenario B: Valid cart amount within cap (₹38.00 <= ₹45.00)
    console.log(`Testing preorder creation with compliant rate: ₹38.00 (Cap: ₹${maxCap})...`);
    const claimRes2 = await db.claimTaskForUser(userId, 'cap_tester');
    assert.strictEqual(claimRes2.success, true);
    
    const validPreorder = await meeshoApi.createPreorder({
      session: claimRes2.account.session_json,
      amount: 38.0,
      maxPriceCap: maxCap,
      simulate: true
    });

    assert.strictEqual(validPreorder.success, true, 'Preorder must succeed when amount <= maxPriceCap');
    assert.ok(validPreorder.qrPngBuffer.length > 0, 'QR Buffer must be generated');

    console.log('✅ Maximum QR Price Cap Test Passed with 100% margin protection.');
    return true;
  } finally {
    await db.close();
    if (fs.existsSync(testDbPath)) fs.unlinkSync(testDbPath);
    try { fs.unlinkSync(testDbPath + '-wal'); } catch(e){}
    try { fs.unlinkSync(testDbPath + '-shm'); } catch(e){}
  }
}

if (require.main === module) {
  runMaxPriceCapTest().catch(err => {
    console.error('❌ Test failed:', err);
    process.exit(1);
  });
}

module.exports = runMaxPriceCapTest;
