// 16_kgf_prepaid_automation/tests/test_audit_fixes.js
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const DatabaseEngine = require('../database');
const meeshoApi = require('../meesho_api');
const TaskPrewarmer = require('../prewarmer');
const ui = require('../ui');

async function runAuditFixesTest() {
  console.log('\n--- [TEST 10] Audit Fixes Verification (P0, P1, P2 & Proxy-Down Simulation) ---');
  const testDbPath = path.join(__dirname, 'test_audit_fixes.db');
  if (fs.existsSync(testDbPath)) fs.unlinkSync(testDbPath);

  const db = new DatabaseEngine(testDbPath);
  await db.init();

  const origProxyUrl = meeshoApi.proxyUrl;
  const origProxyEnabled = meeshoApi.proxyEnabled;

  try {
    // 1. UI: No upi:// in URL buttons, copy_text present, countdown on task card, no custom emoji / small-caps
    console.log('🔹 Check 1: UI buttons, copy_text, countdown & clean typography...');
    const upiUrl = 'upi://pay?pa=meesho@icici&pn=Meesho&am=39.00&cu=INR&tr=35712345';
    const kb = ui.makeTaskInlineKeyboard('TASK_UI_1', upiUrl);
    const flatBtns = kb.inline_keyboard.flat();
    assert.strictEqual(flatBtns.some(b => b.url && b.url.startsWith('upi://')), false, 'upi:// MUST NEVER be placed in Telegram button url');
    assert.strictEqual(flatBtns.some(b => b.copy_text && b.copy_text.text === upiUrl), true, 'copy_text button must carry UPI intent');
    const strippedBtn = ui.btn('Test', null, upiUrl);
    assert.strictEqual(strippedBtn.url, undefined, 'ui.btn must strip upi:// URLs');

    const expiresAt = Math.floor(Date.now() / 1000) + 540;
    const taskCard = ui.buildTaskCard({ taskId: 'TASK_UI_1', orderRef: 'CB-ORD-101', amount: 39, bonus: 5, expiresAt, upiIntentUrl: upiUrl });
    assert.ok(taskCard.includes('Expires In:'), 'Task card must display countdown timer');
    assert.ok(taskCard.includes('IST'), 'Task card must display IST expiry');

    const mainKb = ui.makeMainMenuInlineKeyboard();
    assert.strictEqual(mainKb.inline_keyboard.flat().some(b => b.icon_custom_emoji_id), false, 'No blank custom emoji IDs on buttons');
    const mainCard = ui.buildMainMenuRichCard({ user: { wallet_balance: 100, total_tasks_done: 2 }, bonus: 5, referralReward: 2, poolCount: 10 });
    assert.ok(mainCard.fallbackHtml.includes('<pre>'), 'Main card fallbackHtml must render monospace <pre> table');
    assert.strictEqual(/[ᴀʙᴄᴅᴇꜰɢʜɪᴊᴋʟᴍɴᴏᴘǫʀᴛᴜᴠᴡʏᴢ]/.test(mainCard.fallbackHtml), false, 'No fragile Unicode small-caps');

    // 2. Setup campaign & valid/corrupt accounts
    const campId = await db.createCampaign({
      productUrl: 'https://meesho.com/s/p/8hnwo5',
      productId: '8hnwo5',
      bonusPayout: 5.0,
      maxQrAmount: 45.0,
      totalTarget: 100,
      addressJson: JSON.stringify({ name: 'Test', mobile: '9876543210', pincode: '110001', city: 'Delhi', state: 'Delhi', line1: 'Line 1' })
    });

    await db.addAccountsBatch([
      { phone: '9000000001', uid: 10001, xo: 'xo_valid_1' },
      { phone: '9000000002', uid: 10002, xo: 'xo_valid_2' },
      { phone: '9000000003', uid: 10003, xo: 'xo_valid_3' }
    ], campId);
    // Insert a corrupt row directly and ensure claimTaskForUser never picks it
    await db.run(
      'INSERT INTO accounts (phone, session_json, campaign_id, status) VALUES (?, ?, ?, "available")',
      ['9000000099', '1jF+corrupt_non_json', campId]
    );

    // 3. Amount mismatch & Duplicate UTR protection
    console.log('🔹 Check 2: Amount mismatch & Duplicate UTR protection...');
    const c1 = await db.claimTaskForUser(5001, 'u5001');
    assert.strictEqual(c1.success, true);
    assert.ok(c1.account.session_json.startsWith('{'), 'Corrupt account must not be claimed');
    await db.updateTaskPreorder(c1.task.task_id, {
      orderId: 'ORD_5001',
      juspayOrderId: 'JP_5001',
      clientAuthToken: 'TOK_5001',
      upiIntentUrl: upiUrl,
      qrAmount: 39.0
    });

    const wrongAmtRes = await db.completeTaskAndCredit(c1.task.task_id, 'ORD_5001', 'UTR_11111', 10.0);
    assert.strictEqual(wrongAmtRes.success, false);
    assert.strictEqual(wrongAmtRes.reason, 'AMOUNT_MISMATCH');

    const okCredit = await db.completeTaskAndCredit(c1.task.task_id, 'ORD_5001', 'UTR_11111', 39.0);
    assert.strictEqual(okCredit.success, true);

    const c2 = await db.claimTaskForUser(5002, 'u5002');
    assert.strictEqual(c2.success, true);
    await db.updateTaskPreorder(c2.task.task_id, {
      orderId: 'ORD_5002',
      juspayOrderId: 'JP_5002',
      clientAuthToken: 'TOK_5002',
      upiIntentUrl: upiUrl,
      qrAmount: 39.0
    });
    const dupUtrRes = await db.completeTaskAndCredit(c2.task.task_id, 'ORD_5002', 'UTR_11111', 39.0);
    assert.strictEqual(dupUtrRes.success, false);
    assert.strictEqual(dupUtrRes.reason, 'DUPLICATE_UTR');

    // 4. Manual refund blocks ordered tasks & works safely on failed-after-payment tasks
    console.log('🔹 Check 3: Manual refund blocks ordered tasks & keeps ledger clean...');
    const badRefund = await db.manualRefundTask(c1.task.task_id, 1);
    assert.strictEqual(badRefund.success, false);
    assert.strictEqual(badRefund.reason, 'ALREADY_ORDERED');

    const goodRefund = await db.manualRefundTask(c2.task.task_id, 1);
    assert.strictEqual(goodRefund.success, true);
    assert.strictEqual(goodRefund.refundAmount, 39.0);
    const secondRefund = await db.manualRefundTask(c2.task.task_id, 1);
    assert.strictEqual(secondRefund.success, false);
    assert.strictEqual(secondRefund.reason, 'ALREADY_REFUNDED');

    // 5. Withdrawal approve/reject race condition protection
    console.log('🔹 Check 4: Concurrent withdrawal approve/reject race protection...');
    const wd1 = await db.requestWithdrawal(5001, 30.0, 'upi', 'u5001@okicici');
    assert.strictEqual(wd1.success, true);
    const approveRace = await Promise.all(Array.from({ length: 10 }, () => db.approveWithdrawal(wd1.withdrawalId)));
    assert.strictEqual(approveRace.filter(r => r.success).length, 1, 'Only 1 concurrent approval may succeed');

    const wd2 = await db.requestWithdrawal(5002, 30.0, 'upi', 'u5002@okicici');
    assert.strictEqual(wd2.success, true);
    const rejectRace = await Promise.all(Array.from({ length: 10 }, () => db.rejectWithdrawal(wd2.withdrawalId, 'test')));
    assert.strictEqual(rejectRace.filter(r => r.success).length, 1, 'Only 1 concurrent rejection may succeed');

    const audit = await db.auditLedgerIntegrity();
    assert.strictEqual(audit.clean, true, `Ledger must remain 100% consistent (discrepancies: ${audit.discrepancyCount})`);

    // 6. No ₹39 silent fallback & strict proxy enforcement
    console.log('🔹 Check 5: No ₹39 fallback & strict proxy_enabled enforcement...');
    const noPriceRes = await meeshoApi.finalizePreorderAndQr({
      session: { phone: '9000000003', uid: 10003, xo: 'xo_valid_3' },
      cartSession: 'cs_live_test',
      addressId: 1,
      realCartPrice: null,
      amount: null,
      simulate: false
    });
    assert.strictEqual(noPriceRes.success, false);
    assert.strictEqual(noPriceRes.reason, 'PRICE_MISSING');

    meeshoApi.setProxyEnabled(true);
    meeshoApi.setProxyUrl('');
    assert.throws(() => meeshoApi.getClient(true, 'k1'), /PROXY_UNCONFIGURED/, 'Missing proxy URL must throw when proxy_enabled=true');

    meeshoApi.setProxyEnabled(false);
    const directClientWhenDisabled = meeshoApi.getClient(true, 'k1');
    assert.ok(directClientWhenDisabled, 'proxy_enabled=false must allow direct client');

    // 7. Proxy-down prewarmer simulation -> ZERO accounts quarantined!
    console.log('🔹 Check 6: Proxy-down simulation causes ZERO account quarantine in Prewarmer...');
    meeshoApi.setProxyEnabled(true);
    meeshoApi.setProxyUrl('http://baduser:badpass@127.0.0.1:59999');

    const jpProxyFail = await meeshoApi.checkJuspayStatus({ juspayOrderId: 'jp_123', clientAuthToken: 'tok_123' });
    assert.strictEqual(jpProxyFail.success, false);
    assert.strictEqual(jpProxyFail.status, 'PROXY_ERROR', 'Juspay status check must route through proxy and report PROXY_ERROR');

    const prewarmer = new TaskPrewarmer(db, null);
    await prewarmer.replenish();
    const accAfterProxyDown = await db.get('SELECT status FROM accounts WHERE phone = ?', ['9000000003']);
    assert.strictEqual(accAfterProxyDown.status, 'available', 'Account MUST NOT be quarantined when proxy is down');
    assert.ok(prewarmer.proxyBackoffUntil > Date.now(), 'Prewarmer must enter proxy backoff on proxy failure');
    prewarmer.stop();

    // 8. Juspay amount/UTR extraction robustness (fix 3 & 15)
    console.log('🔹 Check 7: Juspay amount/UTR extraction across key variants...');
    const ex = meeshoApi.extractJuspayAmountAndUtr;
    let r = ex({ amount: 39.0, utr: 'UTR123456' });
    assert.strictEqual(r.paidAmount, 39.0);
    assert.strictEqual(r.utr, 'UTR123456');
    assert.strictEqual(r.utrSource, 'bank_utr');

    r = ex({ txn_amount: '39.00', bank_rrn: '987654321098' });
    assert.strictEqual(r.paidAmount, 39.0);
    assert.strictEqual(r.utr, '987654321098');
    assert.strictEqual(r.utrSource, 'bank_rrn');

    // Bank RRN beats Juspay txn_uuid; txn_uuid is stored separately, NOT as UTR
    r = ex({ payment: { paid_amount: 45 }, txn: { txn_uuid: 'uuid-abc-1' }, rrn: '111222333444' });
    assert.strictEqual(r.paidAmount, 45);
    assert.strictEqual(r.utr, '111222333444');
    assert.strictEqual(r.utrSource, 'bank_rrn');
    assert.strictEqual(r.juspayTxnId, 'uuid-abc-1');

    // No bank UTR at all -> fall back to juspay_txn_id, labelled as such
    r = ex({ order: { total_amount: 39 }, txn_uuid: 'uuid-only-9' });
    assert.strictEqual(r.paidAmount, 39);
    assert.strictEqual(r.utr, 'uuid-only-9');
    assert.strictEqual(r.utrSource, 'juspay_txn_id');

    // Paise amounts are divided by 100
    r = ex({ amount_paise: 3900 });
    assert.strictEqual(r.paidAmount, 39.0);

    // No recognizable amount anywhere -> amountMissing + present keys (no crash)
    r = ex({ status: 'CHARGED', order_id: 'jp_ord_x', foo: 'bar' });
    assert.strictEqual(r.amountMissing, true);
    assert.strictEqual(r.paidAmount, null);
    assert.ok(r.presentKeys.includes('status'), 'presentKeys must list keys actually in the response');
    assert.ok(r.presentKeys.includes('order_id'));

    // 9. addAddress refuses incomplete address, infra release, settings cache, UI cleanups
    console.log('🔹 Check 8: ADDRESS_MISSING refusal, infra release, settings cache, UI fixes...');
    const badAddr = await meeshoApi.addAddress(
      { phone: '9000000003', uid: 10003, xo: 'xo_valid_3' },
      { name: '', city: 'Delhi' }
    );
    assert.strictEqual(badAddr.success, false);
    assert.strictEqual(badAddr.reason, 'ADDRESS_MISSING');
    assert.ok(!JSON.stringify(badAddr).includes('110001'), 'No fake 110001 pin anywhere in the refusal');
    assert.ok(!JSON.stringify(badAddr).includes('Prepaid Buyer'), 'No fake name anywhere in the refusal');

    // Infra quarantine release: only infra reasons released, genuine stays
    const infraAcc = await db.get('SELECT id FROM accounts WHERE phone = ?', ['9000000001']);
    const genuineAcc = await db.get('SELECT id FROM accounts WHERE phone = ?', ['9000000002']);
    await db.quarantineAccount(infraAcc.id, 45, 'PRODUCT_FETCH_FAILED');
    await db.quarantineAccount(genuineAcc.id, 45, 'FOD_DETECTED');
    const rel = await db.releaseInfraQuarantineAccounts();
    assert.strictEqual(rel.released, 1, 'Only the infra-quarantined account must be released');
    assert.strictEqual(rel.byReason.PRODUCT_FETCH_FAILED, 1);
    const infraAfter = await db.get('SELECT status FROM accounts WHERE id = ?', [infraAcc.id]);
    const genuineAfter = await db.get('SELECT status FROM accounts WHERE id = ?', [genuineAcc.id]);
    assert.strictEqual(infraAfter.status, 'available');
    assert.strictEqual(genuineAfter.status, 'quarantine', 'Genuine FOD quarantine must NOT be released by infra action');

    // Settings cache: direct DB change must NOT be visible until invalidated
    await db.setSetting('test_cache_key', 'v1');
    assert.strictEqual(await db.getSetting('test_cache_key'), 'v1');
    await db.run("UPDATE settings SET value = ? WHERE key = ?", ['v2-direct', 'test_cache_key']);
    assert.strictEqual(await db.getSetting('test_cache_key'), 'v1', 'Cached value must win within TTL');
    await db.setSetting('test_cache_key', 'v2');
    assert.strictEqual(await db.getSetting('test_cache_key'), 'v2', 'setSetting must invalidate the cache');

    // No fake default address seeded (fix 4): a fresh DB must have ZERO
    // addresses and NO default address — Quick Launch must refuse, not ship
    // orders to "Pooja Verma / 110001".
    const addrCount = await db.get('SELECT COUNT(*) as cnt FROM addresses');
    assert.strictEqual(addrCount.cnt, 0, 'Fresh DB must not contain a seeded fake address');
    const defAddr = await db.getDefaultAddress();
    assert.ok(!defAddr, 'No default address must exist until admin adds a real one');

    // UI cleanups: no style field, Release Infra button present, Support line present
    const plainBtn = ui.btn('Plain', 'nav_home');
    assert.strictEqual('style' in plainBtn, false, 'ui.btn must not emit a style field');
    const adminKb = ui.makeAdminInlineKeyboard({ totalUsers: 1, todayOrders: 0, accountsAddedToday: 0, successCount: 0, failedCount: 0, infraQuarantine: 1 });
    assert.ok(adminKb.inline_keyboard.flat().some(b => b.callback_data === 'admin_release_infra'), 'Admin keyboard must have Release Infra Quarantine');
    const settingsCard = ui.buildAdminSettingsCard({ failed_limit: 3, referral_reward: 2, min_withdrawal: 30, support_username: 'Earndaily_admin', upi_enabled: 1, bank_enabled: 0 });
    assert.ok(settingsCard.includes('Earndaily_admin'), 'Settings card must show support username');
    const settingsKb = ui.makeAdminSettingsKeyboard({ proxy_enabled: '1' });
    assert.ok(settingsKb.inline_keyboard.flat().some(b => b.callback_data === 'admin_edit_support'), 'Settings keyboard must have Edit Support');

    // v3.2 Check 9: duplicate I Paid guards + no hardcoded import path
    console.log('🔹 Check 9: duplicate I Paid short-circuits, per-task lock, clean import path...');
    const botSrc = fs.readFileSync(path.join(__dirname, '..', 'bot.js'), 'utf8');
    const importSrc = fs.readFileSync(path.join(__dirname, '..', 'scripts', 'import_accounts.js'), 'utf8');
    // pending_review re-tap must short-circuit (no Juspay re-check, no duplicate alert)
    assert.ok(botSrc.includes("task.status === 'pending_review'"), 'I Paid handler must short-circuit pending_review tasks');
    // terminal states must never re-verify
    assert.ok(botSrc.includes("task.status === 'failed' || task.status === 'cancelled' || task.status === 'refunded'"), 'I Paid handler must short-circuit failed/cancelled/refunded tasks');
    // per-task lock: declared, checked, acquired, released in finally (handler + shared place path)
    assert.ok(botSrc.includes('this.paidProcessing = new Set()'), 'paidProcessing lock set must be initialised');
    assert.ok(botSrc.includes('this.paidProcessing.has(taskId)'), 'I Paid handler must check the per-task lock');
    assert.ok(botSrc.includes('this.paidProcessing.add(taskId)'), 'I Paid handler must acquire the per-task lock');
    assert.ok(botSrc.includes('this.paidProcessing.delete(taskId)'), 'I Paid handler must release the lock in finally');
    assert.ok(botSrc.includes('const ownLock = !this.paidProcessing.has(task.task_id)'), 'placeOrderAndCredit must share the per-task lock');
    assert.ok(botSrc.includes('if (ownLock) this.paidProcessing.delete(task.task_id)'), 'placeOrderAndCredit must release its own lock in finally');
    // import script must not contain any hardcoded local path
    assert.ok(!importSrc.includes('C:/') && !importSrc.includes('C:\\'), 'import_accounts.js must not contain a hardcoded Windows path');
    assert.ok(importSrc.includes('process.argv[2]'), 'import_accounts.js must take the file from a CLI argument');
    assert.ok(importSrc.includes('Usage: node scripts/import_accounts.js'), 'import_accounts.js must print usage when no file is given');

    console.log('✅ ALL AUDIT FIX CHECKS PASSED!');
  } finally {
    meeshoApi.setProxyUrl(origProxyUrl);
    meeshoApi.setProxyEnabled(origProxyEnabled);
    await db.close();
    if (fs.existsSync(testDbPath)) fs.unlinkSync(testDbPath);
  }
}

if (require.main === module) {
  runAuditFixesTest().catch(err => {
    console.error('❌ Audit Fixes Test Failed:', err);
    process.exit(1);
  });
}

module.exports = runAuditFixesTest;
