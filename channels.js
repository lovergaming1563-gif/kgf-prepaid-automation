// 16_kgf_prepaid_automation/channels.js
const { Markup } = require('telegraf');
const config = require('./config');

// Helper to sanitize and mask sensitive data before alerting/logging
function maskSecrets(text) {
  if (!text) return '';
  let str = String(text);
  
  // 1. Mask Bot Token if present
  if (config.BOT_TOKEN) {
    str = str.split(config.BOT_TOKEN).join('***MASKED_BOT_TOKEN***');
  }
  // Also generic telegram bot token pattern (e.g. 123456789:AA...)
  str = str.replace(/\b\d{8,10}:[a-zA-Z0-9_-]{35}\b/g, '***MASKED_TELEGRAM_TOKEN***');

  // 2. Mask Proxy credentials (http://user:pass@host:port)
  str = str.replace(/(https?:\/\/)([^:@\s]+):([^@\s]+)@/g, '$1$2:***@');

  // 3. Mask Auth tokens (xo, ox, client_auth_token, tok_...)
  str = str.replace(/"xo"\s*:\s*"[^"]+"/g, '"xo":"***MASKED***"');
  str = str.replace(/"ox"\s*:\s*"[^"]+"/g, '"ox":"***MASKED***"');
  str = str.replace(/x-auth-token:\s*([^\s,]+)/gi, 'x-auth-token: ***MASKED***');
  str = str.replace(/client_auth_token=([a-zA-Z0-9_-]+)/gi, 'client_auth_token=***MASKED***');

  // 4. Mask Phone numbers (keep first 2 and last 2 digits: 98****10)
  str = str.replace(/\b(\d{2})\d{6}(\d{2})\b/g, '$1******$2');

  return str;
}

function normalizeChannelId(id) {
  if (!id) return null;
  const s = String(id).trim();
  if (s.startsWith('-100') || s.startsWith('@')) return s;
  if (s.startsWith('-')) {
    return `-100${s.substring(1)}`;
  }
  if (/^\d+$/.test(s) && s.length >= 9) {
    return `-100${s}`;
  }
  return s;
}

class ChannelManager {
  constructor(bot, db) {
    this.bot = bot;
    this.db = db;
    this.masterAdminId = config.MASTER_ADMIN_ID;
    this.channelWithdrawals = normalizeChannelId(config.CHANNELS.WITHDRAWALS) || config.MASTER_ADMIN_ID;
    this.channelOrders = normalizeChannelId(config.CHANNELS.ORDERS) || config.MASTER_ADMIN_ID;
    this.channelLogs = normalizeChannelId(config.CHANNELS.SYSTEM_LOGS) || null;

    // Rate-limiting / grouping for WARNING alerts: Map<eventType, { count, firstSeen, timer, samples }>
    this.warningBuffer = new Map();
    this.GROUP_WINDOW_MS = 60000; // 60 seconds
    this.GROUP_THRESHOLD = 5;     // Group after 5 alerts of same type

    // Delivery Queue & Worker
    this.deliveryQueue = [];
    this.isProcessingQueue = false;

    // Background reminder timer handle
    this.reminderTimer = null;
  }

  // ═══════════════════════════════════════════════════════════════════════════
  // BACKGROUND CRITICAL ALERT REMINDER RUNNER
  // ═══════════════════════════════════════════════════════════════════════════
  startCriticalReminderJob() {
    if (this.reminderTimer) return;
    this.reminderTimer = setInterval(async () => {
      try {
        const repeatMins = parseInt(await this.db.getSetting('alert_critical_repeat_mins', '15'), 10) || 15;
        const unacked = await this.db.getUnacknowledgedCriticalAlerts(repeatMins);
        
        for (const alert of unacked) {
          const repeatCount = (alert.repeat_count || 1) + 1;
          await this.db.updateAlertRepeat(alert.id);

          const timeStr = new Date().toLocaleString('en-IN', { timeZone: 'Asia/Kolkata' });
          const text = 
`🚨 <b>CRITICAL ALERT REMINDER (Repeat #${repeatCount})</b>
━━━━━━━━━━━━━━━━━━━━━━━━━━━━
<blockquote>
⏰ <b>Time:</b> <code>${timeStr} IST</code>
🆔 <b>Alert ID:</b> <code>#${alert.id}</code>
🏷️ <b>Event:</b> <code>${alert.event_type}</code>
📌 <b>Title:</b> <b>${alert.title}</b>
${alert.task_id ? `🔖 <b>Task ID:</b> <code>${alert.task_id}</code>\n` : ''}${alert.user_id ? `👤 <b>User ID:</b> <code>${alert.user_id}</code>\n` : ''}${alert.order_id ? `📦 <b>Order ID:</b> <code>#${alert.order_id}</code>\n` : ''}${alert.amount ? `💵 <b>Amount:</b> ₹${parseFloat(alert.amount).toFixed(2)}\n` : ''}❌ <b>Details:</b>
<code>${alert.error_detail.substring(0, 300)}</code>
</blockquote>

<i>⚠️ This CRITICAL issue remains UNACKNOWLEDGED. Repeat reminder sent every ${repeatMins} minutes until acknowledged.</i>`;

          const buttons = [
            [Markup.button.callback('👁️ Acknowledge Alert', `alert_ack_${alert.id}`)]
          ];
          if (alert.task_id) {
            buttons.push([
              Markup.button.callback('🔄 Retry Order', `admin_retry_order_${alert.task_id}`),
              Markup.button.callback('💰 Manual Refund', `admin_manual_refund_${alert.task_id}`)
            ]);
          }

          if (this.masterAdminId) {
            this.enqueueDelivery(this.masterAdminId, text, buttons);
          }
        }
      } catch (err) {
        console.error('Error running critical reminder job:', err.message);
      }
    }, 60000); // Check every 60s
  }

  stopCriticalReminderJob() {
    if (this.reminderTimer) {
      clearInterval(this.reminderTimer);
      this.reminderTimer = null;
    }
  }

  // ═══════════════════════════════════════════════════════════════════════════
  // SAFE QUEUED TELEGRAM DELIVERY WITH RETRY
  // ═══════════════════════════════════════════════════════════════════════════
  enqueueDelivery(chatId, text, buttons = []) {
    if (!chatId) return;
    this.deliveryQueue.push({ chatId, text, buttons, retries: 0 });
    this.processQueue();
  }

  async processQueue() {
    if (this.isProcessingQueue) return;
    this.isProcessingQueue = true;

    while (this.deliveryQueue.length > 0) {
      const item = this.deliveryQueue.shift();
      try {
        const payload = {
          parse_mode: 'HTML',
          disable_web_page_preview: true
        };
        if (item.buttons && item.buttons.length > 0) {
          payload.reply_markup = Markup.inlineKeyboard(item.buttons).reply_markup;
        }

        await this.bot.telegram.sendMessage(item.chatId, item.text, payload);
        // Small throttle delay between Telegram calls to avoid flood limits
        await new Promise(r => setTimeout(r, 200));
      } catch (err) {
        console.error(`⚠️ Telegram delivery failed to ${item.chatId}: ${err.message}`);
        if (item.retries < 2 && !err.message.includes('chat not found') && !err.message.includes('bot was blocked')) {
          item.retries += 1;
          this.deliveryQueue.push(item);
          await new Promise(r => setTimeout(r, 1000 * item.retries));
        }
      }
    }

    this.isProcessingQueue = false;
  }

  // Await queue drain (useful for tests and shutdowns)
  async waitForQueue() {
    while (this.deliveryQueue.length > 0 || this.isProcessingQueue) {
      await new Promise(r => setTimeout(r, 40));
    }
  }

  // ═══════════════════════════════════════════════════════════════════════════
  // REAL-TIME DUAL ADMIN ALERT ENGINE (Admin DM + System Logs Channel)
  // ═══════════════════════════════════════════════════════════════════════════
  async sendAdminAlert({
    eventType,
    severity = 'WARNING', // 'CRITICAL' | 'WARNING' | 'INFO'
    title = '',
    taskId = null,
    userId = null,
    username = null,
    campaignId = null,
    orderId = null,
    amount = null,
    juspayStatus = null,
    errorDetail = 'No error details provided',
    autoAction = '',
    adminDecision = '',
    extra = null,
    actionButtons = []
  }) {
    try {
      severity = String(severity).toUpperCase();
      const cleanError = maskSecrets(errorDetail);
      const cleanTitle = title || eventType;

      // Rate-Limiting / Grouping for rapid WARNING alerts (Synchronously tracked, never group CRITICAL)
      let suppressIndividual = false;
      if (severity === 'WARNING') {
        const now = Date.now();
        let buf = this.warningBuffer.get(eventType);
        if (buf && (now - buf.firstSeen) < this.GROUP_WINDOW_MS) {
          buf.count += 1;
          buf.lastSamples.push({ taskId, userId, errorDetail: cleanError });
          if (buf.count >= this.GROUP_THRESHOLD) {
            suppressIndividual = true;
            if (!buf.timer) {
              buf.timer = setTimeout(async () => {
                await this.flushGroupedWarning(eventType);
              }, Math.max(1000, this.GROUP_WINDOW_MS - (now - buf.firstSeen)));
            }
          }
        } else {
          this.warningBuffer.set(eventType, {
            count: 1,
            firstSeen: now,
            timer: null,
            lastSamples: [{ taskId, userId, errorDetail: cleanError }]
          });
        }
      }

      // Check dynamic settings for alert severity enablement
      const critEnabled = (await this.db.getSetting('alerts_enabled_critical', '1')) === '1';
      const warnEnabled = (await this.db.getSetting('alerts_enabled_warning', '1')) === '1';
      const infoEnabled = (await this.db.getSetting('alerts_enabled_info', '1')) === '1';

      if (severity === 'CRITICAL' && !critEnabled) return null;
      if (severity === 'WARNING' && !warnEnabled) return null;
      if (severity === 'INFO' && !infoEnabled) return null;

      // 1. Persistent DB Logging FIRST
      let alertId = 0;
      try {
        alertId = await this.db.createAlert({
          severity,
          eventType,
          title: cleanTitle,
          message: cleanError,
          taskId,
          userId,
          orderId,
          amount,
          errorDetail: cleanError,
          metadataJson: {
            username,
            campaignId,
            juspayStatus,
            autoAction,
            adminDecision,
            extra
          }
        });
      } catch (dbErr) {
        console.error('CRITICAL: Failed to write alert to DB:', dbErr.message);
      }

      // If grouped, individual chat message is suppressed to protect rate limits
      if (suppressIndividual) {
        return alertId;
      }

      // 3. Format Alert Message
      const sevIcon = severity === 'CRITICAL' ? '🚨' : (severity === 'WARNING' ? '⚠️' : 'ℹ️');
      const timeStr = new Date().toLocaleString('en-IN', { timeZone: 'Asia/Kolkata' });

      let lines = [
        `${sevIcon} <b>${severity} ALERT: ${cleanTitle}</b>`,
        `━━━━━━━━━━━━━━━━━━━━━━━━━━━━`,
        `<blockquote>`,
        `⏰ <b>Timestamp:</b> <code>${timeStr} IST</code>`,
        `🆔 <b>Alert ID:</b> <code>#${alertId}</code>`,
        `🏷️ <b>Event:</b> <code>${eventType}</code>`
      ];

      if (taskId) lines.push(`🔖 <b>Task ID:</b> <code>${taskId}</code>`);
      if (userId) lines.push(`👤 <b>User:</b> <code>${userId}</code>${username ? ` (@${username})` : ''}`);
      if (campaignId) lines.push(`🎯 <b>Campaign ID:</b> <code>#${campaignId}</code>`);
      if (orderId) lines.push(`📦 <b>Order ID:</b> <code>#${orderId}</code>`);
      if (amount !== null && amount !== undefined) lines.push(`💵 <b>Amount:</b> <b>₹${parseFloat(amount).toFixed(2)}</b>`);
      if (juspayStatus) lines.push(`💳 <b>Juspay Status:</b> <code>${juspayStatus}</code>`);
      if (autoAction) lines.push(`🤖 <b>Bot Action:</b> ${autoAction}`);
      if (adminDecision) lines.push(`👉 <b>Admin Action:</b> ${adminDecision}`);

      if (extra && typeof extra === 'object') {
        for (const [k, v] of Object.entries(extra)) {
          lines.push(`• <b>${k}:</b> <code>${maskSecrets(v)}</code>`);
        }
      }

      lines.push(`❌ <b>Detail / Reason:</b>\n<code>${cleanError.substring(0, 450)}</code>`);
      lines.push(`</blockquote>`);

      const text = lines.join('\n');

      // 4. Assemble Interactive Action Buttons
      const buttons = [];

      // Acknowledge Button for OPEN alerts
      if (alertId && severity !== 'INFO') {
        buttons.push([Markup.button.callback('👁️ Acknowledge Alert', `alert_ack_${alertId}`)]);
      }

      // Contextual Action Buttons
      if (actionButtons && actionButtons.length > 0) {
        for (const row of actionButtons) {
          buttons.push(row);
        }
      } else {
        // Default contextual buttons
        const actionRow = [];
        if (taskId && severity === 'CRITICAL') {
          actionRow.push(Markup.button.callback('🔄 Retry Order', `admin_retry_order_${taskId}`));
          actionRow.push(Markup.button.callback('💰 Manual Refund', `admin_manual_refund_${taskId}`));
        }
        if (actionRow.length > 0) buttons.push(actionRow);

        const userRow = [];
        if (userId) {
          userRow.push(Markup.button.callback('🚫 Block User', `admin_block_user_${userId}`));
          userRow.push(Markup.button.callback('👤 View User', `admin_user_info_${userId}`));
        }
        if (userRow.length > 0) buttons.push(userRow);
      }

      // 5. Dual Delivery: Admin DM + System Logs Channel
      // Check dynamic setting for alert channel
      const dynamicChannel = await this.db.getSetting('alert_chat_id', '');
      const logChannel = this.channelLogs || dynamicChannel;

      // Deliver to Admin DM
      if (this.masterAdminId) {
        this.enqueueDelivery(this.masterAdminId, text, buttons);
      }

      // Deliver to System Logs Channel (if set and different from Admin DM)
      if (logChannel && String(logChannel) !== String(this.masterAdminId)) {
        this.enqueueDelivery(logChannel, text, buttons);
      }

      return alertId;
    } catch (outerErr) {
      console.error('Fatal in sendAdminAlert (suppressed to prevent bot crash):', outerErr.message);
      return null;
    }
  }

  // Flush aggregated warning summary
  async flushGroupedWarning(eventType) {
    const buf = this.warningBuffer.get(eventType);
    if (!buf) return;
    this.warningBuffer.delete(eventType);

    if (buf.count < this.GROUP_THRESHOLD) return;

    const timeStr = new Date().toLocaleString('en-IN', { timeZone: 'Asia/Kolkata' });
    const text = 
`⚠️ <b>RATE-LIMIT ALERT: HIGH WARNING VOLUME</b>
━━━━━━━━━━━━━━━━━━━━━━━━━━━━
<blockquote>
⏰ <b>Time:</b> <code>${timeStr} IST</code>
🏷️ <b>Event:</b> <code>${eventType}</code>
📊 <b>Count:</b> <b>${buf.count} occurrences</b> in the last 60 seconds
❌ <b>Summary:</b> Multiple repetitive warnings aggregated to protect chat rate-limits.
Recent Sample Error:
<code>${(buf.lastSamples[0]?.errorDetail || '').substring(0, 300)}</code>
</blockquote>

<i>Kripya system telemetry aur account pool check karein!</i>`;

    const buttons = [
      [
        Markup.button.callback('♻️ Recycle Pool', 'admin_recycle_now'),
        Markup.button.callback('📊 View Alerts', 'admin_alerts_menu')
      ]
    ];

    const dynamicChannel = await this.db.getSetting('alert_chat_id', '');
    const logChannel = this.channelLogs || dynamicChannel;

    if (this.masterAdminId) this.enqueueDelivery(this.masterAdminId, text, buttons);
    if (logChannel && String(logChannel) !== String(this.masterAdminId)) {
      this.enqueueDelivery(logChannel, text, buttons);
    }
  }

  // ═══════════════════════════════════════════════════════════════════════════
  // CHANNEL 1: WITHDRAWALS (Interactive Payout Approvals)
  // ═══════════════════════════════════════════════════════════════════════════
  async postWithdrawalRequest(withdrawal) {
    const text = 
`💰 <b>NEW WITHDRAWAL REQUEST #${withdrawal.withdrawalId}</b>
━━━━━━━━━━━━━━━━━━━━━━
👤 <b>User ID:</b> <code>${withdrawal.userId}</code>
💵 <b>Amount:</b> ₹${parseFloat(withdrawal.amount).toFixed(2)}
💳 <b>Method:</b> ${withdrawal.method.toUpperCase()}
📝 <b>Payout Details:</b>
<code>${withdrawal.payoutDetails}</code>
━━━━━━━━━━━━━━━━━━━━━━
⏳ <b>Status:</b> 🟡 PENDING APPROVAL`;

    const keyboard = Markup.inlineKeyboard([
      [
        Markup.button.callback('✅ Mark Paid', `admin_wd_approve_${withdrawal.withdrawalId}`),
        Markup.button.callback('❌ Reject & Refund', `admin_wd_reject_${withdrawal.withdrawalId}`)
      ]
    ]);

    // Send to Withdrawals Channel
    try {
      const msg = await this.bot.telegram.sendMessage(this.channelWithdrawals, text, {
        parse_mode: 'HTML',
        ...keyboard
      });
      if (msg && msg.message_id) {
        await this.db.setWithdrawalChannelMsgId(withdrawal.withdrawalId, msg.message_id);
      }
      
      // Also notify Admin DM with action buttons if Withdrawals Channel is different
      if (this.masterAdminId && String(this.channelWithdrawals) !== String(this.masterAdminId)) {
        await this.bot.telegram.sendMessage(this.masterAdminId, text, {
          parse_mode: 'HTML',
          ...keyboard
        });
      }

      // Also fire WARNING alert for pending withdrawal
      await this.sendAdminAlert({
        eventType: 'WITHDRAWAL_REQUEST_CREATED',
        severity: 'WARNING',
        title: 'New Withdrawal Request Submitted',
        userId: withdrawal.userId,
        amount: withdrawal.amount,
        errorDetail: `Method: ${withdrawal.method.toUpperCase()} | Details: ${withdrawal.payoutDetails}`,
        autoAction: 'Funds locked in ledger, awaiting admin verification',
        adminDecision: 'Approve & Pay or Reject & Refund',
        actionButtons: [
          [
            Markup.button.callback('✅ Approve & Pay', `admin_wd_approve_${withdrawal.withdrawalId}`),
            Markup.button.callback('❌ Reject & Refund', `admin_wd_reject_${withdrawal.withdrawalId}`)
          ]
        ]
      });

      return msg;
    } catch (err) {
      console.error('Error posting to Withdrawal Channel:', err.message);
      return null;
    }
  }

  async updateWithdrawalCard(withdrawalId, status, adminUsername = 'Admin') {
    try {
      const wd = await this.db.get('SELECT * FROM withdrawals WHERE id = ?', [withdrawalId]);
      if (!wd || !wd.channel_msg_id) return;

      const isApproved = status === 'approved';
      const statusText = isApproved 
        ? `✅ <b>PAID</b> (Settled by @${adminUsername})` 
        : `❌ <b>REJECTED & REFUNDED</b> (by @${adminUsername})`;

      const text = 
`💰 <b>WITHDRAWAL REQUEST #${wd.id}</b>
━━━━━━━━━━━━━━━━━━━━━━
👤 <b>User ID:</b> <code>${wd.user_id}</code>
💵 <b>Amount:</b> ₹${parseFloat(wd.amount).toFixed(2)}
💳 <b>Method:</b> ${wd.method.toUpperCase()}
📝 <b>Payout Details:</b>
<code>${wd.payout_details}</code>
━━━━━━━━━━━━━━━━━━━━━━
${statusText}`;

      await this.bot.telegram.editMessageText(
        this.channelWithdrawals,
        wd.channel_msg_id,
        undefined,
        text,
        { parse_mode: 'HTML' }
      );

      // Send INFO Alert
      await this.sendAdminAlert({
        eventType: isApproved ? 'WITHDRAWAL_SETTLED_PAID' : 'WITHDRAWAL_REJECTED_REFUNDED',
        severity: 'INFO',
        title: isApproved ? `Withdrawal #${wd.id} Settled` : `Withdrawal #${wd.id} Rejected`,
        userId: wd.user_id,
        amount: wd.amount,
        errorDetail: `Processed by @${adminUsername}`,
        autoAction: isApproved ? 'Ledger finalized' : 'Amount refunded to user wallet'
      });
    } catch (err) {
      console.error('Error updating Withdrawal Channel Card:', err.message);
    }
  }

  // ═══════════════════════════════════════════════════════════════════════════
  // CHANNEL 2: LIVE ORDERS & RECONCILIATIONS
  // ═══════════════════════════════════════════════════════════════════════════
  async postLiveOrderEvent({ orderId, taskId, userId, amount, bonus, referrerReward }) {
    const text = 
`🧾 <b>LIVE PREPAID ORDER PLACED</b>
━━━━━━━━━━━━━━━━━━━━━━
📦 <b>Meesho Order ID:</b> <code>#${orderId}</code>
🔖 <b>Task Ref:</b> <code>${taskId}</code>
👤 <b>Crowdsourced User:</b> <code>${userId}</code>
💵 <b>Paid Principal:</b> ₹${parseFloat(amount).toFixed(2)} (Juspay CHARGED)
🎁 <b>User Bonus Credited:</b> +₹${parseFloat(bonus).toFixed(2)}
👥 <b>Referral Paid:</b> +₹${parseFloat(referrerReward).toFixed(2)}
━━━━━━━━━━━━━━━━━━━━━━
⚡ <b>Fulfillment:</b> 100% Autonomous (0 Manual Touchpoints)`;

    try {
      const target = this.channelOrders;
      await this.bot.telegram.sendMessage(target, text, { parse_mode: 'HTML' });
    } catch (err) {
      console.error('Error posting to Live Orders Channel:', err.message);
    }
  }

  // ═══════════════════════════════════════════════════════════════════════════
  // SYSTEM & ENGINE LOGGING HELPER
  // ═══════════════════════════════════════════════════════════════════════════
  async logSystemEvent({ type, message }) {
    try {
      return await this.sendAdminAlert({
        eventType: type || 'SYSTEM_EVENT',
        severity: 'INFO',
        title: type ? type.replace(/_/g, ' ') : 'System Event',
        errorDetail: message,
        autoAction: 'Handled automatically by background engine'
      });
    } catch (err) {
      console.error('Error in logSystemEvent:', err.message);
    }
  }
}

module.exports = ChannelManager;
