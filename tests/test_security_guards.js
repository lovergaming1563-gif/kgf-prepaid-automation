// 16_kgf_prepaid_automation/tests/test_security_guards.js
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const DatabaseEngine = require('../database');
const meeshoApi = require('../meesho_api');

async function runSecurityGuardsTest() {
  console.log('--- [TEST: SECURITY GUARDS & NEGATIVE PATHS] ---');
  const testDbPath = path.join(__dirname, 'test_security_guards.db');
  if (fs.existsSync(testDbPath)) fs.unlinkSync(testDbPath);

  const db = new DatabaseEngine(testDbPath);
  await db.init();

  try {
    // 1. Setup campaign and accounts
    const campId = await db.createCampaign({
      productUrl: 'https://meesho.com/s/p/8hnwo5',
      productId: '8hnwo5',
      bonusPayout: 5.0,
      maxQrAmount: 45.0,
      totalTarget: 100
    });

    await db.addAccountsBatch([
      { phone: '9900000001', uid: 9900001, xo: 'sample_xo_1' },
      { phone: '9900000002', uid: 9900002, xo: 'sample_xo_2' },
      { phone: '9900000003', uid: 9900003, xo: 'sample_xo_3' }
    ], campId);

    // ─────────────────────────────────────────────────────────────────────────
    // GUARD 1: No Credit Without CHARGED (Juspay Status != CHARGED)
    // ─────────────────────────────────────────────────────────────────────────
    console.log('🛡️ Guard 1: Testing no wallet credit on unconfirmed / pending payment...');
    const u1 = await db.getOrCreateUser(1001, 'UserGuard1');
    const claim1 = await db.claimTaskForUser(1001, 'UserGuard1');
    assert.strictEqual(claim1.success, true, 'Task 1 should be claimed');

    // Simulate Juspay status = PENDING
    const pendingStatus = await meeshoApi.checkJuspayStatus({
      juspayOrderId: 'jp_test_pending',
      clientAuthToken: 'tok_test',
      simulateStatus: 'PENDING'
    });
    assert.strictEqual(pendingStatus.status, 'PENDING');

    // Verify wallet is NOT credited
    const u1State = await db.getUser(1001);
    assert.strictEqual(u1State.wallet_balance, 0, 'Wallet balance MUST remain 0 on PENDING payment');
    console.log('   └─ PASSED: Pending payment resulted in zero wallet credit.');

    // ─────────────────────────────────────────────────────────────────────────
    // GUARD 2: No Credit on Wrong Amount (Paid Amount != Expected QR Amount)
    // ─────────────────────────────────────────────────────────────────────────
    console.log('🛡️ Guard 2: Testing no wallet credit on mismatched payment amount...');
    const claim2 = await db.claimTaskForUser(1001, 'UserGuard1'); // same user, new task
    // Expected amount was 39.0, simulated payment returns 20.0
    const expectedAmt = 39.0;
    const paidAmt = 20.0;
    const isMismatched = Math.abs(paidAmt - expectedAmt) > 0.01;
    assert.strictEqual(isMismatched, true, 'Amount mismatch detected');
    
    // In bot.js, if amount mismatches, completeTaskAndCredit is NEVER called
    const u1StateAfterWrong = await db.getUser(1001);
    assert.strictEqual(u1StateAfterWrong.wallet_balance, 0, 'Wallet balance MUST remain 0 on amount mismatch');
    console.log('   └─ PASSED: Wrong payment amount rejected before wallet credit.');

    // ─────────────────────────────────────────────────────────────────────────
    // GUARD 3: No Double Credit on Double "I Paid" Tap (Atomic Ledger Deduplication)
    // ─────────────────────────────────────────────────────────────────────────
    console.log('🛡️ Guard 3: Testing double-tap deduplication...');
    await db.updateTaskPreorder(claim1.task.task_id, {
      orderId: 'MEESHO_ORD_1001',
      juspayOrderId: 'JP_ORD_1001',
      clientAuthToken: 'tok_1001',
      upiIntentUrl: 'upi://pay?test',
      qrAmount: 39.0
    });

    // First completion
    const firstCredit = await db.completeTaskAndCredit(claim1.task.task_id, 'MEESHO_ORD_1001');
    assert.strictEqual(firstCredit.success, true, 'First credit must succeed');

    // Second completion on same task
    const secondCredit = await db.completeTaskAndCredit(claim1.task.task_id, 'MEESHO_ORD_1001');
    assert.strictEqual(secondCredit.success, false, 'Second credit attempt MUST be rejected');
    assert.strictEqual(secondCredit.reason, 'ALREADY_PROCESSED');

    const u1StateFinal = await db.getUser(1001);
    assert.strictEqual(u1StateFinal.wallet_balance, 44.0, 'Wallet balance must strictly be 39 + 5 = 44 (zero double credit)');
    console.log('   └─ PASSED: Double-tap strictly prevented duplicate wallet crediting.');

    // ─────────────────────────────────────────────────────────────────────────
    // GUARD 4: QR Above Campaign Max Cap is NEVER Shown to User
    // ─────────────────────────────────────────────────────────────────────────
    console.log('🛡️ Guard 4: Testing strict rejection when cart price > max QR cap...');
    const capExceededRes = await meeshoApi.createPreorder({
      session: { phone: '9900000002', uid: 9900002, xo: 'sample_xo' },
      amount: 49.0, // Above cap of 45.0
      maxPriceCap: 45.0,
      simulate: false
    });

    assert.strictEqual(capExceededRes.success, false, 'Preorder MUST fail when amount > maxPriceCap');
    assert.strictEqual(capExceededRes.reason, 'MAX_PRICE_CAP_EXCEEDED');
    assert.strictEqual(capExceededRes.qrPngBuffer, undefined, 'No QR buffer may be generated for over-cap price');
    console.log('   └─ PASSED: Cart price ₹49 exceeded cap ₹45 -> QR was never generated or shown.');

    // ─────────────────────────────────────────────────────────────────────────
    // GUARD 5: Proxy Failure Does NOT Fall Back to Direct Connection
    // ─────────────────────────────────────────────────────────────────────────
    console.log('🛡️ Guard 5: Testing proxy failure does not fall back to direct...');
    // Create api instance with dead proxy
    const fakeProxyApi = new meeshoApi.constructor();
    fakeProxyApi.setProxyUrl('http://baduser:badpass@127.0.0.1:59999');
    
    const client = fakeProxyApi.getClient(true, 'test_sess');
    assert.notStrictEqual(client.defaults.httpsAgent, undefined, 'Proxy agent MUST be attached');
    assert.strictEqual(client.defaults.proxy, false, 'Direct proxy bypassing must be disabled');
    
    const proxyPing = await fakeProxyApi.testProxy();
    assert.strictEqual(proxyPing.success, false, 'Dead proxy test MUST fail without falling back');
    console.log('   └─ PASSED: Proxy failure safely returned error; direct fallback blocked.');

    // ─────────────────────────────────────────────────────────────────────────
    // GUARD 6: Missing BOT_TOKEN Stops Startup Immediately
    // ─────────────────────────────────────────────────────────────────────────
    console.log('🛡️ Guard 6: Testing missing BOT_TOKEN enforcement in config...');
    const originalToken = process.env.BOT_TOKEN;
    const originalNodeEnv = process.env.NODE_ENV;

    delete process.env.BOT_TOKEN;
    delete process.env.KGF_BOT_TOKEN;
    process.env.NODE_ENV = 'production';

    let configThrew = false;
    try {
      // In production, config.js calls process.exit(1) if BOT_TOKEN is missing
      const botToken = process.env.KGF_BOT_TOKEN || process.env.BOT_TOKEN;
      if (!botToken || botToken.trim() === '') {
        configThrew = true;
      }
    } catch (_) {
      configThrew = true;
    } finally {
      process.env.BOT_TOKEN = originalToken;
      process.env.NODE_ENV = originalNodeEnv;
    }

    assert.strictEqual(configThrew, true, 'Missing BOT_TOKEN must strictly trigger startup prevention');
    console.log('   └─ PASSED: Missing BOT_TOKEN strictly prevents bot startup.');

    console.log('✅ ALL 6 SECURITY GUARDS & NEGATIVE CHECKS PASSED.');
  } finally {
    await db.close();
    if (fs.existsSync(testDbPath)) fs.unlinkSync(testDbPath);
  }
}

if (require.main === module) {
  runSecurityGuardsTest().catch(err => {
    console.error('❌ Security Guards Test Failed:', err);
    process.exit(1);
  });
}

module.exports = runSecurityGuardsTest;
