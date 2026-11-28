// 16_kgf_prepaid_automation/bot.js
const { Telegraf, Markup } = require('telegraf');
const config = require('./config');
const DatabaseEngine = require('./database');
const meeshoApi = require('./meesho_api');
const ChannelManager = require('./channels');
const QuarantineEngine = require('./quarantine');
const TaskPrewarmer = require('./prewarmer');
const ui = require('./ui');
const rich = require('./rich');

function parseAddressInput(input) {
  const str = input.trim();
  // 1. Try parsing as JSON
  if (str.startsWith('{') && str.endsWith('}')) {
    try {
      const parsed = JSON.parse(str);
      const name = parsed.name || parsed.recipient || parsed.full_name || 'Customer';
      const mobile = parsed.mobile || parsed.phone || parsed.contact_number || parsed.mobile_number || '';
      const pincode = parsed.pincode || parsed.pin || parsed.postal_code || '';
      const city = parsed.city || parsed.district || '';
      const state = parsed.state || '';
      const line1 = parsed.line1 || parsed.address || parsed.street || parsed.address_line_1 || '';
      const line2 = parsed.line2 || parsed.address_line_2 || '';
      const landmark = parsed.landmark || parsed.nearby || '';

      if (!mobile || !pincode) {
        return { success: false, error: 'JSON me phone/mobile aur pincode hona zaroori hai!' };
      }

      return {
        success: true,
        address: {
          label: `${name} (${city || pincode})`,
          name: String(name),
          mobile: String(mobile),
          pincode: String(pincode),
          city: city || 'City',
          state: state || 'State',
          line1: line1 || 'Address Line',
          line2: String(line2 || ''),
          landmark: String(landmark || '')
        }
      };
    } catch (e) {
      return { success: false, error: 'Invalid JSON format: ' + e.message };
    }
  }

  // 2. Fallback: Parse as comma-separated text
  const parts = str.split(',').map(s => s.trim());
  if (parts.length >= 4) {
    return {
      success: true,
      address: {
        label: `${parts[0]} (${parts[3] || parts[2]})`,
        name: parts[0],
        mobile: parts[1],
        pincode: parts[2],
        city: parts[3] || '',
        state: parts[4] || '',
        line1: parts[5] || parts[3] || '',
        line2: parts[6] || '',
        landmark: parts[6] || parts[5] || ''
      }
    };
  }

  return {
    success: false,
    error: 'Kripya valid Meesho Address JSON paste karein!'
  };
}

class KgfPrepaidBot {
  constructor(token = config.BOT_TOKEN, dbPath = config.DB_PATH) {
    this.bot = new Telegraf(token);
    this.db = new DatabaseEngine(dbPath);
    this.channels = new ChannelManager(this.bot, this.db);
    this.quarantine = new QuarantineEngine(this.db, this.channels);
    this.prewarmer = new TaskPrewarmer(this.db, this.channels);
    this.userStates = new Map(); // Session states for interactive flows
    this.heartbeatTimer = null;
    // Degraded mode (fix 5): proxy down -> no prewarmer, no new claims.
    this.degradedMode = false;
    this.proxyRecoveryTimer = null;
    // Get Task queue (fix 9): FIFO, max 20 pending, instant "preparing" reply.
    this.getTaskQueue = [];
    this.getTaskQueueProcessing = false;
    this.getTaskLastAt = new Map(); // userId -> ms of last Get Task attempt
    // Live countdown tickers (fix 11): taskId -> { timer, chatId, messageId, ... }
    this.countdownTimers = new Map();
    // v3.2: per-task I Paid lock — one I Paid run at a time per task (double-tap race).
    this.paidProcessing = new Set();
  }

  async start() {
    await this.db.init();

    // Sync residential proxy setting from DB before starting prewarmer
    const proxySetting = (await this.db.getSetting('proxy_enabled', '1')) === '1';
    meeshoApi.setProxyEnabled(proxySetting);

    // Degraded startup check when proxy is enabled in live mode (fix 5):
    // proxy down -> DEGRADED mode: prewarmer does NOT start, Get Task claims
    // are refused (no accounts burned), and a 30s health-check loop retries
    // until the proxy recovers, then auto-resumes with a recovery alert.
    if (!config.SIMULATE_MODE && proxySetting) {
      const proxyHealth = await meeshoApi.testProxy().catch(err => ({ success: false, error: err.message }));
      if (!proxyHealth.success) {
        this.degradedMode = true;
        console.warn(`⚠️ [DEGRADED STARTUP] Residential proxy unreachable (${proxyHealth.error || proxyHealth.status}). Bot starting in degraded mode; prewarmer NOT started, claiming paused.`);
        this.prewarmer.proxyBackoffUntil = Date.now() + 30000;
        await this.channels.sendAdminAlert({
          eventType: 'PROXY_DOWN_DEGRADED_STARTUP',
          severity: 'CRITICAL',
          title: 'Bot Started in Degraded Mode (Proxy Down)',
          errorDetail: `Proxy health check failed at startup: ${proxyHealth.error || proxyHealth.status}. Prewarmer NOT started; Get Task claiming paused. Zero accounts quarantined.`,
          autoAction: 'Degraded startup active; check PROXY_URL in .env',
          actionButtons: [
            [Markup.button.callback('♻️ Release Infra Quarantine', 'admin_release_infra')]
          ]
        }).catch(() => {});
        this.startProxyRecoveryLoop();
      }
    }

    this.quarantine.start();
    if (!this.degradedMode) {
      this.prewarmer.start();
    }
    this.registerMiddlewares();
    this.registerUserHandlers();
    this.registerAdminHandlers();
    this.registerCallbackHandlers();

    // 1. Crash Detection on Boot
    try {
      const hb = await this.db.checkLastHeartbeat();
      if (hb.crashed) {
        await this.channels.sendAdminAlert({
          eventType: 'BOT_RESTARTED_AFTER_CRASH',
          severity: 'CRITICAL',
          title: 'Bot Restarted After Unexpected Crash',
          errorDetail: `Previous bot instance terminated abnormally.\nLast Heartbeat: ${hb.lastHeartbeatStr} IST\nDowntime: ~${hb.downtimeMinutes} minutes\nLast PID: ${hb.lastPid}\nLast Status: ${hb.lastStatus}\nLast Error: ${hb.lastError || 'None recorded'}`,
          autoAction: 'Restarted by process manager, database & heartbeat restored'
        });
      }
    } catch (e) {
      console.error('Error checking crash heartbeat:', e.message);
    }

    // 2. Check Simulate Mode in Production
    if (config.SIMULATE_MODE) {
      await this.channels.sendAdminAlert({
        eventType: 'SIMULATE_MODE_ON_IN_PRODUCTION',
        severity: 'CRITICAL',
        title: 'Simulate Mode Active in Production',
        errorDetail: 'SIMULATE_MODE is set to TRUE at bot startup! Real payments and Meesho orders are bypassed. Ensure SIMULATE_MODE=false in live production.',
        autoAction: 'Running in simulated staging mode'
      });
    }

    // 3. Start Heartbeat Recorder (every 30 seconds)
    await this.db.recordHeartbeat(process.pid, 'running');
    this.heartbeatTimer = setInterval(async () => {
      try {
        await this.db.recordHeartbeat(process.pid, 'running');
      } catch (_) {}
    }, 30000);

    // 4. Start Background Critical Alert Repeat Reminder Job (every 60 seconds)
    this.channels.startCriticalReminderJob();

    // Global Error Catcher with Real-time Admin Alert
    this.bot.catch(async (err, ctx) => {
      console.error(`⚠️ Telegram Bot Error for ${ctx.updateType}:`, err.message);
      try {
        await this.channels.sendAdminAlert({
          eventType: 'TELEGRAM_BOT_RUNTIME_ERROR',
          severity: 'WARNING',
          userId: ctx.from?.id,
          errorDetail: `${err.message} (Update Type: ${ctx.updateType})`
        });
      } catch (_) {}
    });

    // Global Uncaught Exception Alert
    process.on('uncaughtException', async (err) => {
      console.error('🚨 UNCAUGHT EXCEPTION:', err);
      try {
        await this.channels.sendAdminAlert({
          eventType: 'BOT_CRASH_UNCAUGHT_EXCEPTION',
          severity: 'CRITICAL',
          errorDetail: `${err.message}\n${err.stack || ''}`
        });
        await this.db.recordHeartbeat(process.pid, 'crashed', err.message);
      } catch (_) {}
    });

    // Global Unhandled Promise Rejection Alert
    process.on('unhandledRejection', async (reason) => {
      console.error('🚨 UNHANDLED REJECTION:', reason);
      try {
        await this.channels.sendAdminAlert({
          eventType: 'BOT_UNHANDLED_PROMISE_REJECTION',
          severity: 'CRITICAL',
          errorDetail: `${reason?.message || reason}\n${reason?.stack || ''}`
        });
      } catch (_) {}
    });

    // Auto-configure Telegram Bot Profile Metadata (CashBachat)
    try {
      await this.bot.telegram.setMyName('CashBachat — Instant Cashback & Rewards').catch(() => {});
      await this.bot.telegram.setMyShortDescription('⚡ Scan & Earn Instant UPI Cashback | Daily Tasks & Fast Withdrawals 💰').catch(() => {});
      await this.bot.telegram.setMyDescription(
        '👋 Welcome to CashBachat — India\'s Smart Cashback Hub!\n\n' +
        '🎯 Complete Quick Shopping Tasks\n' +
        '💸 Earn Instant ₹5 - ₹20 Extra Cashback per Task\n' +
        '⚡ 100% Instant UPI & Bank Withdrawals\n' +
        '👥 Refer Friends & Earn ₹2 on every task they complete!\n\n' +
        'Niche \'Start\' dabayein aur apna pehla reward claim karein! 🚀'
      ).catch(() => {});
    } catch (_) {}

    // Start long-polling
    this.bot.launch(() => {
      console.log(`🤖 CashBachat Automation Bot launched successfully!`);
    });

    // Graceful stop handlers
    process.once('SIGINT', () => this.stop('SIGINT'));
    process.once('SIGTERM', () => this.stop('SIGTERM'));
  }

  // Proxy recovery loop (fix 5): re-test proxy every 30s while degraded;
  // on recovery, send a recovery alert and auto-resume prewarmer + claiming.
  startProxyRecoveryLoop() {
    if (this.proxyRecoveryTimer) return;
    this.proxyRecoveryTimer = setInterval(async () => {
      if (!this.degradedMode) {
        clearInterval(this.proxyRecoveryTimer);
        this.proxyRecoveryTimer = null;
        return;
      }
      try {
        const health = await meeshoApi.testProxy().catch(err => ({ success: false, error: err.message }));
        if (health.success) {
          this.degradedMode = false;
          clearInterval(this.proxyRecoveryTimer);
          this.proxyRecoveryTimer = null;
          console.log('✅ [PROXY RECOVERED] Residential proxy is back. Auto-resuming prewarmer + claiming.');
          await this.prewarmer.notifyProxyRecovered().catch(() => {});
          await this.channels.sendAdminAlert({
            eventType: 'PROXY_RECOVERED',
            severity: 'INFO',
            title: 'Proxy Recovered — Bot Resumed',
            errorDetail: 'Residential proxy health check passed after degraded startup. Prewarmer and Get Task claiming auto-resumed.',
            autoAction: 'No action needed'
          }).catch(() => {});
          this.prewarmer.start();
        }
      } catch (_) {}
    }, 30000);
  }

  // Shared confirm+place+credit path (fix 13): used by both the I Paid flow
  // and the admin Retry Order flow, with the same amount/UTR/double-place
  // guards. Returns { success, creditRes?, error? }.
  async placeOrderAndCredit(task) {
    // v3.2: same per-task lock as the I Paid handler. The handler already
    // holds it when it calls here (ownLock=false, no double-acquire); admin
    // Retry / Approve paths acquire it themselves, so no two entry points
    // can confirm+place+credit the same task concurrently.
    const ownLock = !this.paidProcessing.has(task.task_id);
    if (ownLock) this.paidProcessing.add(task.task_id);
    try {
    if (config.SIMULATE_MODE) {
      const creditRes = await this.db.completeTaskAndCredit(task.task_id, task.order_id, task.utr || null, task.paid_amount ?? null, task.juspay_txn_id || null);
      return { success: creditRes.success, creditRes, error: creditRes.success ? null : creditRes.message };
    }
    const account = await this.db.get('SELECT * FROM accounts WHERE id = ?', [task.account_id]);
    if (!account || !account.session_json) {
      return { success: false, error: 'Account record not found' };
    }
    const confirmRes = await meeshoApi.confirmPayment({
      session: account.session_json,
      orderNum: task.order_id,
      cartSession: task.cart_session,
      simulate: false
    });
    if (!confirmRes.success) {
      return { success: false, error: confirmRes.error || 'Meesho confirmPayment rejected' };
    }
    const placeRes = await meeshoApi.placeOrder({
      session: account.session_json,
      orderNum: task.order_id,
      cartSession: task.cart_session,
      simulate: false
    });
    if (!placeRes.success) {
      return { success: false, error: placeRes.error || 'Meesho placeOrder rejected' };
    }
    const creditRes = await this.db.completeTaskAndCredit(task.task_id, task.order_id, task.utr || null, task.paid_amount ?? null, task.juspay_txn_id || null);
    if (!creditRes.success) {
      return { success: false, creditRes, error: creditRes.message };
    }
    return { success: true, creditRes };
    } finally {
      if (ownLock) this.paidProcessing.delete(task.task_id);
    }
  }

  // Live countdown ticker (fix 11): edit the task card once a minute with the
  // remaining time until expiry. Stops on expiry, on payment/settlement, or
  // when the message is gone. One edit per minute per active task, max.
  startTaskCountdown({ taskId, chatId, messageId, orderRef, amount, bonus, upiIntentUrl, orderId, expiresAt }) {
    this.stopTaskCountdown(taskId);
    const tick = async () => {
      try {
        const task = await this.db.get('SELECT status, expires_at FROM tasks WHERE task_id = ?', [taskId]);
        const nowSec = Math.floor(Date.now() / 1000);
        if (!task || task.status !== 'pending' || nowSec >= (task.expires_at || expiresAt)) {
          this.stopTaskCountdown(taskId);
          return;
        }
        const caption = ui.buildTaskCard({
          taskId, orderRef, amount, bonus,
          expiresAt: task.expires_at || expiresAt,
          upiIntentUrl, orderId
        });
        await this.bot.telegram.editMessageCaption(chatId, messageId, undefined, caption, {
          parse_mode: 'HTML',
          reply_markup: ui.makeTaskInlineKeyboard(taskId, upiIntentUrl)
        });
      } catch (_) {
        // Message deleted / edit failed — stop ticking silently.
        this.stopTaskCountdown(taskId);
      }
    };
    const timer = setInterval(tick, 60000);
    this.countdownTimers.set(taskId, { timer, chatId, messageId });
  }

  stopTaskCountdown(taskId) {
    const entry = this.countdownTimers.get(taskId);
    if (entry) {
      clearInterval(entry.timer);
      this.countdownTimers.delete(taskId);
    }
  }

  async stop(signal = '') {
    console.log(`Stopping bot gracefully (${signal})...`);
    if (this.heartbeatTimer) clearInterval(this.heartbeatTimer);
    if (this.proxyRecoveryTimer) clearInterval(this.proxyRecoveryTimer);
    for (const taskId of [...this.countdownTimers.keys()]) this.stopTaskCountdown(taskId);
    this.channels.stopCriticalReminderJob();
    try {
      await this.db.recordHeartbeat(process.pid, 'clean_stop');
    } catch (_) {}
    this.quarantine.stop();
    this.prewarmer.stop();
    this.bot.stop(signal);
    this.db.close();
  }

  // ═══════════════════════════════════════════════════════════════════════════
  // MIDDLEWARES & GATEKEEPER
  // ═══════════════════════════════════════════════════════════════════════════
  registerMiddlewares() {
    // 1. Logging & User Registration Middleware
    this.bot.use(async (ctx, next) => {
      if (ctx.from) {
        const userId = ctx.from.id;
        const username = ctx.from.username || ctx.from.first_name || '';
        await this.db.getOrCreateUser(userId, username);
      }
      return next();
    });

    // 2. Channel Gatekeeper Middleware (for non-admin users)
    this.bot.use(async (ctx, next) => {
      if (!ctx.from) return next();
      if (ctx.from.id === config.MASTER_ADMIN_ID) return next();
      if (!config.GATEKEEPER_CHANNEL) return next();

      try {
        const member = await ctx.telegram.getChatMember(`@${config.GATEKEEPER_CHANNEL}`, ctx.from.id);
        if (member.status === 'left' || member.status === 'kicked') {
          return ctx.reply(
            `📢 <b>${ui.toSmallCaps('bot use karne ke liye hamara official channel join karna zaroori hai!')}</b>\n\nChannel join karein aur phir se <code>/start</code> dabayein.`,
            {
              parse_mode: 'HTML',
              reply_markup: {
                inline_keyboard: [
                  [ui.btn(`📢 ${ui.toSmallCaps('join official channel')}`, null, `https://t.me/${config.GATEKEEPER_CHANNEL}`, 'primary')]
                ]
              }
            }
          );
        }
      } catch (e) {
        // If channel check fails, proceed gracefully
      }
      return next();
    });
  }

  // ═══════════════════════════════════════════════════════════════════════════
  // USER HANDLERS
  // ═══════════════════════════════════════════════════════════════════════════
  registerUserHandlers() {
    // /start Handler: Removes bottom keyboard & renders CA-style Rich Card with Colorful Inline Buttons
    this.bot.command(['start', 'menu'], async (ctx) => {
      const text = ctx.message.text.trim();
      const parts = text.split(' ');
      let referrerId = 0;

      if (parts.length > 1) {
        const refArg = parseInt(parts[1], 10);
        if (!isNaN(refArg) && refArg !== ctx.from.id) {
          referrerId = refArg;
        }
      }

      const user = await this.db.getOrCreateUser(ctx.from.id, ctx.from.username || ctx.from.first_name, referrerId);

      // Cleanly remove any bottom reply keyboard from user screen
      try {
        const rm = await ctx.reply('✨', { reply_markup: { remove_keyboard: true } });
        await ctx.deleteMessage(rm.message_id);
      } catch (e) {}

      const bonus = parseFloat(await this.db.getSetting('default_bonus', config.DEFAULTS.BONUS_PAYOUT));
      const referral = parseFloat(await this.db.getSetting('referral_reward', config.DEFAULTS.REFERRAL_REWARD));
      const accStats = await this.db.getAccountStats();

      const { richHtml, fallbackHtml } = ui.buildMainMenuRichCard({
        user,
        bonus,
        referralReward: referral,
        poolCount: accStats.available
      });

      return rich.sendRichMessage(ctx.chat.id, richHtml, fallbackHtml, ui.makeMainMenuInlineKeyboard());
    });

    // Convenience Slash Commands & Legacy Button Fallbacks
    this.bot.command(['task', 'gettask'], async (ctx) => this.handleGetTask(ctx));

    this.bot.command('wallet', async (ctx) => {
      const user = await this.db.getUser(ctx.from.id);
      const balance = parseFloat(user.wallet_balance || 0);
      const tasksDone = user.total_tasks_done || 0;
      const minWd = parseFloat(await this.db.getSetting('min_withdrawal', config.DEFAULTS.MIN_WITHDRAWAL));
      const { richHtml, fallbackHtml } = ui.buildWalletRichCard({ balance, tasksDone, minWd });
      return rich.sendRichMessage(ctx.chat.id, richHtml, fallbackHtml, ui.makeSubPageKeyboard(true));
    });

    this.bot.command(['refer', 'invite'], async (ctx) => {
      const refReward = parseFloat(await this.db.getSetting('referral_reward', config.DEFAULTS.REFERRAL_REWARD));
      const refLink = `https://t.me/${config.BOT_USERNAME}?start=${ctx.from.id}`;
      const referredUsers = await this.db.all('SELECT * FROM users WHERE referred_by = ?', [ctx.from.id]);
      let totalRefEarnings = 0;
      const refLedger = await this.db.all('SELECT amount FROM ledger WHERE user_id = ? AND entry_type = "CREDIT_REFERRAL"', [ctx.from.id]);
      for (const r of refLedger) totalRefEarnings += parseFloat(r.amount);
      const { richHtml, fallbackHtml } = ui.buildReferralRichCard({
        refLink,
        totalFriends: referredUsers.length,
        totalEarnings: totalRefEarnings,
        refReward
      });
      return rich.sendRichMessage(ctx.chat.id, richHtml, fallbackHtml, ui.makeSubPageKeyboard(false));
    });

    this.bot.command('history', async (ctx) => this.sendHistoryView(ctx));

    this.bot.command('support', async (ctx) => {
      const supportUsername = await this.db.getSetting('support_username', 'Earndaily_admin');
      const { richHtml, fallbackHtml } = ui.buildSupportRichCard(supportUsername);
      return rich.sendRichMessage(ctx.chat.id, richHtml, fallbackHtml, ui.makeSubPageKeyboard(false));
    });

    // Handle legacy persistent keyboard text clicks if any old keyboard remains
    this.bot.hears(['🎯 Get Task', 'Get Task', '🎯 ɢᴇᴛ ᴛᴀsᴋ'], async (ctx) => this.handleGetTask(ctx));
    this.bot.hears(['💼 Wallet', 'Wallet', '💼 ᴡᴀʟʟᴇᴛ'], async (ctx) => {
      const user = await this.db.getUser(ctx.from.id);
      const balance = parseFloat(user.wallet_balance || 0);
      const tasksDone = user.total_tasks_done || 0;
      const minWd = parseFloat(await this.db.getSetting('min_withdrawal', config.DEFAULTS.MIN_WITHDRAWAL));
      const { richHtml, fallbackHtml } = ui.buildWalletRichCard({ balance, tasksDone, minWd });
      return rich.sendRichMessage(ctx.chat.id, richHtml, fallbackHtml, ui.makeSubPageKeyboard(true));
    });
    this.bot.hears(['👥 Refer & Earn', 'Refer & Earn', '👥 ʀᴇꜰᴇʀ & ᴇᴀʀɴ'], async (ctx) => {
      const refReward = parseFloat(await this.db.getSetting('referral_reward', config.DEFAULTS.REFERRAL_REWARD));
      const refLink = `https://t.me/${config.BOT_USERNAME}?start=${ctx.from.id}`;
      const referredUsers = await this.db.all('SELECT * FROM users WHERE referred_by = ?', [ctx.from.id]);
      let totalRefEarnings = 0;
      const refLedger = await this.db.all('SELECT amount FROM ledger WHERE user_id = ? AND entry_type = "CREDIT_REFERRAL"', [ctx.from.id]);
      for (const r of refLedger) totalRefEarnings += parseFloat(r.amount);
      const { richHtml, fallbackHtml } = ui.buildReferralRichCard({
        refLink,
        totalFriends: referredUsers.length,
        totalEarnings: totalRefEarnings,
        refReward
      });
      return rich.sendRichMessage(ctx.chat.id, richHtml, fallbackHtml, ui.makeSubPageKeyboard(false));
    });
    this.bot.hears(['📜 History', 'History', '📜 ʜɪsᴛᴏʀʏ'], async (ctx) => this.sendHistoryView(ctx));
    this.bot.hears(['🆘 Support', 'Support', '🆘 sᴜᴘᴘᴏʀᴛ'], async (ctx) => {
      const supportUsername = await this.db.getSetting('support_username', 'Earndaily_admin');
      const { richHtml, fallbackHtml } = ui.buildSupportRichCard(supportUsername);
      return rich.sendRichMessage(ctx.chat.id, richHtml, fallbackHtml, ui.makeSubPageKeyboard(false));
    });

    // Interactive Text Input Handler (for Withdrawals)
    this.bot.on('text', async (ctx, next) => {
      const state = this.userStates.get(ctx.from.id);
      if (!state) return next();

      if (state.action === 'AWAIT_WD_AMOUNT') {
        const amt = parseFloat(ctx.message.text.trim());
        const minWd = parseFloat(await this.db.getSetting('min_withdrawal', config.DEFAULTS.MIN_WITHDRAWAL));
        const user = await this.db.getUser(ctx.from.id);

        if (isNaN(amt) || amt < minWd || amt > user.wallet_balance) {
          return ctx.reply(`❌ Invalid amount! Amount ${ui.formatInr(minWd)} se ${ui.formatInr(user.wallet_balance)} ke beech honi chahiye.`);
        }

        state.amount = amt;
        state.action = state.method === 'upi' ? 'AWAIT_WD_UPI' : 'AWAIT_WD_BANK';
        this.userStates.set(ctx.from.id, state);

        if (state.method === 'upi') {
          return ctx.reply('📱 Apna UPI ID / VPA enter karein (e.g. <code>9876543210@paytm</code> ya <code>name@oksbi</code>):', { parse_mode: 'HTML' });
        } else {
          return ctx.reply('🏦 Apni Bank Details enter karein:\nFormat: <code>Account Number, IFSC Code, Account Holder Name</code>', { parse_mode: 'HTML' });
        }
      }

      if (state.action === 'AWAIT_WD_UPI' || state.action === 'AWAIT_WD_BANK') {
        const details = ctx.message.text.trim();
        this.userStates.delete(ctx.from.id);

        const res = await this.db.requestWithdrawal(ctx.from.id, state.amount, state.method, details);
        if (!res.success) {
          return ctx.reply(`❌ Withdrawal fail ho gaya: ${res.message}`);
        }

        // Post to Channel 1 (Withdrawal Hub)
        await this.channels.postWithdrawalRequest(res);

        const successCard = 
`✅ <b>${ui.toSmallCaps('withdrawal request submitted')}!</b>
━━━━━━━━━━━━━━━━━━━━━━
<blockquote>
💵 <b>${ui.toSmallCaps('amount')}:</b> <code>${ui.formatInr(res.amount)}</code>
💳 <b>${ui.toSmallCaps('method')}:</b> ${res.method.toUpperCase()}
📝 <b>${ui.toSmallCaps('details')}:</b> <code>${details}</code>
</blockquote>

<i>Admin verification ke baad paisa aapke account me bhej diya jayega!</i>`;

        return ctx.reply(successCard, {
          parse_mode: 'HTML',
          reply_markup: ui.makeSubPageKeyboard(false)
        });
      }

      // Admin Interactive Campaign Creation Flow
      if (ctx.from.id === config.MASTER_ADMIN_ID && state.action && state.action.startsWith('ADMIN_CAMP_')) {
        const input = ctx.message.text.trim();

        if (state.action === 'ADMIN_CAMP_URL') {
          let pId = input;
          const match = input.match(/\/p\/([a-zA-Z0-9]+)/) || input.match(/productId=([a-zA-Z0-9]+)/);
          if (match) pId = match[1];

          state.productUrl = input;
          state.productId = pId;
          state.action = 'ADMIN_CAMP_BONUS';
          this.userStates.set(ctx.from.id, state);

          return ctx.reply(
            `📦 <b>Product ID:</b> <code>${pId}</code>\n\n💵 <b>User Bonus Payout (₹)</b> enter karein (e.g. <code>5</code> ya <code>10</code>):`,
            {
              parse_mode: 'HTML',
              reply_markup: {
                inline_keyboard: [[ui.btn(`❌ ${ui.toSmallCaps('cancel')}`, 'admin_cancel_flow', null, 'danger')]]
              }
            }
          );
        }

        if (state.action === 'ADMIN_CAMP_BONUS') {
          const bonus = parseFloat(input);
          if (isNaN(bonus) || bonus < 0) {
            return ctx.reply('❌ Invalid bonus amount. Kripya valid number enter karein (e.g. 5):');
          }

          state.bonusPayout = bonus;
          state.action = 'ADMIN_CAMP_CAP';
          this.userStates.set(ctx.from.id, state);

          return ctx.reply(
            `💵 <b>Bonus Set:</b> ₹${bonus}\n\n🛡️ <b>Maximum QR Price Cap (₹)</b> enter karein (e.g. <code>45</code>):\n<i>(Agar dynamic cart rate isse upar gaya toh system order block karega)</i>`,
            {
              parse_mode: 'HTML',
              reply_markup: {
                inline_keyboard: [[ui.btn(`❌ ${ui.toSmallCaps('cancel')}`, 'admin_cancel_flow', null, 'danger')]]
              }
            }
          );
        }

        if (state.action === 'ADMIN_CAMP_CAP') {
          const cap = parseFloat(input);
          if (isNaN(cap) || cap <= 0) {
            return ctx.reply('❌ Invalid cap amount. Kripya valid number enter karein (e.g. 45):');
          }

          state.maxQrAmount = cap;
          state.action = 'ADMIN_CAMP_TARGET';
          this.userStates.set(ctx.from.id, state);

          return ctx.reply(
            `🛡️ <b>Max Cap Set:</b> ₹${cap}\n\n🎯 <b>Total Target Orders</b> enter karein (e.g. <code>1000</code> ya <code>10000</code>):`,
            {
              parse_mode: 'HTML',
              reply_markup: {
                inline_keyboard: [[ui.btn(`❌ ${ui.toSmallCaps('cancel')}`, 'admin_cancel_flow', null, 'danger')]]
              }
            }
          );
        }

        if (state.action === 'ADMIN_CAMP_TARGET') {
          const target = parseInt(input, 10);
          if (isNaN(target) || target <= 0) {
            return ctx.reply('❌ Invalid target. Kripya valid positive integer enter karein (e.g. 1000):');
          }

          state.totalTarget = target;
          state.action = 'ADMIN_CAMP_NEW_ADDR';
          this.userStates.set(ctx.from.id, state);

          const savedAddrs = await this.db.getSavedAddresses();
          const addrButtons = savedAddrs.map(a => [
            ui.btn(`📍 Use Saved: ${a.label || a.name} (${a.city})`, `admin_pick_addr_${a.id}`, null, 'primary')
          ]);
          addrButtons.push([ui.btn(`❌ Cancel`, 'admin_cancel_flow', null, 'danger')]);

          return ctx.reply(
            `📍 <b>Step 4: Delivery Address Bhejein (JSON Format)</b>\n━━━━━━━━━━━━━━━━━━━━━━━━━━━━\n` +
            `Apna <b>Meesho Delivery Address JSON</b> yahan direct paste karein:\n\n` +
            `<b>Example Address JSON:</b>\n` +
            `<code>{\n  "name": "Pooja Verma",\n  "phone": "9876543210",\n  "pincode": "110001",\n  "city": "New Delhi",\n  "state": "Delhi",\n  "street": "Flat 102 Connaught Place",\n  "landmark": "Near Metro Gate 2"\n}</code>\n\n` +
            `<i>Ya fir niche diye gaye saved address button par tap karein:</i>`,
            { parse_mode: 'HTML', reply_markup: { inline_keyboard: addrButtons } }
          );
        }

        if (state.action === 'ADMIN_CAMP_NEW_ADDR' || state.action === 'ADMIN_CAMP_ADDRESS') {
          const parsed = parseAddressInput(input);
          if (!parsed.success) {
            return ctx.reply(
              `❌ ${parsed.error}\n\nKripya valid Meesho Address JSON paste karein:\n<code>{\n  "name": "Pooja Verma",\n  "phone": "9876543210",\n  "pincode": "110001",\n  "city": "New Delhi",\n  "state": "Delhi",\n  "street": "Flat 102 Connaught Place",\n  "landmark": "Near Metro Gate 2"\n}</code>`,
              { parse_mode: 'HTML' }
            );
          }

          const addrObj = parsed.address;
          const addrId = await this.db.saveAddress(addrObj);
          addrObj.id = addrId;

          this.userStates.delete(ctx.from.id);
          await this.db.run('UPDATE campaigns SET status = "paused" WHERE status = "active"');

          const campId = await this.db.createCampaign({
            productUrl: state.productUrl,
            productId: state.productId,
            bonusPayout: state.bonusPayout,
            maxQrAmount: state.maxQrAmount,
            totalTarget: state.totalTarget,
            addressJson: JSON.stringify(addrObj)
          });

          const accStats = await this.db.getAccountStats();

          return ctx.reply(
`🎉 <b>${ui.toSmallCaps('campaign successfully launched')}!</b>
━━━━━━━━━━━━━━━━━━━━━━━━━━━━
<blockquote>
🆔 <b>${ui.toSmallCaps('campaign id')}:</b> <code>#${campId}</code>
📦 <b>${ui.toSmallCaps('product id')}:</b> <code>${state.productId}</code>
💵 <b>${ui.toSmallCaps('user bonus')}:</b> <b>${ui.formatInr(state.bonusPayout)}</b>
🛡️ <b>${ui.toSmallCaps('max qr cap')}:</b> <b>${ui.formatInr(state.maxQrAmount)}</b>
🎯 <b>${ui.toSmallCaps('target orders')}:</b> <b>${state.totalTarget.toLocaleString('en-IN')}</b>
📍 <b>${ui.toSmallCaps('delivery address')}:</b> <b>${addrObj.name}, ${addrObj.city} (${addrObj.pincode})</b>
📱 <b>${ui.toSmallCaps('ready accounts')}:</b> <b>${accStats.available.toLocaleString('en-IN')} Available</b>
</blockquote>

<i>Users ab direct "Get Task" dabakar is product ke orders place kar sakte hain!</i>`,
            {
              parse_mode: 'HTML',
              reply_markup: {
                inline_keyboard: [
                  [ui.btn(`💼 ${ui.toSmallCaps('back to admin panel')}`, 'admin_panel', null, 'primary')]
                ]
              }
            }
          );
        }
      }

      // Admin Settings Dynamic Configuration Text Inputs
      if (ctx.from.id === config.MASTER_ADMIN_ID && state.action && state.action.startsWith('AWAIT_SETTING_')) {
        const val = ctx.message.text.trim();
        const settingMap = {
          'AWAIT_SETTING_BONUS': { key: 'default_bonus', num: true, isCamp: true },
          'AWAIT_SETTING_REFERRAL': { key: 'referral_reward', num: true },
          'AWAIT_SETTING_MINWD': { key: 'min_withdrawal', num: true },
          'AWAIT_SETTING_MAXCAP': { key: 'default_max_qr', num: true, isCamp: true },
          'AWAIT_SETTING_FAILED_LIMIT': { key: 'failed_limit', num: true },
          'AWAIT_SETTING_SUPPORT': { key: 'support_username', num: false },
          'AWAIT_SETTING_ALERT_CHAT': { key: 'alert_chat_id', num: false }
        };

        const targetSetting = settingMap[state.action];
        if (targetSetting) {
          if (targetSetting.num) {
            const numVal = parseFloat(val);
            if (isNaN(numVal) || numVal < 0) {
              return ctx.reply('❌ Invalid number! Kripya valid positive value enter karein:');
            }
          }

          await this.db.setSetting(targetSetting.key, val);

          // Update active campaign if bonus or cap was modified
          if (targetSetting.isCamp) {
            if (targetSetting.key === 'default_bonus') {
              await this.db.run('UPDATE campaigns SET bonus_payout = ? WHERE status = "active"', [parseFloat(val)]);
            } else if (targetSetting.key === 'default_max_qr') {
              await this.db.run('UPDATE campaigns SET max_qr_amount = ? WHERE status = "active"', [parseFloat(val)]);
            }
          }

          this.userStates.delete(ctx.from.id);
          const allSettings = await this.db.getAllSettings();
          const card = ui.buildAdminSettingsCard(allSettings);
          const kb = ui.makeAdminSettingsKeyboard(allSettings);

          return ctx.reply(`✅ <b>Setting Updated:</b> <code>${targetSetting.key}</code> = <b>${val}</b>\n\n${card}`, {
            parse_mode: 'HTML',
            reply_markup: kb
          });
        }
      }

      // Admin Order Lookup Text Input
      if (ctx.from.id === config.MASTER_ADMIN_ID && state.action === 'ADMIN_LOOKUP_ORDER') {
        const input = ctx.message.text.trim();
        this.userStates.delete(ctx.from.id);
        const audit = await this.db.getOrderAudit(input);
        if (!audit) {
          return ctx.reply(`❌ Order ref / ID <code>${input}</code> ka koi audit record nahi mila.`, {
            parse_mode: 'HTML',
            reply_markup: { inline_keyboard: [[ui.btn('‹ Back to Admin Panel', 'admin_panel', null, 'primary')]] }
          });
        }

        const card =
`🔍 <b>ORDER FORENSIC AUDIT RECORD</b>
━━━━━━━━━━━━━━━━━━━━━━━━━━━━
<blockquote>
🔖 <b>Order Ref:</b> <code>${audit.order_ref || audit.task_id}</code>
🆔 <b>Task ID:</b> <code>${audit.task_id}</code>
📱 <b>Assigned Account:</b> <code>${audit.account_phone || audit.phone || 'N/A'}</code>
👤 <b>Claimed By User:</b> <code>${audit.user_id} (@${audit.username || 'unknown'})</code>
📦 <b>Meesho Order ID:</b> <code>${audit.order_id || 'Not Placed Yet'}</code>
💵 <b>QR Amount:</b> ${ui.formatInr(audit.qr_amount)} (+${ui.formatInr(audit.bonus)} Bonus)
⚡ <b>Status:</b> <b>${audit.status.toUpperCase()}</b>
</blockquote>

⏱️ <b>Audit Timeline:</b>
• Cart Prepared: <code>${audit.cart_prepared_at ? new Date(audit.cart_prepared_at * 1000).toLocaleString('en-IN', { timeZone: 'Asia/Kolkata' }) : 'N/A'}</code>
• Task Claimed: <code>${audit.task_claimed_at ? new Date(audit.task_claimed_at * 1000).toLocaleString('en-IN', { timeZone: 'Asia/Kolkata' }) : 'N/A'}</code>
• Payment Verified: <code>${audit.paid_at ? new Date(audit.paid_at * 1000).toLocaleString('en-IN', { timeZone: 'Asia/Kolkata' }) : 'Pending'}</code>
• Order Placed: <code>${audit.placed_at ? new Date(audit.placed_at * 1000).toLocaleString('en-IN', { timeZone: 'Asia/Kolkata' }) : 'Pending'}</code>
${audit.failure_reason ? `❌ <b>Failure Reason:</b> <code>${audit.failure_reason}</code>\n` : ''}`;

        return ctx.reply(card, {
          parse_mode: 'HTML',
          reply_markup: { inline_keyboard: [[ui.btn('‹ Back to Admin Panel', 'admin_panel', null, 'primary')]] }
        });
      }

      // Admin User Manager Text Input
      if (ctx.from.id === config.MASTER_ADMIN_ID && state.action === 'ADMIN_MANAGE_USER') {
        const input = ctx.message.text.trim();
        this.userStates.delete(ctx.from.id);
        const cleanInput = input.replace('@', '').trim();
        const targetUser = await this.db.get('SELECT * FROM users WHERE telegram_id = ? OR username = ?', [cleanInput, cleanInput]);
        if (!targetUser) {
          return ctx.reply(`❌ User <code>${input}</code> nahi mila database me.`, {
            parse_mode: 'HTML',
            reply_markup: { inline_keyboard: [[ui.btn('‹ Back to Admin Panel', 'admin_panel', null, 'primary')]] }
          });
        }

        const failedLimitSetting = parseInt(await this.db.getSetting('failed_limit', config.DEFAULTS.FAILED_PAYMENT_LIMIT), 10);
        const card =
`👤 <b>USER COMMAND DOSSIER</b>
━━━━━━━━━━━━━━━━━━━━━━━━━━━━
<blockquote>
🆔 <b>Telegram ID:</b> <code>${targetUser.telegram_id}</code>
🏷️ <b>Username:</b> @${targetUser.username || 'None'}
💰 <b>Wallet Balance:</b> ${ui.formatInr(targetUser.wallet_balance)}
🎯 <b>Tasks Completed:</b> ${targetUser.total_tasks_done}
🚫 <b>Consecutive Failed Payments:</b> ${targetUser.failed_payment_count} / ${failedLimitSetting}
🛡️ <b>Account Status:</b> ${targetUser.is_blocked ? '🔴 BLOCKED' : '🟢 ACTIVE'}
</blockquote>`;

        const buttons = [
          [ui.btn('🟢 Reset Failed Limit & Unblock', `admin_reset_user_${targetUser.telegram_id}`, null, 'success')],
          [ui.btn(targetUser.is_blocked ? '🟢 Unblock User' : '🚫 Block User', targetUser.is_blocked ? `admin_unblock_user_${targetUser.telegram_id}` : `admin_block_user_${targetUser.telegram_id}`, null, targetUser.is_blocked ? 'success' : 'danger')],
          [ui.btn('‹ Back to Admin Panel', 'admin_panel', null, 'primary')]
        ];

        return ctx.reply(card, { parse_mode: 'HTML', reply_markup: { inline_keyboard: buttons } });
      }

      // Admin Broadcast Text Input (Non-blocking background dispatch)
      if (ctx.from.id === config.MASTER_ADMIN_ID && state.action === 'ADMIN_BROADCAST') {
        const broadcastText = ctx.message.text.trim();
        this.userStates.delete(ctx.from.id);
        const allUsers = await this.db.all('SELECT telegram_id FROM users');
        const adminChatId = ctx.chat.id;
        await ctx.reply(`📢 Broadcast background me queue ho gaya hai (${allUsers.length} users). Complete hone par summary milegi.`);

        setImmediate(async () => {
          let sent = 0;
          let failed = 0;
          const batchSize = 25;
          for (let i = 0; i < allUsers.length; i += batchSize) {
            const batch = allUsers.slice(i, i + batchSize);
            await Promise.all(batch.map(async (u) => {
              try {
                await this.bot.telegram.sendMessage(u.telegram_id, broadcastText, { parse_mode: 'HTML' });
                sent++;
              } catch (e) {
                const retryAfter = e?.response?.parameters?.retry_after;
                if (retryAfter) {
                  await new Promise(r => setTimeout(r, (retryAfter + 1) * 1000));
                  try {
                    await this.bot.telegram.sendMessage(u.telegram_id, broadcastText, { parse_mode: 'HTML' });
                    sent++;
                    return;
                  } catch (_) {}
                }
                failed++;
              }
            }));
            if (i + batchSize < allUsers.length) {
              await new Promise(r => setTimeout(r, 1000));
            }
          }
          await this.bot.telegram.sendMessage(
            adminChatId,
            `✅ <b>Broadcast Completed!</b>\n\n• Successfully Sent: <b>${sent}</b>\n• Failed / Blocked: <b>${failed}</b>`,
            {
              parse_mode: 'HTML',
              reply_markup: { inline_keyboard: [[ui.btn('‹ Back to Admin Panel', 'admin_panel', null, 'primary')]] }
            }
          ).catch(() => {});
        });
        return;
      }

      return next();
    });
  }

  async sendHistoryView(ctx, replaceMsgId = null, page = 0) {
    const perPage = 10;
    const safePage = Math.max(0, parseInt(page, 10) || 0);
    const tasks = await this.db.all(
      'SELECT * FROM tasks WHERE user_id = ? ORDER BY created_at DESC LIMIT ? OFFSET ?',
      [ctx.from.id, perPage, safePage * perPage]
    );
    const countRow = await this.db.get('SELECT COUNT(*) as total FROM tasks WHERE user_id = ?', [ctx.from.id]);
    const totalCount = countRow ? countRow.total : tasks.length;
    const { richHtml, fallbackHtml } = ui.buildHistoryRichCard(tasks, totalCount);
    const kb = ui.makeSubPageKeyboard(false);
    const pageRow = [];
    if (safePage > 0) pageRow.push(ui.btn('‹ Prev', `nav_history_page_${safePage - 1}`, null, 'primary'));
    if (tasks.length === perPage && (safePage + 1) * perPage < totalCount) {
      pageRow.push(ui.btn('Next ›', `nav_history_page_${safePage + 1}`, null, 'primary'));
    }
    if (pageRow.length > 0) kb.inline_keyboard.unshift(pageRow);
    if (replaceMsgId) {
      return rich.sendOrReplaceRichMessage(ctx.chat.id, replaceMsgId, richHtml, fallbackHtml, kb);
    }
    return rich.sendRichMessage(ctx.chat.id, richHtml, fallbackHtml, kb);
  }

  // ═══════════════════════════════════════════════════════════════════════════
  // TASK CLAIM & EXECUTION ENGINE (Sub-2s QR Delivery + Prewarmer Fast Path)
  // ═══════════════════════════════════════════════════════════════════════════
  async handleGetTask(ctx) {
    const userId = ctx.from.id;
    const username = ctx.from.username || ctx.from.first_name || '';
    const now = Math.floor(Date.now() / 1000);

    // 1. Eligibility Check (User block status and failed payment count)
    const user = await this.db.getUser(userId);
    const failedLimit = parseInt(await this.db.getSetting('failed_limit', config.DEFAULTS.FAILED_PAYMENT_LIMIT), 10);
    if (user) {
      if (user.is_blocked) {
        return ctx.reply('❌ Aapka account admin dwara block kiya gaya hai.', {
          reply_markup: ui.makeSubPageKeyboard(false)
        });
      }
      if (user.failed_payment_count >= failedLimit) {
        return ctx.reply(`❌ Aapne consecutive unpaid limit (${failedLimit}) reach kar li hai. Support se contact karein.`, {
          reply_markup: ui.makeSubPageKeyboard(false)
        });
      }
    }

    // 2. Check if user already has an active pending task
    const activeTask = await this.db.get(
      'SELECT * FROM tasks WHERE user_id = ? AND status = "pending" AND expires_at > ?',
      [userId, now]
    );
    if (activeTask) {
      if (activeTask.upi_intent_url) {
        let qrBuffer = null;
        try {
          qrBuffer = meeshoApi.generateQrPngBuffer(activeTask.upi_intent_url);
        } catch (_) {}
        const caption = ui.buildTaskCard({
          taskId: activeTask.task_id,
          orderRef: activeTask.order_ref,
          amount: activeTask.qr_amount,
          bonus: activeTask.bonus,
          expiresAt: activeTask.expires_at,
          upiIntentUrl: activeTask.upi_intent_url,
          orderId: activeTask.order_id
        });
        const inlineKeyboard = ui.makeTaskInlineKeyboard(activeTask.task_id, activeTask.upi_intent_url);
        if (qrBuffer) {
          const sent = await ctx.replyWithPhoto(
            { source: qrBuffer },
            { caption: `⚠️ <b>Aapka pehle se ek task pending hai:</b>\n\n${caption}`, parse_mode: 'HTML', reply_markup: inlineKeyboard }
          );
          if (sent && sent.message_id) {
            this.startTaskCountdown({
              taskId: activeTask.task_id, chatId: ctx.chat.id, messageId: sent.message_id,
              orderRef: activeTask.order_ref, amount: activeTask.qr_amount, bonus: activeTask.bonus,
              upiIntentUrl: activeTask.upi_intent_url, orderId: activeTask.order_id,
              expiresAt: activeTask.expires_at
            });
          }
          return sent;
        }
      }
      return ctx.reply('⚠️ Aapka pehle se ek task pending hai! Pehle use complete karein ya cancel karein.', {
        reply_markup: ui.makeSubPageKeyboard(false)
      });
    }

    // Rate limit (fix 9): 1 Get Task per 30s per user, friendly message.
    const lastAttempt = this.getTaskLastAt.get(userId) || 0;
    if (Date.now() - lastAttempt < 30000) {
      const waitSec = Math.ceil((30000 - (Date.now() - lastAttempt)) / 1000);
      return ctx.reply(`⏳ Aapne abhi-abhi Get Task dabaya tha. Kripya ${waitSec} second baad dobara try karein.`, {
        reply_markup: ui.makeSubPageKeyboard(false)
      });
    }

    // Degraded gate (fix 5): proxy down -> no new claims, no accounts burned.
    if (this.degradedMode) {
      return ctx.reply('⚠️ Network/Proxy connection me temporary dikkat hai, isliye naye tasks abhi pause hain. Admin ko alert bhej diya gaya hai — kripya kuch der baad dobara try karein.', {
        reply_markup: ui.makeSubPageKeyboard(false)
      });
    }

    // 3. Instant Loading Status Feedback (Telegram Animated Progress)
    const loadingMsg = await ctx.reply(
      '⏳ <b>CashBachat task generate ho raha hai...</b>\n<i>(Live preorder aur QR code ban raha hai, bas 2 second...)</i>',
      { parse_mode: 'HTML' }
    ).catch(() => null);
    ctx.sendChatAction('upload_photo').catch(() => {});

    // Get Task queue (fix 9): FIFO, max 20 pending. The "preparing" reply
    // above is instant; heavy preorder work runs one job at a time so a
    // burst never blocks Telegram polling.
    this.getTaskLastAt.set(userId, Date.now());
    if (this.getTaskQueue.length >= 20) {
      if (loadingMsg) await ctx.telegram.deleteMessage(ctx.chat.id, loadingMsg.message_id).catch(() => {});
      return ctx.reply('⚠️ Abhi bahut saare users task le rahe hain. Kripya 10 second baad dobara try karein.', {
        reply_markup: ui.makeSubPageKeyboard(false)
      });
    }
    this.getTaskQueue.push({ ctx, userId, username, loadingMsg });
    this.processGetTaskQueue().catch(err => console.error('Get Task queue error:', err.message));
  }

  // Get Task queue worker (fix 9): jobs run sequentially.
  async processGetTaskQueue() {
    if (this.getTaskQueueProcessing) return;
    this.getTaskQueueProcessing = true;
    try {
      while (this.getTaskQueue.length > 0) {
        const job = this.getTaskQueue.shift();
        try {
          await this.processGetTaskJob(job.ctx, job.userId, job.username, job.loadingMsg);
        } catch (err) {
          console.error('Get Task job failed:', err.message);
          try { await job.ctx.reply('❌ Task generate karne me dikkat aayi. Dobara try karein.'); } catch (_) {}
        }
      }
    } finally {
      this.getTaskQueueProcessing = false;
    }
  }

  // Heavy Get Task work (prewarmer fast path + on-demand preorder).
  async processGetTaskJob(ctx, userId, username, loadingMsg) {
    const now = Math.floor(Date.now() / 1000);
    // 4. FAST PATH: Step 5 Prepared Cart Session ➔ Real-Time Finalization on Click (~1.5s)
    const ready = await this.prewarmer.claimPreparedCart(userId, username);
    if (ready && ready.success && ready.preorderRes && ready.preorderRes.qrPngBuffer) {
      if (loadingMsg) {
        await ctx.telegram.deleteMessage(ctx.chat.id, loadingMsg.message_id).catch(() => {});
      }
      const caption = ui.buildTaskCard({
        taskId: ready.taskId,
        orderRef: ready.orderRef,
        amount: ready.preorderRes.amount,
        bonus: ready.bonus,
        expiresAt: ready.expiresAt,
        upiIntentUrl: ready.preorderRes.upiIntentUrl,
        orderId: ready.preorderRes.orderNum
      });
      const inlineKeyboard = ui.makeTaskInlineKeyboard(ready.taskId, ready.preorderRes.upiIntentUrl);
      const sentFast = await ctx.replyWithPhoto(
        { source: ready.preorderRes.qrPngBuffer },
        { caption, parse_mode: 'HTML', reply_markup: inlineKeyboard }
      );
      if (sentFast && sentFast.message_id) {
        this.startTaskCountdown({
          taskId: ready.taskId, chatId: ctx.chat.id, messageId: sentFast.message_id,
          orderRef: ready.orderRef, amount: ready.preorderRes.amount, bonus: ready.bonus,
          upiIntentUrl: ready.preorderRes.upiIntentUrl, orderId: ready.preorderRes.orderNum,
          expiresAt: ready.expiresAt
        });
      }
      return sentFast;
    }
    if (ready && !ready.success && ready.isProxyError) {
      if (loadingMsg) {
        await ctx.telegram.deleteMessage(ctx.chat.id, loadingMsg.message_id).catch(() => {});
      }
      return ctx.reply('⚠️ Network/Proxy connection me temporary dikkat hai. Kripya kuch der baad dobara try karein.', {
        reply_markup: ui.makeSubPageKeyboard(false)
      });
    }

    // 5. FALLBACK PATH: Preorder on-demand if buffer was empty
    const claimRes = await this.db.claimTaskForUser(userId, username);
    if (!claimRes.success) {
      if (loadingMsg) await ctx.telegram.deleteMessage(ctx.chat.id, loadingMsg.message_id).catch(() => {});
      return ctx.reply(`⚠️ ${claimRes.message}`, {
        reply_markup: ui.makeSubPageKeyboard(false)
      });
    }

    const { task, account, campaign } = claimRes;

    // Resolve address if present in campaign
    let addressObj = null;
    if (campaign && campaign.address_json && campaign.address_json !== '{}') {
      try {
        addressObj = JSON.parse(campaign.address_json);
      } catch (e) {}
    }

    const maxCap = parseFloat(campaign.max_qr_amount || config.DEFAULTS.MAX_QR_AMOUNT);

    // Call Preorder (Live Meesho API + Residential Proxy by default, or simulated if SIMULATE_MODE=true)
    const preorderRes = await meeshoApi.createPreorder({
      session: account.session_json,
      campaign,
      address: addressObj,
      maxPriceCap: maxCap,
      simulate: config.SIMULATE_MODE
    });

    if (loadingMsg) {
      await ctx.telegram.deleteMessage(ctx.chat.id, loadingMsg.message_id).catch(() => {});
    }

    // Handle Max Price Cap Exceeded (Security Guard)
    if (!preorderRes.success && preorderRes.reason === 'MAX_PRICE_CAP_EXCEEDED') {
      await this.db.failOrCancelTask(task.task_id, 'PRICE_CAP_EXCEEDED');
      await this.channels.sendAdminAlert({
        eventType: 'PRICE_CAP_EXCEEDED',
        severity: 'WARNING',
        taskId: task.task_id,
        userId: userId,
        amount: preorderRes.amount,
        errorDetail: `Real cart rate ₹${preorderRes.amount} exceeded campaign cap ₹${maxCap}. Account #${account.id} quarantined for 45 mins.`,
        actionButtons: [
          [
            Markup.button.callback('🛡️ Quarantine Acc', `admin_quarantine_acc_${account.id}`),
            Markup.button.callback('♻️ Recycle Pool', 'admin_recycle_now')
          ]
        ]
      });
      return ctx.reply(
        '⚠️ Task cart pricing limit se upar chali gayi thi, isliye system ne budget protection ke liye skip kar diya. Kripya dobara "Get Task" dabayein!',
        { reply_markup: ui.makeSubPageKeyboard(false) }
      );
    }

    if (!preorderRes.success && preorderRes.reason === 'ADDRESS_MISSING') {
      // Campaign address missing/incomplete (fix 4): config fault, NOT the
      // account's fault — release the account, no quarantine, alert admin.
      await this.db.run('UPDATE tasks SET status = "failed", failure_reason = ? WHERE task_id = ?', ['ADDRESS_MISSING', task.task_id]);
      await this.db.run('UPDATE accounts SET status = "available", locked_at = 0 WHERE id = ?', [account.id]);
      await this.channels.sendAdminAlert({
        eventType: 'CAMPAIGN_ADDRESS_MISSING',
        severity: 'CRITICAL',
        taskId: task.task_id,
        userId,
        errorDetail: preorderRes.error || 'Campaign delivery address missing or incomplete. Task refused — no fake address will be sent to Meesho.',
        actionButtons: [
          [Markup.button.callback('⚙️ Open Admin Panel', 'admin_panel')]
        ]
      });
      return ctx.reply('⚠️ Campaign ka delivery address set nahi hai, isliye task generate nahi ho paya. Admin ko inform kar diya gaya hai — kripya kuch der baad try karein.', {
        reply_markup: ui.makeSubPageKeyboard(false)
      });
    }

    if (!preorderRes.success) {
      const isProxyErr = Boolean(
        preorderRes.isProxyError ||
        ['PROXY_UNREACHABLE', 'PROXY_UNCONFIGURED', 'PROXY_ERROR', 'NETWORK_ERROR'].includes(preorderRes.reason)
      );
      if (isProxyErr) {
        // Proxy/network failure: release account WITHOUT quarantining it!
        await this.db.run('UPDATE tasks SET status = "failed", failure_reason = ? WHERE task_id = ?', [preorderRes.reason || 'PROXY_UNREACHABLE', task.task_id]);
        await this.db.run('UPDATE accounts SET status = "available", locked_at = 0 WHERE id = ?', [account.id]);
        await this.channels.sendAdminAlert({
          eventType: 'PROXY_UNREACHABLE_TASK_ABORTED',
          severity: 'WARNING',
          taskId: task.task_id,
          userId: userId,
          errorDetail: `Proxy error prevented preorder (${preorderRes.error || preorderRes.reason}). Account #${account.id} released back to pool without quarantine.`
        });
        return ctx.reply('⚠️ Network/Proxy connection me temporary dikkat hai. Kripya kuch der baad dobara try karein.', {
          reply_markup: ui.makeSubPageKeyboard(false)
        });
      }

      await this.db.failOrCancelTask(task.task_id, 'PREORDER_FAILED');
      const isAkamai = preorderRes.reason === 'AKAMAI_BLOCKED_403';
      await this.channels.sendAdminAlert({
        eventType: isAkamai ? 'PROXY_AKAMAI_403_BLOCKED' : 'PREORDER_CREATION_FAILED',
        severity: isAkamai ? 'CRITICAL' : 'WARNING',
        taskId: task.task_id,
        userId: userId,
        amount: preorderRes.amount || 0,
        errorDetail: `Preorder failed: ${preorderRes.error || preorderRes.reason}. Account #${account.id} quarantined.`,
        actionButtons: [
          [
            Markup.button.callback('🛡️ Quarantine Acc', `admin_quarantine_acc_${account.id}`),
            Markup.button.callback('♻️ Recycle Pool', 'admin_recycle_now')
          ]
        ]
      });
      return ctx.reply('❌ Checkout session banane me samasya aayi. Kripya thodi der baad try karein.', {
        reply_markup: ui.makeSubPageKeyboard(false)
      });
    }

    const realAmount = preorderRes.amount;
    const orderRef = (config.ORDER_PREFIX || 'CB-ORD-') + Math.floor(10000 + Math.random() * 90000);

    // Save details to database with full forensic audit trail
    await this.db.updateTaskPreorder(task.task_id, {
      orderId: preorderRes.orderNum,
      juspayOrderId: preorderRes.juspayOrderId,
      clientAuthToken: preorderRes.clientAuthToken,
      upiIntentUrl: preorderRes.upiIntentUrl,
      qrAmount: realAmount,
      cartSession: preorderRes.cartSession,
      orderRef: orderRef,
      accountPhone: account.phone,
      cartPreparedAt: now,
      taskClaimedAt: now
    });

    const caption = ui.buildTaskCard({
      taskId: task.task_id,
      orderRef: orderRef,
      amount: realAmount,
      bonus: task.bonus,
      expiresAt: task.expires_at,
      upiIntentUrl: preorderRes.upiIntentUrl,
      orderId: preorderRes.orderNum
    });

    const inlineKeyboard = ui.makeTaskInlineKeyboard(task.task_id, preorderRes.upiIntentUrl);

    // Send QR PNG Buffer directly to user with Color Inline Buttons
    const sent = await ctx.replyWithPhoto(
      { source: preorderRes.qrPngBuffer },
      { caption, parse_mode: 'HTML', reply_markup: inlineKeyboard }
    );
    if (sent && sent.message_id) {
      this.startTaskCountdown({
        taskId: task.task_id, chatId: ctx.chat.id, messageId: sent.message_id,
        orderRef, amount: realAmount, bonus: task.bonus,
        upiIntentUrl: preorderRes.upiIntentUrl, orderId: preorderRes.orderNum,
        expiresAt: task.expires_at
      });
    }
    return sent;
  }

  // ═══════════════════════════════════════════════════════════════════════════
  // CALLBACK QUERY HANDLERS (Smooth In-Place Navigation)
  // ═══════════════════════════════════════════════════════════════════════════
  registerCallbackHandlers() {
    // 1. Navigation: Main Menu (Back to Menu)
    this.bot.action('nav_main', async (ctx) => {
      await ctx.answerCbQuery();
      const user = await this.db.getUser(ctx.from.id);
      const bonus = parseFloat(await this.db.getSetting('default_bonus', config.DEFAULTS.BONUS_PAYOUT));
      const referral = parseFloat(await this.db.getSetting('referral_reward', config.DEFAULTS.REFERRAL_REWARD));
      const accStats = await this.db.getAccountStats();

      const { richHtml, fallbackHtml } = ui.buildMainMenuRichCard({
        user,
        bonus,
        referralReward: referral,
        poolCount: accStats.available
      });

      return rich.sendOrReplaceRichMessage(
        ctx.chat.id,
        ctx.callbackQuery.message.message_id,
        richHtml,
        fallbackHtml,
        ui.makeMainMenuInlineKeyboard()
      );
    });

    // 2. Navigation: Get Task
    this.bot.action('nav_get_task', async (ctx) => {
      await ctx.answerCbQuery().catch(() => {});
      return this.handleGetTask(ctx);
    });

    // 3. Navigation: Wallet
    this.bot.action('nav_wallet', async (ctx) => {
      await ctx.answerCbQuery();
      const user = await this.db.getUser(ctx.from.id);
      const balance = parseFloat(user.wallet_balance || 0);
      const tasksDone = user.total_tasks_done || 0;
      const minWd = parseFloat(await this.db.getSetting('min_withdrawal', config.DEFAULTS.MIN_WITHDRAWAL));

      const { richHtml, fallbackHtml } = ui.buildWalletRichCard({ balance, tasksDone, minWd });
      return rich.sendOrReplaceRichMessage(
        ctx.chat.id,
        ctx.callbackQuery.message.message_id,
        richHtml,
        fallbackHtml,
        ui.makeSubPageKeyboard(true)
      );
    });

    // 4. Navigation: Withdraw
    this.bot.action('nav_withdraw', async (ctx) => {
      await ctx.answerCbQuery();
      const user = await this.db.getUser(ctx.from.id);
      const balance = parseFloat(user.wallet_balance || 0);
      const minWd = parseFloat(await this.db.getSetting('min_withdrawal', config.DEFAULTS.MIN_WITHDRAWAL));
      const upiOn = (await this.db.getSetting('upi_enabled', '1')) === '1';
      const bankOn = (await this.db.getSetting('bank_enabled', '1')) === '1';

      if (balance < minWd) {
        return ctx.reply(
          `❌ <b>${ui.toSmallCaps('minimum withdrawal')} ${ui.formatInr(minWd)} hai.</b>\n` +
          `Aapka current balance <b>${ui.formatInr(balance)}</b> hai. Aur task complete karke balance badhayein!`,
          {
            parse_mode: 'HTML',
            reply_markup: ui.makeSubPageKeyboard(false)
          }
        );
      }

      if (!upiOn && !bankOn) {
        return ctx.reply('⚠️ Filhal admin dwara withdrawal temporarily paused hai. Kripya baad me try karein!', {
          reply_markup: ui.makeSubPageKeyboard(false)
        });
      }

      const buttons = [];
      if (upiOn) buttons.push([ui.btn(`⚡ ${ui.toSmallCaps('upi transfer (instant)')}`, 'wd_method_upi', null, 'success')]);
      if (bankOn) buttons.push([ui.btn(`🏦 ${ui.toSmallCaps('bank account (48h)')}`, 'wd_method_bank', null, 'primary')]);
      buttons.push([ui.btn(`‹ ${ui.toSmallCaps('back to menu')}`, 'nav_main', null, 'primary')]);

      const text = 
`💸 <b>${ui.toSmallCaps('withdrawal request')}</b>
━━━━━━━━━━━━━━━━━━━━━━
<blockquote>
💵 <b>${ui.toSmallCaps('available balance')}:</b> <code>${ui.formatInr(balance)}</code>
📉 <b>${ui.toSmallCaps('min threshold')}:</b> <code>${ui.formatInr(minWd)}</code>
</blockquote>

<i>Apna withdrawal method select karein:</i>`;

      return rich.sendOrReplaceRichMessage(
        ctx.chat.id,
        ctx.callbackQuery.message.message_id,
        text,
        text,
        { inline_keyboard: buttons }
      );
    });

    // 5. Navigation: Refer & Earn
    this.bot.action('nav_refer', async (ctx) => {
      await ctx.answerCbQuery();
      const refReward = parseFloat(await this.db.getSetting('referral_reward', config.DEFAULTS.REFERRAL_REWARD));
      const refLink = `https://t.me/${config.BOT_USERNAME}?start=${ctx.from.id}`;
      
      const referredUsers = await this.db.all('SELECT * FROM users WHERE referred_by = ?', [ctx.from.id]);
      let totalRefEarnings = 0;
      const refLedger = await this.db.all('SELECT amount FROM ledger WHERE user_id = ? AND entry_type = "CREDIT_REFERRAL"', [ctx.from.id]);
      for (const r of refLedger) totalRefEarnings += parseFloat(r.amount);

      const { richHtml, fallbackHtml } = ui.buildReferralRichCard({
        refLink,
        totalFriends: referredUsers.length,
        totalEarnings: totalRefEarnings,
        refReward
      });

      return rich.sendOrReplaceRichMessage(
        ctx.chat.id,
        ctx.callbackQuery.message.message_id,
        richHtml,
        fallbackHtml,
        ui.makeSubPageKeyboard(false)
      );
    });

    // 6. Navigation: History (paginated, 10 per page)
    this.bot.action('nav_history', async (ctx) => {
      await ctx.answerCbQuery();
      return this.sendHistoryView(ctx, ctx.callbackQuery.message.message_id, 0);
    });

    this.bot.action(/^nav_history_page_(\d+)$/, async (ctx) => {
      await ctx.answerCbQuery();
      return this.sendHistoryView(ctx, ctx.callbackQuery.message.message_id, parseInt(ctx.match[1], 10));
    });

    // 7. Navigation: Support
    this.bot.action('nav_support', async (ctx) => {
      await ctx.answerCbQuery();
      const supportUsername = await this.db.getSetting('support_username', 'Earndaily_admin');
      const { richHtml, fallbackHtml } = ui.buildSupportRichCard(supportUsername);
      return rich.sendOrReplaceRichMessage(
        ctx.chat.id,
        ctx.callbackQuery.message.message_id,
        richHtml,
        fallbackHtml,
        ui.makeSubPageKeyboard(false)
      );
    });

    // User taps "I Paid"
    this.bot.action(/^task_paid_(.+)$/, async (ctx) => {
      const taskId = ctx.match[1];
      const task = await this.db.get('SELECT * FROM tasks WHERE task_id = ?', [taskId]);

      if (!task) {
        return ctx.answerCbQuery('❌ Task nahi mila ya session expire ho chuka hai.', { show_alert: true });
      }

      if (task.status === 'ordered') {
        // Send alert for duplicate / double-spend attempt
        await this.channels.sendAdminAlert({
          eventType: 'DOUBLE_SPEND_ATTEMPT',
          severity: 'WARNING',
          taskId: taskId,
          userId: task.user_id,
          orderId: task.order_id,
          amount: task.qr_amount,
          errorDetail: 'User clicked "I Paid" repeatedly on an already settled & credited task.',
          actionButtons: [
            [
              Markup.button.callback('🚫 Block User', `admin_block_user_${task.user_id}`),
              Markup.button.callback('ℹ️ View User Info', `admin_user_info_${task.user_id}`)
            ]
          ]
        });
        return ctx.answerCbQuery('✅ Yeh payment pehle hi credit ho chuki hai! Zero double-spend.', { show_alert: true });
      }

      // v3.2: pending_review — payment is held for MANUAL admin review; a
      // re-tap must NOT re-run the Juspay check or fire a duplicate alert.
      if (task.status === 'pending_review') {
        return ctx.answerCbQuery('\u23f3 Yeh payment manual review me hai \u2014 admin check kar raha hai, kripya intezar karein.', { show_alert: true });
      }

      // v3.2: terminal states — a closed task never re-verifies.
      if (task.status === 'failed' || task.status === 'cancelled' || task.status === 'refunded') {
        return ctx.answerCbQuery('\u274c Yeh task close ho chuka hai. Naya task lein.', { show_alert: true });
      }

      // v3.2: per-task lock. 'paid' means a previous tap already verified the
      // payment and is mid-flight (order/credit pending), OR order placement
      // failed and a retry is legitimate \u2014 either way only ONE I Paid run
      // may proceed per task at a time, so a double-tap can never double-place
      // or double-credit. Released in finally, so every exit path frees it.
      if (this.paidProcessing.has(taskId)) {
        return ctx.answerCbQuery('\u23f3 Payment verify ho rahi hai, kripya wait karein...', { show_alert: true });
      }
      this.paidProcessing.add(taskId);
      try {

      await ctx.answerCbQuery('🔍 Payment verify ho rahi hai, kripya wait karein...');

      // Real Juspay Verification (Queries api.juspay.in through proxy or uses simulation if SIMULATE_MODE=true)
      const statusRes = await meeshoApi.checkJuspayStatus({
        juspayOrderId: task.juspay_order_id || task.juspayOrderId,
        clientAuthToken: task.client_auth_token || task.clientAuthToken,
        simulateStatus: config.SIMULATE_MODE ? 'CHARGED' : null,
        simulateAmount: config.SIMULATE_MODE ? task.qr_amount : null
      });

      if (!statusRes.success && (statusRes.status === 'NETWORK_ERROR' || statusRes.status === 'PROXY_ERROR')) {
        return ctx.reply(
          '⚠️ <b>Juspay gateway se verify karne me thoda network delay ho raha hai.</b>\nKripya 10-15 second baad recheck karein:',
          {
            parse_mode: 'HTML',
            reply_markup: {
              inline_keyboard: [
                [ui.btn('🔄 Recheck Payment', `task_paid_${taskId}`, null, 'success')]
              ]
            }
          }
        );
      }

      if (statusRes.status === 'CHARGED') {
        const expectedAmount = parseFloat(task.qr_amount);
        const paidAmount = statusRes.paidAmount;

        // 1. Strict Amount Verification (Never accept partial / wrong amount payments)
        // Amount MISSING (not mismatched): do NOT block forever and do NOT
        // credit. Hold for manual admin review (fix 3) — Juspay field names
        // are still unconfirmed against a real response, so a missing amount
        // may just mean the amount lives under an unknown key.
        if (!statusRes.simulated && (paidAmount === null || Number.isNaN(paidAmount))) {
          await this.db.run(
            'UPDATE tasks SET status = "pending_review", failure_reason = ? WHERE task_id = ?',
            ['AMOUNT_MISSING_REVIEW', taskId]
          );
          const presentKeys = (statusRes.presentKeys || []).slice(0, 20).join(', ') || 'none';
          await this.channels.sendAdminAlert({
            eventType: 'PAYMENT_AMOUNT_MISSING',
            severity: 'CRITICAL',
            taskId,
            userId: task.user_id,
            orderId: task.order_id,
            amount: expectedAmount,
            errorDetail: `Juspay returned CHARGED without a recognizable paid amount (UTR source: ${statusRes.utrSource || 'unknown'}; Juspay txn: ${statusRes.juspayTxnId || 'n/a'}). Held for MANUAL admin review — no order placed, no credit given. Keys present in Juspay response: ${presentKeys}.`,
            actionButtons: [
              [
                Markup.button.callback('✅ Approve (Verified)', `admin_approve_review_${taskId}`),
                Markup.button.callback('❌ Reject Payment', `admin_reject_review_${taskId}`)
              ]
            ]
          });
          return ctx.reply('⏳ <b>Payment Received — Manual Review Me Hai</b>\n\nAapki payment Juspay par CHARGED dikh rahi hai, par amount verify nahi ho paya. Admin manually check karke approve karega — kripya thoda intezar karein, support se contact karein.', {
            parse_mode: 'HTML',
            reply_markup: ui.makeSubPageKeyboard(false)
          });
        }

        if (paidAmount !== null && !Number.isNaN(paidAmount) && Math.abs(paidAmount - expectedAmount) > 0.01) {
          await this.db.failOrCancelTask(taskId, 'AMOUNT_MISMATCH');
          await this.channels.sendAdminAlert({
            eventType: 'PAYMENT_AMOUNT_MISMATCH',
            severity: 'CRITICAL',
            taskId,
            userId: task.user_id,
            orderId: task.order_id,
            amount: paidAmount,
            errorDetail: `Juspay paid amount ₹${paidAmount} != expected QR amount ₹${expectedAmount}. Order & credit BLOCKED.`,
            actionButtons: [
              [
                Markup.button.callback('🚫 Block User', `admin_block_user_${task.user_id}`),
                Markup.button.callback('ℹ️ View User Info', `admin_user_info_${task.user_id}`)
              ]
            ]
          });
          return ctx.reply(
            `❌ <b>Payment Amount Mismatch!</b>\nExpected: <b>${ui.formatInr(expectedAmount)}</b> | Paid: <b>${ui.formatInr(paidAmount)}</b>\nOrder place nahi kiya gaya. Support se contact karein.`,
            { parse_mode: 'HTML', reply_markup: ui.makeSubPageKeyboard(false) }
          );
        }

        // 2. Duplicate UTR Guard before placing Meesho order
        if (statusRes.utr) {
          const dupUtr = await this.db.get(
            'SELECT task_id, user_id FROM tasks WHERE utr = ? AND task_id != ?',
            [statusRes.utr, taskId]
          );
          if (dupUtr) {
            await this.db.failOrCancelTask(taskId, 'DUPLICATE_UTR');
            await this.channels.sendAdminAlert({
              eventType: 'DUPLICATE_UTR_DETECTED',
              severity: 'CRITICAL',
              taskId,
              userId: task.user_id,
              orderId: task.order_id,
              amount: expectedAmount,
              errorDetail: `Duplicate UTR ${statusRes.utr} (source: ${statusRes.utrSource || 'unknown'}; Juspay txn: ${statusRes.juspayTxnId || 'n/a'}) already used on task ${dupUtr.task_id} (User #${dupUtr.user_id}). Blocked order & wallet credit.`,
              actionButtons: [
                [Markup.button.callback('🚫 Block User', `admin_block_user_${task.user_id}`)]
              ]
            });
            return ctx.reply('❌ Yeh payment UTR pehle hi kisi aur task me use ho chuka hai.', {
              reply_markup: ui.makeSubPageKeyboard(false)
            });
          }
        }

        // Persist verified Juspay payment & UTR before Meesho placement (prevents expiry & preserves UTR on retry)
        try {
          await this.db.run(
            'UPDATE tasks SET status = "paid", utr = COALESCE(?, utr), paid_amount = COALESCE(?, paid_amount), juspay_txn_id = COALESCE(?, juspay_txn_id), paid_at = COALESCE(paid_at, ?) WHERE task_id = ? AND status = "pending"',
            [statusRes.utr || null, paidAmount, statusRes.juspayTxnId || null, Math.floor(Date.now() / 1000), taskId]
          );
        } catch (updErr) {
          const msg = String(updErr.message || '');
          if (/UNIQUE constraint|SQLITE_CONSTRAINT/i.test(msg)) {
            await this.db.failOrCancelTask(taskId, 'DUPLICATE_UTR');
            await this.channels.sendAdminAlert({
              eventType: 'DUPLICATE_UTR_DETECTED',
              severity: 'CRITICAL',
              taskId,
              userId: task.user_id,
              orderId: task.order_id,
              amount: expectedAmount,
              errorDetail: `Pre-place UTR persist hit a UNIQUE constraint (UTR ${statusRes.utr}, source: ${statusRes.utrSource || 'unknown'}). Treated as duplicate — no order, no credit.`
            });
            return ctx.reply('❌ Yeh payment UTR pehle hi kisi aur task me use ho chuka hai.', {
              reply_markup: ui.makeSubPageKeyboard(false)
            });
          }
          throw updErr;
        }

        // Confirm payment + place order + credit wallet via the ONE shared
        // guarded path (fix 13) — same guards as the admin Retry flow.
        const orderRes = await this.placeOrderAndCredit({
          ...task,
          utr: statusRes.utr || task.utr || null,
          paid_amount: paidAmount,
          juspay_txn_id: statusRes.juspayTxnId || task.juspay_txn_id || null
        });

        if (!orderRes.success) {
          const creditRes = orderRes.creditRes;
          if (creditRes && (creditRes.reason === 'DUPLICATE_UTR' || creditRes.reason === 'AMOUNT_MISMATCH')) {
            await this.channels.sendAdminAlert({
              eventType: creditRes.reason,
              severity: 'CRITICAL',
              taskId,
              userId: task.user_id,
              orderId: task.order_id,
              amount: task.qr_amount,
              errorDetail: creditRes.message
            });
            return ctx.reply(`⚠️ ${creditRes.message}`);
          }
          // User paid (Juspay CHARGED) but Meesho order failed -> CRITICAL alert
          await this.channels.sendAdminAlert({
            eventType: 'PAYMENT_CHARGED_ORDER_FAILED',
            severity: 'CRITICAL',
            taskId: taskId,
            userId: task.user_id,
            orderId: task.order_id,
            amount: task.qr_amount,
            errorDetail: `User paid ₹${task.qr_amount} on Juspay (CHARGED), but Meesho order placement failed: ${orderRes.error || 'Order API rejected'}. Action required.`,
            actionButtons: [
              [
                Markup.button.callback('🔄 Retry Order Placement', `admin_retry_order_${taskId}`),
                Markup.button.callback('💰 Manual Refund User', `admin_manual_refund_${taskId}`)
              ],
              [
                Markup.button.callback('🛡️ Quarantine Account', `admin_quarantine_acc_${task.account_id}`),
                Markup.button.callback('🚫 Block User', `admin_block_user_${task.user_id}`)
              ]
            ]
          });

          return ctx.reply(
            `⏳ <b>Payment Received & Under Verification!</b>\n\n` +
            `Aapka ₹${task.qr_amount} payment Juspay par confirm ho gaya hai. System Meesho par order lock kar raha hai, kripya thoda intezar karein. Kisi dikkat par support se contact karein.`,
            { parse_mode: 'HTML', reply_markup: ui.makeSubPageKeyboard(false) }
          );
        }

        const creditRes = orderRes.creditRes;
        this.stopTaskCountdown(taskId); // task settled — countdown no longer needed

        // Post to Channel 2 (Live Orders Stream)
        await this.channels.postLiveOrderEvent({
          orderId: task.order_id,
          taskId: taskId,
          userId: task.user_id,
          amount: creditRes.principal,
          bonus: creditRes.bonus,
          referrerReward: creditRes.referralReward
        });

        const successMsg = ui.buildPaymentSuccessCard({
          orderId: task.order_id,
          principal: creditRes.principal,
          bonus: creditRes.bonus,
          newBalance: creditRes.newBalance
        });

        try {
          await ctx.deleteMessage();
        } catch (e) {}

        return ctx.reply(successMsg, {
          parse_mode: 'HTML',
          reply_markup: ui.makeSubPageKeyboard(true)
        });
      } else if (['PENDING', 'AUTHORIZING', 'PENDING_VBV', 'STARTED', 'NEW', 'PENDING_AUTHENTICATION'].includes(statusRes.status)) {
        return ctx.reply(
          `⏳ <b>Payment Abhi Confirm Nahi Hui</b>\n\nAbhi tak ₹${ui.formatInr(task.qr_amount)} ki payment receive nahi hui hai.\n\n• Upar diye gaye QR Code ko kisi bhi UPI app (PhonePe, GPay, Paytm) se scan karke pay karein.\n• Payment successful hone ke baad niche button dabayein:`,
          {
            parse_mode: 'HTML',
            reply_markup: {
              inline_keyboard: [
                [ui.btn(`🔄 ${ui.toSmallCaps('recheck payment')}`, `task_paid_${taskId}`, null, 'success')]
              ]
            }
          }
        );
      } else {
        await this.db.failOrCancelTask(taskId, 'FAILED_PAYMENT');
        await this.channels.sendAdminAlert({
          eventType: 'PAYMENT_FAILED',
          severity: 'WARNING',
          taskId: taskId,
          userId: task.user_id,
          orderId: task.order_id,
          amount: task.qr_amount,
          errorDetail: `Juspay payment status: ${statusRes.status}. Account quarantined for 45 mins.`,
          actionButtons: [
            [
              Markup.button.callback('⚠️ Reset User Limit', `admin_reset_user_${task.user_id}`),
              Markup.button.callback('🚫 Block User', `admin_block_user_${task.user_id}`)
            ]
          ]
        });
        return ctx.reply('❌ Payment confirm nahi ho saki. Account quarantine me bhej diya gaya hai.', {
          reply_markup: ui.makeSubPageKeyboard(false)
        });
      }
      } finally {
        this.paidProcessing.delete(taskId);
      }
    });

    // User taps "Cancel"
    this.bot.action(/^task_cancel_(.+)$/, async (ctx) => {
      const taskId = ctx.match[1];
      await this.db.failOrCancelTask(taskId, 'USER_CANCELLED');
      await ctx.answerCbQuery('Task cancel kar diya gaya hai.');
      try { await ctx.deleteMessage(); } catch (e) {}
      return ctx.reply('Task cancel ho gaya. Aap kabhi bhi naya task le sakte hain.', {
        reply_markup: ui.makeSubPageKeyboard(false)
      });
    });

    // Withdrawal method choices
    this.bot.action('wd_method_upi', async (ctx) => {
      await ctx.answerCbQuery();
      this.userStates.set(ctx.from.id, { action: 'AWAIT_WD_AMOUNT', method: 'upi' });
      return ctx.reply('💵 Aap kitna amount nikalna chahte hain? (Number enter karein, e.g. 50):');
    });

    this.bot.action('wd_method_bank', async (ctx) => {
      await ctx.answerCbQuery();
      this.userStates.set(ctx.from.id, { action: 'AWAIT_WD_AMOUNT', method: 'bank' });
      return ctx.reply('💵 Aap kitna amount nikalna chahte hain? (Number enter karein, e.g. 100):');
    });

    // Admin Payout Approvals (Channel 1 Buttons)
    this.bot.action(/^admin_wd_approve_(\d+)$/, async (ctx) => {
      if (ctx.from.id !== config.MASTER_ADMIN_ID) {
        return ctx.answerCbQuery('Unauthorized!', { show_alert: true });
      }
      const wdId = parseInt(ctx.match[1], 10);
      const res = await this.db.approveWithdrawal(wdId);
      if (!res.success) {
        return ctx.answerCbQuery(`Error: ${res.reason}`, { show_alert: true });
      }
      await ctx.answerCbQuery('✅ Marked as Paid!');
      await this.channels.updateWithdrawalCard(wdId, 'approved', ctx.from.username || 'Admin');
    });

    this.bot.action(/^admin_wd_reject_(\d+)$/, async (ctx) => {
      if (ctx.from.id !== config.MASTER_ADMIN_ID) {
        return ctx.answerCbQuery('Unauthorized!', { show_alert: true });
      }
      const wdId = parseInt(ctx.match[1], 10);
      const res = await this.db.rejectWithdrawal(wdId, 'Admin Rejected');
      if (!res.success) {
        return ctx.answerCbQuery(`Error: ${res.reason}`, { show_alert: true });
      }
      await ctx.answerCbQuery('❌ Rejected & Refunded!');
      await this.channels.updateWithdrawalCard(wdId, 'rejected', ctx.from.username || 'Admin');
    });

    // ═══════════════════════════════════════════════════════════════════════════
    // ADMIN REAL-TIME ALERT INTERACTIVE ACTION BUTTON HANDLERS
    // ═══════════════════════════════════════════════════════════════════════════
    // 1. Retry Meesho Order Placement
    this.bot.action(/^admin_retry_order_(.+)$/, async (ctx) => {
      if (ctx.from.id !== config.MASTER_ADMIN_ID) return ctx.answerCbQuery('Unauthorized', { show_alert: true });
      const taskId = ctx.match[1];
      const task = await this.db.get('SELECT * FROM tasks WHERE task_id = ?', [taskId]);
      if (!task) return ctx.answerCbQuery('Task not found!', { show_alert: true });
      if (task.status === 'ordered') return ctx.answerCbQuery('Already ordered and credited!', { show_alert: true });

      await ctx.answerCbQuery('🔄 Retrying Meesho order placement...');
      // Same shared guarded path as the I Paid flow (fix 13): confirm +
      // place + credit, with amount/UTR/double-place guards.
      const orderRes = await this.placeOrderAndCredit(task);
      if (orderRes.success) {
        const creditRes = orderRes.creditRes;
        await ctx.reply(`✅ <b>Retry Successful!</b> Meesho Order #${task.order_id} placed and ₹${creditRes.totalUserCredit} credited to User #${task.user_id}.`, { parse_mode: 'HTML' });
      } else {
        await ctx.reply(`❌ <b>Retry Failed:</b> ${orderRes.error || 'Meesho rejected order'}. Click 'Manual Refund User' to credit wallet.`, { parse_mode: 'HTML' });
      }
    });

    // 1b. Approve a payment held for manual review (amount missing in Juspay
    // response). Admin has verified the payment externally; the QR amount is
    // taken as the admin-confirmed paid amount, then the shared guarded
    // order path runs (confirm + place + credit).
    this.bot.action(/^admin_approve_review_(.+)$/, async (ctx) => {
      if (ctx.from.id !== config.MASTER_ADMIN_ID) return ctx.answerCbQuery('Unauthorized', { show_alert: true });
      const taskId = ctx.match[1];
      const task = await this.db.get('SELECT * FROM tasks WHERE task_id = ?', [taskId]);
      if (!task) return ctx.answerCbQuery('Task not found!', { show_alert: true });
      if (task.status !== 'pending_review') return ctx.answerCbQuery(`Task is ${task.status}, not pending review.`, { show_alert: true });
      await this.db.run(
        'UPDATE tasks SET status = "paid", paid_amount = ?, paid_at = ? WHERE task_id = ?',
        [parseFloat(task.qr_amount), Math.floor(Date.now() / 1000), taskId]
      );
      const fresh = await this.db.get('SELECT * FROM tasks WHERE task_id = ?', [taskId]);
      const orderRes = await this.placeOrderAndCredit(fresh);
      if (!orderRes.success) {
        await ctx.answerCbQuery(`Review approved, but order failed: ${orderRes.error}`, { show_alert: true });
        return ctx.reply(`⚠️ Review approve ho gaya, par order place nahi hua: ${orderRes.error}. Retry ya Manual Refund use karein.`, { parse_mode: 'HTML' });
      }
      await ctx.answerCbQuery('✅ Review approved & order placed!');
      return ctx.reply(`✅ <b>Manual Review Approved:</b> Task ${taskId} — Meesho order #${task.order_id} placed, ₹${orderRes.creditRes.totalUserCredit} credited to User #${task.user_id}.`, { parse_mode: 'HTML' });
    });

    // 1c. Reject a payment held for manual review — no order, no credit,
    // account released back to the pool (no quarantine: nothing is wrong
    // with the account).
    this.bot.action(/^admin_reject_review_(.+)$/, async (ctx) => {
      if (ctx.from.id !== config.MASTER_ADMIN_ID) return ctx.answerCbQuery('Unauthorized', { show_alert: true });
      const taskId = ctx.match[1];
      const task = await this.db.get('SELECT * FROM tasks WHERE task_id = ?', [taskId]);
      if (!task) return ctx.answerCbQuery('Task not found!', { show_alert: true });
      if (task.status !== 'pending_review') return ctx.answerCbQuery(`Task is ${task.status}, not pending review.`, { show_alert: true });
      await this.db.run('UPDATE tasks SET status = "failed", failure_reason = ? WHERE task_id = ?', ['AMOUNT_REVIEW_REJECTED', taskId]);
      await this.db.run('UPDATE accounts SET status = "available", locked_at = 0 WHERE id = ?', [task.account_id]);
      await ctx.answerCbQuery('❌ Payment review rejected.');
      return ctx.reply(`❌ <b>Manual Review Rejected:</b> Task ${taskId} failed. No order placed, no credit given; account released back to pool.`, { parse_mode: 'HTML' });
    });

    // 1d. Release infra-quarantined accounts (fix 6): only accounts quarantined
    // for infrastructure reasons (proxy/network/Akamai/address) — genuine
    // FOD/price-cap quarantines are never touched by this action.
    this.bot.action('admin_release_infra', async (ctx) => {
      if (ctx.from.id !== config.MASTER_ADMIN_ID) return ctx.answerCbQuery('Unauthorized', { show_alert: true });
      const res = await this.db.releaseInfraQuarantineAccounts();
      const detail = Object.entries(res.byReason).map(([r, n]) => `${r}: ${n}`).join(', ') || 'none';
      await ctx.answerCbQuery(`♻️ ${res.released} infra-quarantined accounts released!`, { show_alert: true });
      return ctx.reply(`♻️ <b>Infra Quarantine Released:</b> <b>${res.released}</b> accounts wapas available pool me.\n\nBreakdown: <code>${detail}</code>\n\n<i>Genuine (FOD/price-cap) quarantines ko ye action chhoota hi nahi hai.</i>`, { parse_mode: 'HTML' });
    });

    // 2. Manual Refund User (e.g. Paid on Juspay but Order Failed)
    this.bot.action(/^admin_manual_refund_(.+)$/, async (ctx) => {
      if (ctx.from.id !== config.MASTER_ADMIN_ID) return ctx.answerCbQuery('Unauthorized', { show_alert: true });
      const taskId = ctx.match[1];
      const res = await this.db.manualRefundTask(taskId, ctx.from.id);
      if (!res.success) return ctx.answerCbQuery(`Error: ${res.message}`, { show_alert: true });

      await ctx.answerCbQuery(`✅ ₹${res.refundAmount} refunded to User #${res.userId}!`);
      return ctx.reply(`💰 <b>Manual Refund Settled:</b> ₹${res.refundAmount} credited to User #${res.userId}'s wallet (New Balance: ₹${res.newBalance.toFixed(2)}).`, { parse_mode: 'HTML' });
    });

    // 3. Block User
    this.bot.action(/^admin_block_user_(\d+)$/, async (ctx) => {
      if (ctx.from.id !== config.MASTER_ADMIN_ID) return ctx.answerCbQuery('Unauthorized', { show_alert: true });
      const uId = parseInt(ctx.match[1], 10);
      await this.db.setUserBlockStatus(uId, true);
      await ctx.answerCbQuery(`User #${uId} BLOCKED!`);
      return ctx.reply(`🚫 <b>User #${uId} Blocked:</b> Is user ke task claiming privileges disable kar diye gaye hain.`, { parse_mode: 'HTML' });
    });

    // 4. Unblock User
    this.bot.action(/^admin_unblock_user_(\d+)$/, async (ctx) => {
      if (ctx.from.id !== config.MASTER_ADMIN_ID) return ctx.answerCbQuery('Unauthorized', { show_alert: true });
      const uId = parseInt(ctx.match[1], 10);
      await this.db.setUserBlockStatus(uId, false);
      await ctx.answerCbQuery(`User #${uId} UNBLOCKED!`);
      return ctx.reply(`✅ <b>User #${uId} Unblocked:</b> User ab tasks claim kar sakta hai.`, { parse_mode: 'HTML' });
    });

    // 5. Reset Failed Payment Limits
    this.bot.action(/^admin_reset_user_(\d+)$/, async (ctx) => {
      if (ctx.from.id !== config.MASTER_ADMIN_ID) return ctx.answerCbQuery('Unauthorized', { show_alert: true });
      const uId = parseInt(ctx.match[1], 10);
      await this.db.resetUserFailedLimit(uId);
      await ctx.answerCbQuery(`User #${uId} limits reset!`);
      return ctx.reply(`⚡ <b>User #${uId} Limit Reset:</b> Failed payment count reset to 0.`, { parse_mode: 'HTML' });
    });

    // 6. Force Quarantine Account for 45 mins
    this.bot.action(/^admin_quarantine_acc_(\d+)$/, async (ctx) => {
      if (ctx.from.id !== config.MASTER_ADMIN_ID) return ctx.answerCbQuery('Unauthorized', { show_alert: true });
      const accId = parseInt(ctx.match[1], 10);
      await this.db.quarantineAccount(accId, 45);
      await ctx.answerCbQuery(`Account #${accId} quarantined for 45 mins!`);
      return ctx.reply(`🛡️ <b>Account #${accId} Quarantined:</b> Account 45 minute ke cooldown pool me bhej diya gaya hai.`, { parse_mode: 'HTML' });
    });

    // 7. View User Info Dossier
    this.bot.action(/^admin_user_info_(\d+)$/, async (ctx) => {
      if (ctx.from.id !== config.MASTER_ADMIN_ID) return ctx.answerCbQuery('Unauthorized', { show_alert: true });
      const uId = parseInt(ctx.match[1], 10);
      const user = await this.db.getUser(uId);
      if (!user) return ctx.answerCbQuery('User not found!', { show_alert: true });

      const text =
`👤 <b>USER DOSSIER #${user.telegram_id}</b>
━━━━━━━━━━━━━━━━━━━━━━
• <b>Username:</b> @${user.username || 'None'}
• <b>Balance:</b> ₹${parseFloat(user.wallet_balance).toFixed(2)}
• <b>Total Tasks:</b> ${user.total_tasks_done}
• <b>Failed Count:</b> ${user.failed_payment_count}
• <b>Status:</b> ${user.is_blocked ? '🔴 BLOCKED' : '🟢 ACTIVE'}
• <b>Referred By:</b> ${user.referred_by || 'Direct'}`;

      const kb = {
        inline_keyboard: [
          [
            user.is_blocked 
              ? ui.btn('✅ Unblock User', `admin_unblock_user_${uId}`, null, 'success')
              : ui.btn('🚫 Block User', `admin_block_user_${uId}`, null, 'danger'),
            ui.btn('⚡ Reset Limits', `admin_reset_user_${uId}`, null, 'primary')
          ]
        ]
      };
      return ctx.reply(text, { parse_mode: 'HTML', reply_markup: kb });
    });
  }

  // ═══════════════════════════════════════════════════════════════════════════
  // ADMIN CONTROL PANEL (/admin)
  // ═══════════════════════════════════════════════════════════════════════════
  registerAdminHandlers() {
    // Admin Forensic Order Lookup Command: /order <OrderRef / MeeshoOrderNum / TaskId / Phone>
    this.bot.command(['order', 'trace', 'lookup'], async (ctx) => {
      if (ctx.from.id !== config.MASTER_ADMIN_ID) {
        return ctx.reply('⛔ Unauthorized. Only Master Admin can access forensic audit records.');
      }
      const parts = ctx.message.text.split(' ');
      if (parts.length < 2) {
        return ctx.reply(
          'ℹ️ <b>Forensic Order Lookup Usage:</b>\n<code>/order &lt;OrderRef / MeeshoOrderNum / TaskId / Phone&gt;</code>\n\n<i>Example:</i> <code>/order CB-ORD-84920</code>',
          { parse_mode: 'HTML' }
        );
      }
      const query = parts[1].trim();
      const audit = await this.db.getOrderAudit(query);
      if (!audit) {
        return ctx.reply(`❌ <b>Record Not Found:</b> Koi task ya order record nahi mila matching: <code>${query}</code>`, { parse_mode: 'HTML' });
      }

      const formatTime = (ts) => ts ? new Date(ts * 1000).toLocaleString('en-IN', { timeZone: 'Asia/Kolkata' }) : 'N/A';
      const totalPaid = parseFloat(audit.qr_amount || 0).toFixed(2);
      const bonus = parseFloat(audit.bonus || 0).toFixed(2);

      const report = 
`🔍 <b>CASHBACHAT FORENSIC ORDER AUDIT</b>
━━━━━━━━━━━━━━━━━━━━━━
🔖 <b>Order Ref:</b> <code>${audit.order_ref || 'N/A'}</code>
🏷️ <b>Internal Task ID:</b> <code>${audit.task_id}</code>
📦 <b>Meesho Order ID:</b> <code>#${audit.order_id || 'Not Placed Yet'}</code>
💳 <b>Juspay Order ID:</b> <code>${audit.juspay_order_id || 'N/A'}</code>
━━━━━━━━━━━━━━━━━━━━━━
👤 <b>User:</b> <code>${audit.user_id}</code> (@${audit.username || 'unknown'})
📱 <b>Meesho Account:</b> Acc #${audit.account_id} (Phone: <code>${audit.account_phone || audit.account_phone_current || 'N/A'}</code>)
📊 <b>Lifecycle Status:</b> <b>${audit.status?.toUpperCase()}</b>
💵 <b>Cart Amount:</b> ₹${totalPaid} | <b>Bonus:</b> +₹${bonus}
━━━━━━━━━━━━━━━━━━━━━━
⏱️ <b>IST Milestone Timestamps:</b>
• 🛒 Cart Prepared: <i>${formatTime(audit.cart_prepared_at || audit.created_at)}</i>
• 🎯 Task Claimed: <i>${formatTime(audit.task_claimed_at || audit.created_at)}</i>
• 💳 Paid (Juspay): <i>${formatTime(audit.paid_at)}</i>
• 📦 Placed (Meesho): <i>${formatTime(audit.placed_at)}</i>
• ⏰ Expiry: <i>${formatTime(audit.expires_at)}</i>
${audit.failure_reason ? `\n⚠️ <b>Failure Detail:</b> <code>${audit.failure_reason}</code>` : ''}`;

      return ctx.reply(report, {
        parse_mode: 'HTML',
        reply_markup: {
          inline_keyboard: [
            [
              Markup.button.callback('🛡️ Quarantine Account', `admin_quarantine_acc_${audit.account_id}`),
              Markup.button.callback('💰 Manual Refund User', `admin_manual_refund_${audit.task_id}`)
            ]
          ]
        }
      });
    });

    this.bot.command('admin', async (ctx) => {
      if (ctx.from.id !== config.MASTER_ADMIN_ID) {
        return ctx.reply('⛔ Unauthorized. Only Master Admin can access this panel.');
      }

      const accStats = await this.db.getAccountStats();
      const settings = await this.db.getAllSettings();
      const activeCamp = await this.db.getActiveCampaign();

      const adminMsg = ui.buildAdminDashboardCard({ activeCamp, accStats, settings });
      const kb = ui.makeAdminInlineKeyboard(activeCamp);

      return ctx.reply(adminMsg, { parse_mode: 'HTML', reply_markup: kb });
    });

    // Admin Master Dashboard Refresh
    this.bot.action('admin_panel', async (ctx) => {
      if (ctx.from.id !== config.MASTER_ADMIN_ID) return;
      await ctx.answerCbQuery();
      const accStats = await this.db.getAccountStats();
      const settings = await this.db.getAllSettings();
      const activeCamp = await this.db.getActiveCampaign();
      const adminMsg = ui.buildAdminDashboardCard({ activeCamp, accStats, settings });
      const kb = ui.makeAdminInlineKeyboard(activeCamp);
      return ctx.editMessageText(adminMsg, { parse_mode: 'HTML', reply_markup: kb });
    });

    // Admin New Campaign Selection
    this.bot.action('admin_new_campaign', async (ctx) => {
      if (ctx.from.id !== config.MASTER_ADMIN_ID) return;
      await ctx.answerCbQuery();
      const text =
`🚀 <b>${ui.toSmallCaps('campaign manager — create new')}</b>
━━━━━━━━━━━━━━━━━━━━━━━━━━━━
Aap kaise campaign start karna chahte hain?

1️⃣ <b>${ui.toSmallCaps('quick preset campaign')}:</b>
• Product: <code>8hnwo5</code> (Meesho Live)
• User Bonus: <b>₹5.00</b>
• Max QR Cap: <b>₹45.00</b>
• Target: <b>10,000 Orders</b>

2️⃣ <b>${ui.toSmallCaps('custom campaign')}:</b>
• Apna custom product link, bonus aur max price cap set karein.`;

      const kb = {
        inline_keyboard: [
          [
            ui.btn(`⚡ ${ui.toSmallCaps('launch quick preset')}`, 'admin_camp_quick', null, 'success'),
            ui.btn(`✏️ ${ui.toSmallCaps('custom campaign')}`, 'admin_camp_custom', null, 'primary')
          ],
          [ui.btn(`‹ ${ui.toSmallCaps('back to admin panel')}`, 'admin_panel', null, 'primary')]
        ]
      };
      return ctx.editMessageText(text, { parse_mode: 'HTML', reply_markup: kb });
    });

    // Quick Launch Preset
    this.bot.action('admin_camp_quick', async (ctx) => {
      if (ctx.from.id !== config.MASTER_ADMIN_ID) return;
      await ctx.answerCbQuery('🚀 Launching Quick Campaign...');
      await this.db.run('UPDATE campaigns SET status = "paused" WHERE status = "active"');

      const defAddr = await this.db.getDefaultAddress();
      // No fake address fallback (fix 4): without a REAL saved delivery
      // address, do not create a campaign that can never serve tasks.
      if (!defAddr) {
        return ctx.editMessageText(
          '❌ <b>Delivery Address Missing!</b>\n\nQuick Launch ke liye pehle ek <b>real delivery address</b> add karein (Admin Panel → Address Manager).\n\n<i>Bina address ke campaign create nahi hoga — fake address par 10,000 orders bhejna band kar diya gaya hai.</i>',
          { parse_mode: 'HTML', reply_markup: ui.makeSubPageKeyboard(true) }
        );
      }
      const addrJson = JSON.stringify(defAddr);

      const campId = await this.db.createCampaign({
        productUrl: 'https://meesho.com/s/p/8hnwo5',
        productId: '8hnwo5',
        bonusPayout: config.DEFAULTS.BONUS_PAYOUT,
        maxQrAmount: config.DEFAULTS.MAX_QR_AMOUNT,
        totalTarget: 10000,
        addressJson: addrJson
      });
      const accStats = await this.db.getAccountStats();
      const addrLabel = defAddr ? `${defAddr.name}, ${defAddr.city} (${defAddr.pincode})` : 'Default';
      const text =
`✅ <b>${ui.toSmallCaps('quick preset campaign #')}${campId} ${ui.toSmallCaps('is now active')}!</b>
━━━━━━━━━━━━━━━━━━━━━━━━━━━━
<blockquote>
📦 <b>${ui.toSmallCaps('product id')}:</b> <code>8hnwo5</code>
💵 <b>${ui.toSmallCaps('user bonus')}:</b> <b>₹5.00</b>
🛡️ <b>${ui.toSmallCaps('max qr cap')}:</b> <b>₹45.00</b>
🎯 <b>${ui.toSmallCaps('target orders')}:</b> <b>10,000</b>
📍 <b>${ui.toSmallCaps('delivery address')}:</b> <b>${addrLabel}</b>
📱 <b>${ui.toSmallCaps('account pool')}:</b> <b>${accStats.available} Available</b>
</blockquote>`;
      const kb = {
        inline_keyboard: [
          [ui.btn(`💼 ${ui.toSmallCaps('back to admin panel')}`, 'admin_panel', null, 'primary')]
        ]
      };
      return ctx.editMessageText(text, { parse_mode: 'HTML', reply_markup: kb });
    });

    // Pick saved address for custom campaign
    this.bot.action(/^admin_pick_addr_(\d+)$/, async (ctx) => {
      if (ctx.from.id !== config.MASTER_ADMIN_ID) return;
      const addrId = parseInt(ctx.match[1], 10);
      const addr = await this.db.getAddress(addrId);
      if (!addr) return ctx.answerCbQuery('Address not found!', { show_alert: true });

      const state = this.userStates.get(ctx.from.id) || {};
      this.userStates.delete(ctx.from.id);

      await this.db.run('UPDATE campaigns SET status = "paused" WHERE status = "active"');
      const campId = await this.db.createCampaign({
        productUrl: state.productUrl,
        productId: state.productId,
        bonusPayout: state.bonusPayout,
        maxQrAmount: state.maxQrAmount,
        totalTarget: state.totalTarget,
        addressJson: JSON.stringify(addr)
      });

      await ctx.answerCbQuery('🎉 Campaign Launched!');
      const accStats = await this.db.getAccountStats();

      const text =
`🎉 <b>${ui.toSmallCaps('campaign successfully launched')}!</b>
━━━━━━━━━━━━━━━━━━━━━━━━━━━━
<blockquote>
🆔 <b>${ui.toSmallCaps('campaign id')}:</b> <code>#${campId}</code>
📦 <b>${ui.toSmallCaps('product id')}:</b> <code>${state.productId}</code>
💵 <b>${ui.toSmallCaps('user bonus')}:</b> <b>${ui.formatInr(state.bonusPayout)}</b>
🛡️ <b>${ui.toSmallCaps('max qr cap')}:</b> <b>${ui.formatInr(state.maxQrAmount)}</b>
🎯 <b>${ui.toSmallCaps('target orders')}:</b> <b>${(state.totalTarget || 1000).toLocaleString('en-IN')}</b>
📍 <b>${ui.toSmallCaps('delivery address')}:</b> <b>${addr.name}, ${addr.city} (${addr.pincode})</b>
📱 <b>${ui.toSmallCaps('ready accounts')}:</b> <b>${accStats.available.toLocaleString('en-IN')} Available</b>
</blockquote>

<i>Users ab direct "Get Task" dabakar is product ke orders place kar sakte hain!</i>`;

      return ctx.editMessageText(text, {
        parse_mode: 'HTML',
        reply_markup: {
          inline_keyboard: [[ui.btn(`💼 ${ui.toSmallCaps('back to admin panel')}`, 'admin_panel', null, 'primary')]]
        }
      });
    });

    // Prompt new address typing
    this.bot.action('admin_new_addr_prompt', async (ctx) => {
      if (ctx.from.id !== config.MASTER_ADMIN_ID) return;
      await ctx.answerCbQuery();
      const state = this.userStates.get(ctx.from.id) || {};
      state.action = 'ADMIN_CAMP_NEW_ADDR';
      this.userStates.set(ctx.from.id, state);

      return ctx.reply(
        `📝 <b>Enter New Delivery Address:</b>\n\nFormat: <code>Name, Phone, Pincode, City, State, Line 1, Landmark</code>\n\nExample:\n<code>Pooja Verma, 9876543210, 110001, New Delhi, Delhi, Flat 102 Connaught Place, Metro Gate 2</code>`,
        { parse_mode: 'HTML' }
      );
    });

    // Alert Hub Menu
    this.bot.action('admin_alerts_menu', async (ctx) => {
      if (ctx.from.id !== config.MASTER_ADMIN_ID) return;
      await ctx.answerCbQuery();
      const counts = await this.db.getRecentAlertCounts(24);
      const openAlerts = await this.db.getOpenAlerts();
      const text = ui.buildAdminAlertsMenu(counts, openAlerts);
      const kb = {
        inline_keyboard: [
          [
            ui.btn('🚨 Critical Alerts', 'admin_alerts_filter_crit', null, 'danger'),
            ui.btn('⚠️ Warning Alerts', 'admin_alerts_filter_warn', null, 'primary')
          ],
          [
            ui.btn('🧪 Test Alert Engine', 'admin_test_alert', null, 'primary'),
            ui.btn('‹ Back to Admin Panel', 'admin_panel', null, 'primary')
          ]
        ]
      };
      return ctx.editMessageText(text, { parse_mode: 'HTML', reply_markup: kb });
    });

    // Filter Critical Alerts
    this.bot.action('admin_alerts_filter_crit', async (ctx) => {
      if (ctx.from.id !== config.MASTER_ADMIN_ID) return;
      await ctx.answerCbQuery();
      const alerts = await this.db.getOpenAlerts('CRITICAL');
      let text = `🚨 <b>OPEN CRITICAL ALERTS (${alerts.length})</b>\n━━━━━━━━━━━━━━━━━━━━━━\n`;
      if (alerts.length === 0) {
        text += '<i>🟢 Zero open critical alerts! All clear.</i>';
      } else {
        for (const a of alerts) {
          const t = new Date(a.created_at * 1000).toLocaleString('en-IN', { timeZone: 'Asia/Kolkata' });
          text += `• <b>#${a.id}</b> <code>${a.title}</code> (${t} IST)\n  Reason: ${a.error_detail.substring(0, 100)}\n\n`;
        }
      }
      return ctx.editMessageText(text, {
        parse_mode: 'HTML',
        reply_markup: {
          inline_keyboard: [
            [ui.btn('‹ Back to Alerts Hub', 'admin_alerts_menu', null, 'primary')]
          ]
        }
      });
    });

    // Filter Warning Alerts
    this.bot.action('admin_alerts_filter_warn', async (ctx) => {
      if (ctx.from.id !== config.MASTER_ADMIN_ID) return;
      await ctx.answerCbQuery();
      const alerts = await this.db.getOpenAlerts('WARNING');
      let text = `⚠️ <b>OPEN WARNING ALERTS (${alerts.length})</b>\n━━━━━━━━━━━━━━━━━━━━━━\n`;
      if (alerts.length === 0) {
        text += '<i>🟢 Zero open warning alerts!</i>';
      } else {
        for (const a of alerts.slice(0, 8)) {
          const t = new Date(a.created_at * 1000).toLocaleString('en-IN', { timeZone: 'Asia/Kolkata' });
          text += `• <b>#${a.id}</b> <code>${a.title}</code> (${t} IST)\n  Reason: ${a.error_detail.substring(0, 100)}\n\n`;
        }
      }
      return ctx.editMessageText(text, {
        parse_mode: 'HTML',
        reply_markup: {
          inline_keyboard: [
            [ui.btn('‹ Back to Alerts Hub', 'admin_alerts_menu', null, 'primary')]
          ]
        }
      });
    });

    // Acknowledge Alert Callback (Stops repeat reminders)
    this.bot.action(/^alert_ack_(\d+)$/, async (ctx) => {
      if (ctx.from.id !== config.MASTER_ADMIN_ID) return ctx.answerCbQuery('Unauthorized', { show_alert: true });
      const alertId = parseInt(ctx.match[1], 10);
      const res = await this.db.acknowledgeAlert(alertId, ctx.from.id);
      if (res) {
        await ctx.answerCbQuery(`✅ Alert #${alertId} Acknowledged! Repeat reminders stopped.`, { show_alert: true });
        try {
          const oldText = ctx.callbackQuery.message?.text || '';
          await ctx.editMessageText(
            `${oldText}\n\n👁️ <b>ACKNOWLEDGED by @${ctx.from.username || ctx.from.id}</b>`,
            { parse_mode: 'HTML' }
          );
        } catch (_) {}
      } else {
        await ctx.answerCbQuery(`Alert #${alertId} already acknowledged or settled.`);
      }
    });

    // System Settings Menu
    this.bot.action('admin_settings_menu', async (ctx) => {
      if (ctx.from.id !== config.MASTER_ADMIN_ID) return;
      await ctx.answerCbQuery();
      const settings = await this.db.getAllSettings();
      const card = ui.buildAdminSettingsCard(settings);
      const kb = ui.makeAdminSettingsKeyboard(settings);
      return ctx.editMessageText(card, { parse_mode: 'HTML', reply_markup: kb });
    });

    // Setting Edit Prompts
    this.bot.action('admin_edit_bonus', async (ctx) => {
      if (ctx.from.id !== config.MASTER_ADMIN_ID) return;
      await ctx.answerCbQuery();
      this.userStates.set(ctx.from.id, { action: 'AWAIT_SETTING_BONUS' });
      return ctx.reply('💵 Enter new <b>Task Bonus Payout (₹)</b> (e.g. <code>5</code> ya <code>7.5</code>):', { parse_mode: 'HTML' });
    });

    this.bot.action('admin_edit_referral', async (ctx) => {
      if (ctx.from.id !== config.MASTER_ADMIN_ID) return;
      await ctx.answerCbQuery();
      this.userStates.set(ctx.from.id, { action: 'AWAIT_SETTING_REFERRAL' });
      return ctx.reply('👥 Enter new <b>Referral Reward (₹) per task</b> (e.g. <code>2</code> ya <code>3</code>):', { parse_mode: 'HTML' });
    });

    this.bot.action('admin_edit_minwd', async (ctx) => {
      if (ctx.from.id !== config.MASTER_ADMIN_ID) return;
      await ctx.answerCbQuery();
      this.userStates.set(ctx.from.id, { action: 'AWAIT_SETTING_MINWD' });
      return ctx.reply('📉 Enter new <b>Minimum Withdrawal Amount (₹)</b> (e.g. <code>30</code> ya <code>50</code>):', { parse_mode: 'HTML' });
    });

    this.bot.action('admin_edit_maxcap', async (ctx) => {
      if (ctx.from.id !== config.MASTER_ADMIN_ID) return;
      await ctx.answerCbQuery();
      this.userStates.set(ctx.from.id, { action: 'AWAIT_SETTING_MAXCAP' });
      return ctx.reply('🛡️ Enter new <b>Maximum QR Price Cap (₹)</b> (e.g. <code>45</code>):', { parse_mode: 'HTML' });
    });

    this.bot.action('admin_edit_failed_limit', async (ctx) => {
      if (ctx.from.id !== config.MASTER_ADMIN_ID) return;
      await ctx.answerCbQuery();
      this.userStates.set(ctx.from.id, { action: 'AWAIT_SETTING_FAILED_LIMIT' });
      return ctx.reply('🚫 Enter new <b>Failed Payment Limit</b> (number of consecutive unpaid tasks, e.g. <code>3</code>):', { parse_mode: 'HTML' });
    });

    this.bot.action('admin_edit_support', async (ctx) => {
      if (ctx.from.id !== config.MASTER_ADMIN_ID) return;
      await ctx.answerCbQuery();
      this.userStates.set(ctx.from.id, { action: 'AWAIT_SETTING_SUPPORT' });
      return ctx.reply('🆘 Enter new <b>Support Username</b> (without @, e.g. <code>Earndaily_admin</code>):', { parse_mode: 'HTML' });
    });

    this.bot.action('admin_edit_alert_chat', async (ctx) => {
      if (ctx.from.id !== config.MASTER_ADMIN_ID) return;
      await ctx.answerCbQuery();
      this.userStates.set(ctx.from.id, { action: 'AWAIT_SETTING_ALERT_CHAT' });
      return ctx.reply('📢 Enter <b>Telegram Channel/Group ID</b> for System Logs (e.g. <code>-100xxxxxxxxxx</code>):', { parse_mode: 'HTML' });
    });

    // Toggle Proxy
    this.bot.action('admin_toggle_proxy', async (ctx) => {
      if (ctx.from.id !== config.MASTER_ADMIN_ID) return;
      const current = (await this.db.getSetting('proxy_enabled', '1')) === '1';
      const nextState = !current;
      await this.db.setSetting('proxy_enabled', nextState ? '1' : '0');
      meeshoApi.setProxyEnabled(nextState);
      await ctx.answerCbQuery(`Residential Proxy ${nextState ? 'ACTIVATED' : 'DISABLED'}!`);
      const settings = await this.db.getAllSettings();
      const card = ui.buildAdminSettingsCard(settings);
      const kb = ui.makeAdminSettingsKeyboard(settings);
      return ctx.editMessageText(card, { parse_mode: 'HTML', reply_markup: kb });
    });

    // Test Proxy Live Connection
    this.bot.action('admin_test_proxy', async (ctx) => {
      if (ctx.from.id !== config.MASTER_ADMIN_ID) return;
      await ctx.answerCbQuery('🌐 Pinging residential proxy...');
      const res = await meeshoApi.testProxy();
      if (res.success) {
        return ctx.reply(`✅ <b>Proxy Status: ONLINE</b>\n━━━━━━━━━━━━━━━━━━━━━━\n• Status: <code>${res.status}</code>\n• Public IP: <code>${res.ip}</code>\n• Provider: Residential Proxy Pool`, { parse_mode: 'HTML' });
      } else {
        await this.channels.sendAdminAlert({
          eventType: 'PROXY_TEST_FAILED',
          severity: 'WARNING',
          errorDetail: `Proxy ping test failed: ${res.error || 'Connection timed out'}. Check .env PROXY_URL.`,
          autoAction: 'Reported to admin panel'
        });
        return ctx.reply(`❌ <b>Proxy Status: OFFLINE / FAILED</b>\n━━━━━━━━━━━━━━━━━━━━━━\n• Error: <code>${res.error}</code>\n• Action: Verify proxy credentials in .env`, { parse_mode: 'HTML' });
      }
    });

    // Test Alert Command & Button
    this.bot.command('alert_test', async (ctx) => {
      if (ctx.from.id !== config.MASTER_ADMIN_ID) return;
      return this.handleTestAlert(ctx);
    });

    this.bot.action('admin_test_alert', async (ctx) => {
      if (ctx.from.id !== config.MASTER_ADMIN_ID) return;
      await ctx.answerCbQuery('🧪 Triggering test alerts...');
      return this.handleTestAlert(ctx);
    });

    // Custom Campaign Starter
    this.bot.action('admin_camp_custom', async (ctx) => {
      if (ctx.from.id !== config.MASTER_ADMIN_ID) return;
      await ctx.answerCbQuery();
      this.userStates.set(ctx.from.id, { action: 'ADMIN_CAMP_URL', payload: {} });
      const text =
`✏️ <b>${ui.toSmallCaps('step 1: enter product details')}</b>
━━━━━━━━━━━━━━━━━━━━━━━━━━━━
Meesho Product Link ya Product ID send karein:
Format: <code>https://meesho.com/s/p/8hnwo5</code> ya direct <code>8hnwo5</code>`;
      const kb = {
        inline_keyboard: [
          [ui.btn(`❌ ${ui.toSmallCaps('cancel')}`, 'admin_cancel_flow', null, 'danger')]
        ]
      };
      return ctx.editMessageText(text, { parse_mode: 'HTML', reply_markup: kb });
    });

    // Cancel Flow
    this.bot.action('admin_cancel_flow', async (ctx) => {
      if (ctx.from.id !== config.MASTER_ADMIN_ID) return;
      this.userStates.delete(ctx.from.id);
      await ctx.answerCbQuery('Cancelled.');
      const accStats = await this.db.getAccountStats();
      const settings = await this.db.getAllSettings();
      const activeCamp = await this.db.getActiveCampaign();
      const adminMsg = ui.buildAdminDashboardCard({ activeCamp, accStats, settings });
      const kb = ui.makeAdminInlineKeyboard(activeCamp);
      return ctx.editMessageText(adminMsg, { parse_mode: 'HTML', reply_markup: kb });
    });

    // Toggle Pause/Resume Active Campaign
    this.bot.action('admin_toggle_camp', async (ctx) => {
      if (ctx.from.id !== config.MASTER_ADMIN_ID) return;
      const activeCamp = await this.db.getActiveCampaign();
      if (activeCamp) {
        await this.db.setCampaignStatus(activeCamp.id, 'paused');
        await ctx.answerCbQuery(`Campaign #${activeCamp.id} paused!`);
      } else {
        const lastCamp = await this.db.get('SELECT * FROM campaigns ORDER BY id DESC LIMIT 1');
        if (lastCamp) {
          await this.db.setCampaignStatus(lastCamp.id, 'active');
          await ctx.answerCbQuery(`Campaign #${lastCamp.id} resumed!`);
        } else {
          await ctx.answerCbQuery('No campaign found! Click New Campaign to create.', { show_alert: true });
        }
      }
      const accStats = await this.db.getAccountStats();
      const settings = await this.db.getAllSettings();
      const currentCamp = await this.db.getActiveCampaign();
      const adminMsg = ui.buildAdminDashboardCard({ activeCamp: currentCamp, accStats, settings });
      const kb = ui.makeAdminInlineKeyboard(currentCamp);
      return ctx.editMessageText(adminMsg, { parse_mode: 'HTML', reply_markup: kb });
    });

    // Admin inline actions
    this.bot.action('admin_recycle_now', async (ctx) => {
      if (ctx.from.id !== config.MASTER_ADMIN_ID) return;
      const recycled = await this.db.recycleQuarantineAccounts();
      await ctx.answerCbQuery(`Recycled ${recycled} accounts back to pool!`, { show_alert: true });
    });

    this.bot.action('admin_audit_ledger', async (ctx) => {
      if (ctx.from.id !== config.MASTER_ADMIN_ID) return;
      const audit = await this.db.auditLedgerIntegrity();
      const alertMsg = audit.clean
        ? `✅ 100% PERFECT INTEGRITY!\nAudited Users: ${audit.auditedUsers}\nDiscrepancies: 0 (0% Error Rate)`
        : `⚠️ DISCREPANCY DETECTED: ${audit.discrepancyCount} users out of balance!`;
      await ctx.answerCbQuery(alertMsg, { show_alert: true });
    });

    this.bot.action('admin_toggle_upi', async (ctx) => {
      if (ctx.from.id !== config.MASTER_ADMIN_ID) return;
      const current = (await this.db.getSetting('upi_enabled', '1')) === '1';
      await this.db.setSetting('upi_enabled', current ? '0' : '1');
      await ctx.answerCbQuery(`UPI method set to: ${!current ? 'ON' : 'OFF'}`);
    });

    this.bot.action('admin_toggle_bank', async (ctx) => {
      if (ctx.from.id !== config.MASTER_ADMIN_ID) return;
      const current = (await this.db.getSetting('bank_enabled', '1')) === '1';
      await this.db.setSetting('bank_enabled', current ? '0' : '1');
      await ctx.answerCbQuery(`Bank method set to: ${!current ? 'ON' : 'OFF'}`);
    });

    // Admin: Order Forensic Lookup Prompt
    this.bot.action('admin_lookup_order', async (ctx) => {
      if (ctx.from.id !== config.MASTER_ADMIN_ID) return;
      await ctx.answerCbQuery();
      const state = this.userStates.get(ctx.from.id) || {};
      state.action = 'ADMIN_LOOKUP_ORDER';
      this.userStates.set(ctx.from.id, state);
      return ctx.reply(
        `🔍 <b>Order Forensic Audit Lookup</b>\n━━━━━━━━━━━━━━━━━━━━━━\nOrder Ref (e.g. <code>CB-ORD-12345</code>), Task ID (<code>TASK_...</code>), ya Meesho Order ID bhejein:`,
        { parse_mode: 'HTML', reply_markup: { inline_keyboard: [[ui.btn('‹ Back to Admin Panel', 'admin_panel', null, 'primary')]] } }
      );
    });

    // Admin: User Manager Prompt
    this.bot.action('admin_manage_user', async (ctx) => {
      if (ctx.from.id !== config.MASTER_ADMIN_ID) return;
      await ctx.answerCbQuery();
      const state = this.userStates.get(ctx.from.id) || {};
      state.action = 'ADMIN_MANAGE_USER';
      this.userStates.set(ctx.from.id, state);
      return ctx.reply(
        `👤 <b>User Management</b>\n━━━━━━━━━━━━━━━━━━━━━━\nUser ka Telegram ID (e.g. <code>5720673756</code>) ya @username bhejein:`,
        { parse_mode: 'HTML', reply_markup: { inline_keyboard: [[ui.btn('‹ Back to Admin Panel', 'admin_panel', null, 'primary')]] } }
      );
    });

    // Admin: Pool Manager Menu
    this.bot.action('admin_pool_menu', async (ctx) => {
      if (ctx.from.id !== config.MASTER_ADMIN_ID) return;
      await ctx.answerCbQuery();
      const stats = await this.db.getAccountStats();
      const text =
`📱 <b>LIVE ACCOUNT POOL TELEMETRY</b>
━━━━━━━━━━━━━━━━━━━━━━━━━━━━
<blockquote>
• Total Pool Accounts: <b>${stats.total.toLocaleString('en-IN')}</b>
• 🟢 Available (Ready for Cart): <b>${stats.available.toLocaleString('en-IN')}</b>
• 🟡 In Progress / Locked: <b>${stats.locked}</b>
• 🛡️ 45-Min Quarantine: <b>${stats.quarantine}</b>
• 📦 Successfully Used: <b>${stats.used}</b>
</blockquote>

<i>Quarantine waale accounts 45 minute baad auto-recover hote hain. Agar turant recover karna ho toh niche button dabayein:</i>`;

      const buttons = [
        [ui.btn(`♻️ Force Recover Quarantine (${stats.quarantine})`, 'admin_force_recover_quarantine', null, 'success')],
        [ui.btn('♻️ Release Infra Quarantine Only', 'admin_release_infra', null, 'success')],
        [ui.btn('‹ Back to Admin Panel', 'admin_panel', null, 'primary')]
      ];
      return ctx.editMessageText(text, { parse_mode: 'HTML', reply_markup: { inline_keyboard: buttons } });
    });

    // Admin: Force Recover Quarantine Accounts
    this.bot.action('admin_force_recover_quarantine', async (ctx) => {
      if (ctx.from.id !== config.MASTER_ADMIN_ID) return;
      const res = await this.db.run(
        'UPDATE accounts SET status = "available", cooldown_until = 0 WHERE status = "quarantine"'
      );
      const changes = res?.changes || 0;
      await ctx.answerCbQuery(`♻️ ${changes} accounts successfully recovered to pool!`, { show_alert: true });
      const stats = await this.db.getAccountStats();
      const text =
`📱 <b>LIVE ACCOUNT POOL TELEMETRY</b>
━━━━━━━━━━━━━━━━━━━━━━━━━━━━
<blockquote>
• Total Pool Accounts: <b>${stats.total.toLocaleString('en-IN')}</b>
• 🟢 Available (Ready for Cart): <b>${stats.available.toLocaleString('en-IN')}</b>
• 🟡 In Progress / Locked: <b>${stats.locked}</b>
• 🛡️ 45-Min Quarantine: <b>${stats.quarantine}</b>
• 📦 Successfully Used: <b>${stats.used}</b>
</blockquote>

✅ <b>${changes} Quarantined accounts recovered instantly to Available Pool!</b>`;
      const buttons = [
        [ui.btn(`♻️ Force Recover Quarantine (${stats.quarantine})`, 'admin_force_recover_quarantine', null, 'success')],
        [ui.btn('‹ Back to Admin Panel', 'admin_panel', null, 'primary')]
      ];
      return ctx.editMessageText(text, { parse_mode: 'HTML', reply_markup: { inline_keyboard: buttons } });
    });

    // Admin: View Withdrawals
    this.bot.action('admin_view_withdrawals', async (ctx) => {
      if (ctx.from.id !== config.MASTER_ADMIN_ID) return;
      await ctx.answerCbQuery();
      const pendingWds = await this.db.all('SELECT * FROM withdrawals WHERE status = "pending" ORDER BY created_at ASC LIMIT 5');
      if (pendingWds.length === 0) {
        return ctx.editMessageText(
          '💸 <b>PENDING WITHDRAWALS</b>\n━━━━━━━━━━━━━━━━━━━━━━\n<i>🟢 Zero pending withdrawals! Saare payouts settled hain.</i>',
          { parse_mode: 'HTML', reply_markup: { inline_keyboard: [[ui.btn('‹ Back to Admin Panel', 'admin_panel', null, 'primary')]] } }
        );
      }

      let text = `💸 <b>PENDING WITHDRAWALS (${pendingWds.length})</b>\n━━━━━━━━━━━━━━━━━━━━━━\n`;
      const kb = [];
      for (const w of pendingWds) {
        text += `• <b>#${w.id}</b> | User <code>${w.user_id}</code> | <b>₹${w.amount}</b> (${w.method.toUpperCase()})\n  Details: <code>${w.payout_details}</code>\n\n`;
        kb.push([
          ui.btn(`✅ Mark Paid #${w.id}`, `admin_wd_approve_${w.id}`, null, 'success'),
          ui.btn(`❌ Reject #${w.id}`, `admin_wd_reject_${w.id}`, null, 'danger')
        ]);
      }
      kb.push([ui.btn('‹ Back to Admin Panel', 'admin_panel', null, 'primary')]);
      return ctx.editMessageText(text, { parse_mode: 'HTML', reply_markup: { inline_keyboard: kb } });
    });

    // Admin: Broadcast Prompt
    this.bot.action('admin_broadcast_prompt', async (ctx) => {
      if (ctx.from.id !== config.MASTER_ADMIN_ID) return;
      await ctx.answerCbQuery();
      const state = this.userStates.get(ctx.from.id) || {};
      state.action = 'ADMIN_BROADCAST';
      this.userStates.set(ctx.from.id, state);
      return ctx.reply(
        `📢 <b>Broadcast Announcement</b>\n━━━━━━━━━━━━━━━━━━━━━━\nJo message sabhi registered bot users ko bhejna hai, yahan type karein:\n\n<i>(Supports HTML formatting)</i>`,
        { parse_mode: 'HTML', reply_markup: { inline_keyboard: [[ui.btn('❌ Cancel', 'admin_cancel_flow', null, 'danger')]] } }
      );
    });
  }

  // ═══════════════════════════════════════════════════════════════════════════
  // TEST ALERT ENGINE HANDLER
  // ═══════════════════════════════════════════════════════════════════════════
  async handleTestAlert(ctx) {
    if (ctx.from.id !== config.MASTER_ADMIN_ID) return;
    await ctx.reply('🧪 <b>Dispatched End-to-End Test Alerts...</b>\nChecking dual delivery to Admin DM & System Logs Channel.', { parse_mode: 'HTML' });

    // 1. Dispatch Test CRITICAL Alert
    await this.channels.sendAdminAlert({
      eventType: 'TEST_CRITICAL_ALERT',
      severity: 'CRITICAL',
      title: 'Test Critical Alert (Self-Check)',
      taskId: 'TASK_TEST_' + Math.floor(1000 + Math.random() * 9000),
      userId: ctx.from.id,
      username: ctx.from.username || ctx.from.first_name,
      amount: 39.00,
      errorDetail: 'This is a simulated CRITICAL test alert verifying database persistence, IST timestamp, dual delivery (DM + Channel), and inline action buttons.',
      autoAction: 'Telemetry verification in progress',
      adminDecision: 'Click [ 👁️ Acknowledge Alert ] button to confirm delivery',
      actionButtons: [
        [
          Markup.button.callback('🔄 Test Retry Order', `admin_retry_order_TEST`),
          Markup.button.callback('💰 Test Manual Refund', `admin_manual_refund_TEST`)
        ]
      ]
    });

    // 2. Dispatch Test WARNING Alert
    await this.channels.sendAdminAlert({
      eventType: 'TEST_WARNING_ALERT',
      severity: 'WARNING',
      title: 'Test Warning Alert (Self-Check)',
      userId: ctx.from.id,
      username: ctx.from.username || ctx.from.first_name,
      errorDetail: 'This is a simulated WARNING test alert verifying rate-limit safety buffer and quick resolution telemetry.',
      autoAction: 'Alert logged to DB alerts table'
    });

    return ctx.reply('✅ <b>Test Completed!</b> Both CRITICAL and WARNING alerts have been logged and queued for dual delivery.', {
      parse_mode: 'HTML',
      reply_markup: {
        inline_keyboard: [[ui.btn('📊 View Alert Hub', 'admin_alerts_menu', null, 'primary')]]
      }
    });
  }
}

module.exports = KgfPrepaidBot;

if (require.main === module) {
  const bot = new KgfPrepaidBot();
  bot.start().catch(console.error);
}
