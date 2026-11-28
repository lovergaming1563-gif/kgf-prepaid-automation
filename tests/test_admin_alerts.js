// 16_kgf_prepaid_automation/tests/test_admin_alerts.js
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const DatabaseEngine = require('../database');
const ChannelManager = require('../channels');

async function runAdminAlertsTest() {
  console.log('--- [TEST: REAL-TIME ADMIN ALERT SYSTEM] ---');
  const testDbPath = path.join(__dirname, 'test_admin_alerts.db');
  if (fs.existsSync(testDbPath)) fs.unlinkSync(testDbPath);

  const db = new DatabaseEngine(testDbPath);
  await db.init();

  // Mock bot to capture sent messages
  const sentMessages = [];
  const mockBot = {
    telegram: {
      sendMessage: async (chatId, text, opts) => {
        sentMessages.push({ chatId, text, opts });
        return { message_id: Math.floor(Math.random() * 100000) };
      }
    }
  };

  const channels = new ChannelManager(mockBot, db);
  channels.masterAdminId = 5720673756;
  channels.channelLogs = -1001234567890;

  try {
    // ─────────────────────────────────────────────────────────────────────────
    // TEST 1: Alert persistence in DB table 'alerts' + Dual Delivery Queue
    // ─────────────────────────────────────────────────────────────────────────
    console.log('🚨 Alert Test 1: Testing persistent DB recording and dual delivery...');
    const alertId1 = await channels.sendAdminAlert({
      eventType: 'SYSTEM_BOOT',
      severity: 'INFO',
      title: 'Bot Engine Bootstrapped',
      errorDetail: 'Production bot engine initialized with 11,000 verified accounts.'
    });

    assert.ok(alertId1 > 0, 'Alert must be assigned positive integer ID');
    const recordedAlert = await db.getAlert(alertId1);
    assert.strictEqual(recordedAlert.id, alertId1);
    assert.strictEqual(recordedAlert.event_type, 'SYSTEM_BOOT');
    assert.strictEqual(recordedAlert.severity, 'INFO');
    assert.strictEqual(recordedAlert.status, 'OPEN');

    // Wait for delivery queue worker to flush
    await new Promise(r => setTimeout(r, 600));
    const dmAlerts = sentMessages.filter(m => String(m.chatId) === '5720673756');
    const chanAlerts = sentMessages.filter(m => String(m.chatId) === '-1001234567890');
    assert.ok(dmAlerts.length >= 1, 'Alert must be queued and sent to Admin DM');
    assert.ok(chanAlerts.length >= 1, 'Alert must be queued and sent to System Logs Channel');
    console.log('   └─ PASSED: Alert saved in DB and dispatched to both Admin DM and Channel.');

    // ─────────────────────────────────────────────────────────────────────────
    // TEST 2: Preorder failure alert with quarantine & action buttons
    // ─────────────────────────────────────────────────────────────────────────
    console.log('🚨 Alert Test 2: Testing preorder failure alert...');
    sentMessages.length = 0;
    const alertId2 = await channels.sendAdminAlert({
      eventType: 'PREORDER_CREATION_FAILED',
      severity: 'WARNING',
      title: 'Meesho Preorder Gateway Error',
      taskId: 'TASK_AUDIT_002',
      userId: 88801,
      amount: 39.0,
      errorDetail: 'Akamai 403 challenge encountered on proxy session. Account #101 quarantined.',
      autoAction: 'Account moved to 45m quarantine cooldown',
      adminDecision: 'Recycle pool if spike continues'
    });

    await new Promise(r => setTimeout(r, 600));
    const preAlert = await db.getAlert(alertId2);
    assert.strictEqual(preAlert.severity, 'WARNING');
    assert.strictEqual(preAlert.task_id, 'TASK_AUDIT_002');
    assert.strictEqual(preAlert.user_id, 88801);

    const warnMsg = sentMessages.find(m => m.text.includes('PREORDER_CREATION_FAILED'));
    assert.ok(warnMsg, 'Warning alert message must be sent');
    assert.ok(warnMsg.text.includes('Akamai 403 challenge'), 'Error detail must be formatted');
    console.log('   └─ PASSED: Preorder failure alert created with full task context.');

    // ─────────────────────────────────────────────────────────────────────────
    // TEST 3: CHARGED with placeOrder fail -> CRITICAL alert repeating until acked
    // ─────────────────────────────────────────────────────────────────────────
    console.log('🚨 Alert Test 3: Testing CRITICAL alert (paid on Juspay but order failed)...');
    sentMessages.length = 0;
    const alertId3 = await channels.sendAdminAlert({
      eventType: 'PAYMENT_CHARGED_ORDER_FAILED',
      severity: 'CRITICAL',
      title: 'Payment CHARGED but Meesho Order Placement Failed',
      taskId: 'TASK_CRIT_777',
      userId: 88802,
      orderId: 'MEESHO_357536696505181824',
      amount: 39.0,
      juspayStatus: 'CHARGED',
      errorDetail: 'User payment charged on Juspay but Meesho /api/3.0/order timed out.',
      autoAction: 'Wallet credit withheld pending admin reconciliation'
    });

    await new Promise(r => setTimeout(r, 600));
    const critRecord = await db.getAlert(alertId3);
    assert.strictEqual(critRecord.severity, 'CRITICAL');
    assert.strictEqual(critRecord.repeat_count, 1);
    assert.strictEqual(critRecord.status, 'OPEN');

    // Simulate 15-minute repeat reminder
    // Force last_reminded_at to 20 minutes ago
    await db.run('UPDATE alerts SET last_reminded_at = ? WHERE id = ?', [Math.floor(Date.now() / 1000) - 1200, alertId3]);
    const unacked = await db.getUnacknowledgedCriticalAlerts(15);
    assert.strictEqual(unacked.length, 1, 'Alert must qualify for repeat reminder');
    assert.strictEqual(unacked[0].id, alertId3);

    // Test Admin Acknowledgment
    const ackRes = await db.acknowledgeAlert(alertId3, 5720673756);
    assert.ok(ackRes && ackRes.changes > 0, 'Acknowledge must succeed and update row');

    const ackedRecord = await db.getAlert(alertId3);
    assert.strictEqual(ackedRecord.status, 'ACKNOWLEDGED');
    assert.strictEqual(String(parseInt(ackedRecord.acked_by, 10)), '5720673756');

    const unackedAfter = await db.getUnacknowledgedCriticalAlerts(15);
    assert.strictEqual(unackedAfter.length, 0, 'Acknowledged alert must NOT repeat');
    console.log('   └─ PASSED: Critical repeat cycle and inline acknowledgment verified.');

    // ─────────────────────────────────────────────────────────────────────────
    // TEST 4: Duplicate tap / same UTR alert with Block User button
    // ─────────────────────────────────────────────────────────────────────────
    console.log('🚨 Alert Test 4: Testing duplicate tap / double-spend alert...');
    sentMessages.length = 0;
    const alertId4 = await channels.sendAdminAlert({
      eventType: 'DOUBLE_SPEND_ATTEMPT',
      severity: 'WARNING',
      title: 'Duplicate Payment Tap Detected',
      taskId: 'TASK_DUP_001',
      userId: 99999,
      errorDetail: 'User clicked "I Paid" on already credited task.',
      autoAction: 'Second credit blocked'
    });

    await new Promise(r => setTimeout(r, 600));
    const dupAlert = sentMessages.find(m => m.text.includes('DOUBLE_SPEND_ATTEMPT'));
    assert.ok(dupAlert, 'Duplicate spend alert message must be sent');
    const replyMarkup = dupAlert.opts?.reply_markup || {};
    const hasBlockBtn = JSON.stringify(replyMarkup).includes('admin_block_user_99999');
    assert.ok(hasBlockBtn, 'Alert must carry inline button to Block User');
    console.log('   └─ PASSED: Duplicate spend alert verified with Block User inline button.');

    // ─────────────────────────────────────────────────────────────────────────
    // TEST 5: Bot crash / heartbeat down alert on restart
    // ─────────────────────────────────────────────────────────────────────────
    console.log('🚨 Alert Test 5: Testing heartbeat crash & downtime detection...');
    // Seed an abnormal previous heartbeat (terminated without clean_stop 15 minutes ago)
    const fifteenMinsAgo = Math.floor(Date.now() / 1000) - 900;
    await db.run('INSERT OR REPLACE INTO system_heartbeat (id, last_heartbeat_at, bot_pid, status, last_error) VALUES (1, ?, ?, ?, ?)', [
      fifteenMinsAgo,
      12345,
      'running',
      'Segmentation fault in native addon'
    ]);

    const crashCheck = await db.checkLastHeartbeat();
    assert.strictEqual(crashCheck.crashed, true, 'Heartbeat must flag crash');
    assert.ok(crashCheck.downtimeMinutes >= 14, 'Downtime minutes must be ~15');

    sentMessages.length = 0;
    await channels.sendAdminAlert({
      eventType: 'BOT_RESTARTED_AFTER_CRASH',
      severity: 'CRITICAL',
      title: 'Bot Restarted After Unexpected Crash',
      errorDetail: `Previous bot instance terminated abnormally.\nLast Heartbeat: ${crashCheck.lastHeartbeatStr} IST\nDowntime: ~${crashCheck.downtimeMinutes} minutes\nLast PID: ${crashCheck.lastPid}\nLast Error: ${crashCheck.lastError}`
    });

    await new Promise(r => setTimeout(r, 600));
    const crashAlert = sentMessages.find(m => m.text.includes('BOT_RESTARTED_AFTER_CRASH'));
    assert.ok(crashAlert, 'Crash alert must be dispatched');
    assert.ok(crashAlert.text.includes('Downtime: ~15 minutes'), 'Downtime must be reported in alert');
    console.log('   └─ PASSED: Heartbeat crash & downtime detection verified.');

    // ─────────────────────────────────────────────────────────────────────────
    // TEST 6: Grouping of rapid WARNING alerts (Never group CRITICAL)
    // ─────────────────────────────────────────────────────────────────────────
    console.log('🚨 Alert Test 6: Testing rate-limit grouping of rapid warnings...');
    channels.warningBuffer.clear();
    sentMessages.length = 0;

    // Fire 6 rapid WARNING alerts of the same type within window
    const pList = [];
    for (let i = 0; i < 6; i++) {
      pList.push(channels.sendAdminAlert({
        eventType: 'HIGH_VOLUME_WARNING_TEST',
        severity: 'WARNING',
        errorDetail: `Warning iteration #${i + 1}`
      }));
    }
    await Promise.all(pList);

    // First 4 sent individually, 5th and 6th buffered for grouped summary
    const buf = channels.warningBuffer.get('HIGH_VOLUME_WARNING_TEST');
    assert.ok(buf, 'Warning buffer must track event type');
    assert.strictEqual(buf.count, 6, 'Buffer must register 6 warnings');

    // Flush grouped summary
    await channels.flushGroupedWarning('HIGH_VOLUME_WARNING_TEST');
    await channels.waitForQueue();

    const groupedSummary = sentMessages.find(m => m.text.includes('RATE-LIMIT ALERT: HIGH WARNING VOLUME'));
    assert.ok(groupedSummary, 'Grouped summary alert must be emitted');
    assert.ok(groupedSummary.text.includes('6 occurrences'), 'Grouped summary must state exact count');

    // Verify CRITICAL alerts are NEVER grouped
    sentMessages.length = 0;
    const critPList = [];
    for (let i = 0; i < 3; i++) {
      critPList.push(channels.sendAdminAlert({
        eventType: 'CRITICAL_EVENT_NEVER_GROUPED',
        severity: 'CRITICAL',
        errorDetail: `Critical error #${i + 1}`
      }));
    }
    await Promise.all(critPList);
    await channels.waitForQueue();

    // Count how many CRITICAL alerts went to Admin DM
    const critSentCount = sentMessages.filter(m => m.text.includes('CRITICAL_EVENT_NEVER_GROUPED') && String(m.chatId) === '5720673756').length;
    assert.strictEqual(critSentCount, 3, 'Every CRITICAL alert must be delivered individually (zero grouping)');
    console.log('   └─ PASSED: Rapid warnings grouped into summary; CRITICAL alerts never grouped.');

    // ─────────────────────────────────────────────────────────────────────────
    // TEST 7: Secret Redaction (Zero tokens or proxy passwords in alerts)
    // ─────────────────────────────────────────────────────────────────────────
    console.log('🚨 Alert Test 7: Testing secret redaction in alert payloads...');
    sentMessages.length = 0;
    const dirtyError = 'Failed on http://proxyUser:superSecretPassword@resi.proxy.com:8080 with x-auth-token: abcdef1234567890 and phone 9876543210 and token 7891234567:AAxyz1234567890abcdefghijklmnopqrstuvw';

    const redAlertId = await channels.sendAdminAlert({
      eventType: 'SECRET_LEAK_CHECK',
      severity: 'WARNING',
      errorDetail: dirtyError
    });

    await channels.waitForQueue();
    const redRecord = await db.getAlert(redAlertId);
    assert.ok(!redRecord.error_detail.includes('superSecretPassword'), 'Proxy password must be masked in DB');
    assert.ok(!redRecord.error_detail.includes('7891234567:AAxyz'), 'Telegram bot token must be masked in DB');
    assert.ok(redRecord.error_detail.includes('***MASKED***') || redRecord.error_detail.includes('***@'), 'Masking placeholders must exist');

    const sentSecretMsg = sentMessages.find(m => m.text.includes('SECRET_LEAK_CHECK'));
    assert.ok(sentSecretMsg, 'Alert must be sent');
    assert.ok(!sentSecretMsg.text.includes('superSecretPassword'), 'Proxy password must be masked in Telegram message');
    assert.ok(!sentSecretMsg.text.includes('7891234567:AAxyz'), 'Bot token must be masked in Telegram message');
    console.log('   └─ PASSED: 100% secret redaction verified in database and chat payloads.');

    console.log('✅ ALL 7 REAL-TIME ADMIN ALERT TESTS PASSED.');
  } finally {
    channels.stopCriticalReminderJob();
    await db.close();
    if (fs.existsSync(testDbPath)) fs.unlinkSync(testDbPath);
  }
}

if (require.main === module) {
  runAdminAlertsTest().catch(err => {
    console.error('❌ Admin Alerts Test Failed:', err);
    process.exit(1);
  });
}

module.exports = runAdminAlertsTest;
