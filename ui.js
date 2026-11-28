// 16_kgf_prepaid_automation/ui.js
const rich = require('./rich');

// ─── Clean Readable Typography Helper (No fragile Unicode small-caps) ─────────
function toSmallCaps(text) {
  return String(text || '')
    .split(' ')
    .map(w => (w ? w[0].toUpperCase() + w.slice(1) : ''))
    .join(' ');
}

function escapeHtml(str) {
  return String(str || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

// Monospace ASCII table renderer for Telegram <pre> blocks
function formatPreTable(headers, rows) {
  const allRows = headers ? [headers, ...rows] : rows;
  if (!allRows || allRows.length === 0) return '';
  const colCount = Math.max(...allRows.map(r => r.length));
  const widths = Array(colCount).fill(0);
  for (const r of allRows) {
    for (let i = 0; i < colCount; i++) {
      widths[i] = Math.max(widths[i], String(r[i] ?? '').length);
    }
  }
  const formatRow = (r) =>
    r.map((cell, i) => String(cell ?? '').padEnd(widths[i])).join(' | ');
  const lines = [];
  if (headers) {
    lines.push(formatRow(headers));
    lines.push(widths.map(w => '-'.repeat(w)).join('-+-'));
  }
  for (const r of rows) {
    lines.push(formatRow(r));
  }
  return `<pre>${escapeHtml(lines.join('\n'))}</pre>`;
}

// ─── INR Currency Formatter ──────────────────────────────────────────────────
function formatInr(amount) {
  const amt = parseFloat(amount || 0);
  const sign = amt < 0 ? '-' : '';
  const absAmt = Math.abs(amt);
  return `${sign}₹${absAmt.toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

// ─── Telegram Bot API Native Button Builder (Zero custom blank emojis, supports copy_text) ──
function btn(text, callback_data = null, url = null, _style = null, _emojiId = null, copyText = null) {
  // NOTE: Telegram inline buttons have no `style` field — it was silently
  // ignored. The param is kept only so existing call sites don't break.
  const b = { text };
  if (callback_data) b.callback_data = callback_data;
  // Never pass upi:// in Telegram inline URL button (Telegram rejects it with BUTTON_URL_INVALID)
  if (url && /^https?:\/\/|^tg:\/\//i.test(String(url))) {
    b.url = url;
  }
  if (copyText) {
    b.copy_text = { text: String(copyText).slice(0, 256) };
  }
  return b;
}

// ─── Telegram Blockquote Helper ──────────────────────────────────────────────
function quote(lines, expandable = false) {
  const tag = expandable ? 'blockquote expandable' : 'blockquote';
  const body = Array.isArray(lines) ? lines.join('\n') : String(lines);
  return `<${tag}>${body}</${tag}>`;
}

// ─── Keyboards (Clean Standard Emojis & Color Styles) ────────────────────────

function makeMainMenuInlineKeyboard() {
  return {
    inline_keyboard: [
      [
        btn('🎯 Get Task', 'nav_get_task', null, 'success'),
        btn('💼 Wallet', 'nav_wallet', null, 'primary')
      ],
      [
        btn('💸 Withdraw', 'nav_withdraw', null, 'danger'),
        btn('👥 Refer & Earn', 'nav_refer', null, 'primary')
      ],
      [
        btn('📜 History', 'nav_history', null, 'primary'),
        btn('🆘 Support', 'nav_support', null, 'primary')
      ]
    ]
  };
}

function makeTaskInlineKeyboard(taskId, upiIntentUrl = null) {
  const rows = [];
  if (upiIntentUrl && String(upiIntentUrl).length <= 256) {
    rows.push([
      btn('📋 Copy UPI Link', null, null, 'primary', null, upiIntentUrl)
    ]);
  }
  rows.push([
    btn('✅ I Paid', `task_paid_${taskId}`, null, 'success'),
    btn('❌ Cancel', `task_cancel_${taskId}`, null, 'danger')
  ]);
  return { inline_keyboard: rows };
}

function makeSubPageKeyboard(showWithdrawBtn = false) {
  const rows = [];
  if (showWithdrawBtn) {
    rows.push([btn('💸 Withdraw Money', 'nav_withdraw', null, 'danger')]);
  }
  rows.push([btn('‹ Back to Menu', 'nav_main', null, 'primary')]);
  return { inline_keyboard: rows };
}

function makeAdminInlineKeyboard(activeCamp = null) {
  const isPaused = !activeCamp || activeCamp.status === 'paused';
  const pauseBtn = isPaused
    ? btn('▶️ Resume Campaign', 'admin_toggle_camp', null, 'success')
    : btn('⏸️ Pause Campaign', 'admin_toggle_camp', null, 'danger');

  return {
    inline_keyboard: [
      [
        btn('🚀 New Campaign', 'admin_new_campaign', null, 'success'),
        pauseBtn
      ],
      [
        btn('🔍 Order Lookup', 'admin_lookup_order', null, 'primary'),
        btn('👤 User Manager', 'admin_manage_user', null, 'primary')
      ],
      [
        btn('📱 Pool Manager', 'admin_pool_menu', null, 'primary'),
        btn('💸 Withdrawals', 'admin_view_withdrawals', null, 'primary')
      ],
      [
        btn('📊 Alert Hub', 'admin_alerts_menu', null, 'danger'),
        btn('⚙️ Settings', 'admin_settings_menu', null, 'primary')
      ],
      [
        btn('📢 Broadcast', 'admin_broadcast_prompt', null, 'primary'),
        btn('📑 Audit Ledger', 'admin_audit_ledger', null, 'success')
      ],
      [
        btn('♻️ Release Infra Quarantine', 'admin_release_infra', null, 'success')
      ],
      [
        btn('‹ Back to Bot', 'nav_main', null, 'primary')
      ]
    ]
  };
}

// ─── Rich Card Builders (Telegram Bot API 9.4+ Dialect) ──────────────────────

function buildMainMenuRichCard({ user, bonus, referralReward, poolCount }) {
  const balance = parseFloat(user.wallet_balance || 0);
  const tasksDone = user.total_tasks_done || 0;

  // Real Bordered Table
  const summaryTable = rich.rtable([
    ['💰 Available Balance', formatInr(balance)],
    ['🎯 Completed Tasks', `${tasksDone} Tasks`],
    ['🎁 Payout Per Task', `+${formatInr(bonus)} Bonus`]
  ], ['Command Summary', 'Details'], '', true, true, true, ['left', 'right']);

  const details = rich.rdetails('💡 How CashBachat Works', rich.rtable([
    ['1. Get Task', 'Instant account assigned from pool'],
    ['2. Pay QR', 'Pay micro amount via PhonePe/GPay'],
    ['3. Auto-Verify', 'Juspay CHARGED ➔ Order Confirmed'],
    ['4. Wallet Credit', 'Principal + Bonus instantly credited!']
  ], ['Step', 'Action'], '', true, true, true, ['left', 'right']), false);

  const ruleAlert = rich.rp('⚠️ **Rule:** Agar continuous 3 payments cancel ya fail hoti hain, toh aapka account block ho jayega aur unblock hone ke liye admin se contact karna padega.');

  const richHtml = rich.rdoc(
    rich.rh(1, '🚀 CASHBACHAT REWARDS AUTOMATION 🚀'),
    rich.rp('Instant prepaid shopping cashback & guaranteed profit ecosystem.'),
    summaryTable,
    rich.rhr(),
    ruleAlert,
    rich.rhr(),
    details,
    rich.rfoot('💡 Tip: Tapping [ Get Task ] assigns a fresh verified account instantly!')
  );

  const mainPreTable = formatPreTable(['Metric', 'Value'], [
    ['Available Balance', formatInr(balance)],
    ['Completed Tasks', `${tasksDone} Tasks`],
    ['Payout Per Task', `+${formatInr(bonus)} Bonus`],
    ['Referral Reward', `+${formatInr(referralReward)} / task`]
  ]);

  const fallbackHtml = (
`🚀 <b>CASHBACHAT REWARDS AUTOMATION</b>
━━━━━━━━━━━━━━━━━━━━━━
Yahan aap Meesho prepaid orders ke liye micro-payments karke guaranteed bonus earn kar sakte hain!

${mainPreTable}

⚠️ <b>Rule:</b> Agar continuous 3 payments cancel ya fail hoti hain, toh aapka account block ho jayega aur unblock hone ke liye admin se contact karna padega.

<i>Niche diye gaye buttons se shuru karein:</i>`
  );

  return { richHtml, fallbackHtml };
}

function buildTaskCard({ taskId, orderRef, amount, bonus, expiresAt = null, upiIntentUrl = null }) {
  const displayRef = orderRef || taskId;
  const totalReturn = parseFloat(amount) + parseFloat(bonus);
  const nowSec = Math.floor(Date.now() / 1000);
  let expiryLine = '⏱️ <b>Time Limit:</b> 10:00 mins';
  if (expiresAt) {
    const remainingSec = Math.max(0, parseInt(expiresAt, 10) - nowSec);
    const mm = String(Math.floor(remainingSec / 60)).padStart(2, '0');
    const ss = String(remainingSec % 60).padStart(2, '0');
    const expIst = new Date(parseInt(expiresAt, 10) * 1000).toLocaleTimeString('en-IN', {
      timeZone: 'Asia/Kolkata',
      hour: '2-digit',
      minute: '2-digit'
    });
    expiryLine = `⏱️ <b>Expires In:</b> <code>${mm}:${ss}</code> (Till ${expIst} IST)`;
  }

  const upiCopySection = upiIntentUrl
    ? `\n\n<blockquote expandable>🔗 <b>UPI Intent Link (Tap to copy):</b>\n<code>${escapeHtml(upiIntentUrl)}</code></blockquote>`
    : '';

  return (
`🎯 <b>CASHBACHAT TASK ASSIGNED</b>
━━━━━━━━━━━━━━━━━━━━━━

<blockquote>
🔖 <b>Order Ref:</b> <code>${escapeHtml(displayRef)}</code>
💵 <b>QR Amount to Pay:</b> <b>${formatInr(amount)}</b>
🎁 <b>Your Cashback Bonus:</b> <b>+${formatInr(bonus)}</b>
💰 <b>Total Wallet Return:</b> <b>${formatInr(totalReturn)}</b>
${expiryLine}
</blockquote>

📱 <b>Payment Instructions:</b>
• Upar diye gaye <b>QR Code</b> ko PhonePe / GPay / Paytm se scan karke pay karein, ya <b>Copy UPI Link</b> button use karein.
• Payment complete hone ke baad turant <b>[ ✅ I Paid ]</b> dabayein.${upiCopySection}`
  );
}

function buildWalletRichCard({ balance, tasksDone, minWd }) {
  const tbl = rich.rtable([
    ['💵 Available Wallet Balance', formatInr(balance)],
    ['🎯 Total Completed Tasks', `${tasksDone} Tasks`],
    ['📉 Minimum Withdrawal', formatInr(minWd)],
    ['⚡ Settlement Velocity', 'Instant UPI / 48h Bank']
  ], ['Wallet Metric', 'Value'], '', true, true, true, ['left', 'right']);

  const richHtml = rich.rdoc(
    rich.rh(2, '💼 YOUR WALLET COMMAND 💼'),
    tbl,
    rich.rfoot('💡 Tip: Paisa nikalne ke liye niche Withdraw button dabayein!')
  );

  const preTable = formatPreTable(['Wallet Metric', 'Value'], [
    ['Available Balance', formatInr(balance)],
    ['Completed Tasks', String(tasksDone)],
    ['Min Withdrawal', formatInr(minWd)],
    ['Settlement', 'Instant UPI / 48h Bank']
  ]);

  const fallbackHtml = (
`💼 <b>YOUR WALLET</b>
━━━━━━━━━━━━━━━━━━━━━━
${preTable}

<i>Paisa nikalne ke liye niche '💸 Withdraw' dabayein.</i>`
  );

  return { richHtml, fallbackHtml };
}

function buildPaymentSuccessCard({ orderId, principal, bonus, newBalance }) {
  return (
`🎉 <b>${toSmallCaps('payment verified & order booked')}!</b>
━━━━━━━━━━━━━━━━━━━━━━
<blockquote>
📦 <b>${toSmallCaps('meesho order id')}:</b> <code>#${orderId}</code>
💵 <b>${toSmallCaps('paid principal')}:</b> <code>${formatInr(principal)}</code>
🎁 <b>${toSmallCaps('bonus credited')}:</b> <code>+${formatInr(bonus)}</code>
💰 <b>${toSmallCaps('new wallet balance')}:</b> <b>${formatInr(newBalance)}</b>
</blockquote>

⚡ <b>${toSmallCaps('status')}:</b> 🟢 <b>${toSmallCaps('instantly withdrawable')}</b>`
  );
}

function buildReferralRichCard({ refLink, totalFriends, totalEarnings, refReward }) {
  const tbl = rich.rtable([
    ['Reward Per Completed Task', `+${formatInr(refReward)} Guaranteed`],
    ['Total Friends Joined', `${totalFriends} Friends`],
    ['Total Referral Income', formatInr(totalEarnings)],
    ['Payout Frequency', 'Instant to Wallet']
  ], ['Referral Metric', 'Status'], '', true, true, true, ['left', 'right']);

  const richHtml = rich.rdoc(
    rich.rh(2, '👥 REFER & EARN PROGRAM 👥'),
    rich.rp('Apne dosto ko invite karein aur unke **HAR EK completed task** par payein ₹2!'),
    tbl,
    rich.rfoot(`🔗 Your Link: ${refLink}`)
  );

  const fallbackHtml = (
`👥 <b>${toSmallCaps('refer & earn command')}</b>
━━━━━━━━━━━━━━━━━━━━━━
Apne dosto ko refer karein aur unke **HAR EK completed task** par payein guaranteed <b>${formatInr(refReward)}</b>!

🔗 <b>${toSmallCaps('your referral link')}:</b>
<code>${refLink}</code>

<blockquote expandable>
• ${toSmallCaps('friends joined')}: <b>${totalFriends}</b>
• ${toSmallCaps('total referral income')}: <b>${formatInr(totalEarnings)}</b>
</blockquote>

<i>Rewards direct wallet me add hote hain aur turant withdrawable hain.</i>`
  );

  return { richHtml, fallbackHtml };
}

function buildHistoryRichCard(tasks, totalCount = null) {
  if (tasks.length === 0) {
    const emptyHtml = `📜 <b>YOUR RECENT TASKS</b>\n━━━━━━━━━━━━━━━━━━━━━━\n<i>Aapne abhi tak koi task perform nahi kiya hai.</i>`;
    return { richHtml: emptyHtml, fallbackHtml: emptyHtml };
  }

  const rows = tasks.map(t => {
    const date = new Date(t.created_at * 1000).toLocaleDateString('en-IN');
    const st = t.status === 'ordered' ? '✅ Placed' : (t.status === 'pending' ? '🟡 Pending' : '❌ ' + t.status);
    return [t.task_id, formatInr(t.qr_amount), `+${formatInr(t.bonus)}`, st, date];
  });

  const tbl = rich.rtable(rows, ['Task ID', 'Paid', 'Bonus', 'Status', 'Date'], '', true, true, true, ['left', 'right', 'right', 'center', 'right']);
  const richHtml = rich.rdoc(
    rich.rh(2, '📜 YOUR RECENT TASK HISTORY 📜'),
    tbl
  );

  const preRows = tasks.map(t => {
    const ref = (t.order_ref || t.task_id || '').slice(-12);
    const date = new Date(t.created_at * 1000).toLocaleDateString('en-IN', { day: '2-digit', month: '2-digit' });
    const st = t.status === 'ordered' ? 'OK' : (t.status === 'pending' ? 'PEND' : String(t.status).slice(0, 6).toUpperCase());
    return [ref, formatInr(t.qr_amount), st, date];
  });
  const preTbl = formatPreTable(['Ref', 'Amt', 'Status', 'Date'], preRows);
  const countLabel = totalCount !== null ? `Showing ${tasks.length} of ${totalCount}` : `Recent ${tasks.length} tasks`;

  const fallbackHtml = `📜 <b>YOUR TASK HISTORY</b> (${countLabel})\n━━━━━━━━━━━━━━━━━━━━━━\n${preTbl}`;

  return { richHtml, fallbackHtml };
}

function buildSupportRichCard(supportUsername = 'Earndaily_admin') {
  const handle = String(supportUsername || 'Earndaily_admin').replace(/^@/, '');
  const card = (
`🆘 <b>${toSmallCaps('cashbachat support desk')}</b>
━━━━━━━━━━━━━━━━━━━━━━
<blockquote>
📩 <b>${toSmallCaps('admin support')}:</b> @${handle}
⏱️ <b>${toSmallCaps('response time')}:</b> 10:00 AM - 10:00 PM IST
⚡ <b>${toSmallCaps('priority resolution')}:</b> Sub-15 minutes
</blockquote>

<i>Agar payment fas gayi ho ya koi technical problem ho to direct contact karein.</i>`
  );
  return { richHtml: card, fallbackHtml: card };
}

function buildAdminDashboardCard({ activeCamp, accStats, settings }) {
  let campInfo = 'None (System Idle)';
  let addrInfo = 'Not Set';
  if (activeCamp) {
    campInfo = `#${activeCamp.id} (Bonus: ${formatInr(activeCamp.bonus_payout)}, Cap: ${formatInr(activeCamp.max_qr_amount)}, Target: ${activeCamp.total_target})`;
    if (activeCamp.address_json && activeCamp.address_json !== '{}') {
      try {
        const addr = JSON.parse(activeCamp.address_json);
        addrInfo = `${addr.name || 'Recipient'}, ${addr.city || 'City'} (${addr.pincode || addr.pin || ''})`;
      } catch (_) {
        addrInfo = 'Configured';
      }
    }
  }

  const logChannelStr = settings.alert_chat_id ? `<code>${settings.alert_chat_id}</code>` : '⚠️ Not Set (DM Only)';

  return (
`💼 <b>${toSmallCaps('cashbachat command dashboard')}</b>
━━━━━━━━━━━━━━━━━━━━━━━━━━━━
🎯 <b>${toSmallCaps('active campaign')}:</b> <code>${campInfo}</code>
📍 <b>${toSmallCaps('delivery address')}:</b> <code>${addrInfo}</code>
📢 <b>${toSmallCaps('alert channel')}:</b> ${logChannelStr}

<blockquote>
📱 <b>${toSmallCaps('account pool telemetry')}:</b>
• ${toSmallCaps('total accounts')}: <b>${accStats.total}</b>
• 🟢 ${toSmallCaps('available')}: <b>${accStats.available}</b>
• 🟡 ${toSmallCaps('in progress')}: <b>${accStats.locked}</b>
• 🛡️ ${toSmallCaps('45m quarantine')}: <b>${accStats.quarantine}</b>
• 📦 ${toSmallCaps('successfully used')}: <b>${accStats.used}</b>
</blockquote>

<blockquote>
⚙️ <b>${toSmallCaps('master controls')}:</b>
• ${toSmallCaps('bonus payout')}: <b>${formatInr(settings.default_bonus || 5)}</b>
• ${toSmallCaps('referral reward')}: <b>${formatInr(settings.referral_reward || 2)}</b>
• ${toSmallCaps('min withdrawal')}: <b>${formatInr(settings.min_withdrawal)}</b>
• ${toSmallCaps('upi gateway')}: <b>${settings.upi_enabled === '1' ? '🟢 ON' : '🔴 OFF'}</b>
• ${toSmallCaps('bank gateway')}: <b>${settings.bank_enabled === '1' ? '🟢 ON' : '🔴 OFF'}</b>
• ${toSmallCaps('residential proxy')}: <b>${settings.proxy_enabled === '1' ? '🟢 ON' : '🔴 OFF'}</b>
• ${toSmallCaps('failed task limit')}: <b>${settings.failed_limit}</b>
</blockquote>`
  );
}

function buildAdminAlertsMenu(counts, openAlerts = []) {
  let listText = '';
  if (openAlerts.length === 0) {
    listText = '<i>🟢 Zero open alerts! System health is 100% nominal.</i>';
  } else {
    listText = openAlerts.slice(0, 5).map(a => {
      const icon = a.severity === 'CRITICAL' ? '🚨' : (a.severity === 'WARNING' ? '⚠️' : 'ℹ️');
      const timeStr = new Date(a.created_at * 1000).toLocaleTimeString('en-IN', { timeZone: 'Asia/Kolkata' });
      return `${icon} <b>#${a.id}</b> [${a.severity}] <code>${a.title}</code> (${timeStr})`;
    }).join('\n');
  }

  return (
`📊 <b>${toSmallCaps('real-time alert telemetry hub')}</b>
━━━━━━━━━━━━━━━━━━━━━━━━━━━━
<blockquote>
🚨 <b>${toSmallCaps('open critical alerts')}:</b> <b>${counts.critical || 0}</b>
⚠️ <b>${toSmallCaps('open warnings')}:</b> <b>${counts.warning || 0}</b>
ℹ️ <b>${toSmallCaps('notices / info')}:</b> <b>${counts.info || 0}</b>
</blockquote>

📋 <b>${toSmallCaps('recent open alerts')}:</b>
${listText}

<i>Niche diye gaye buttons se filter ya acknowledge karein:</i>`
  );
}

function buildAdminSettingsCard(settings) {
  return (
`⚙️ <b>${toSmallCaps('system settings command')}</b>
━━━━━━━━━━━━━━━━━━━━━━━━━━━━
<blockquote>
💵 <b>Task Bonus:</b> ${formatInr(settings.default_bonus || 5)}
👥 <b>Referral Reward:</b> ${formatInr(settings.referral_reward || 2)}
📉 <b>Min Withdrawal:</b> ${formatInr(settings.min_withdrawal || 30)}
🛡️ <b>Max QR Price Cap:</b> ${formatInr(settings.default_max_qr || 45)}
🚫 <b>Failed Payment Limit:</b> ${settings.failed_limit || 3} consecutive unpaid
🌐 <b>Proxy Engine:</b> ${settings.proxy_enabled === '1' ? '🟢 ACTIVE' : '🔴 DISABLED'}
📢 <b>System Logs Channel:</b> <code>${settings.alert_chat_id || 'None (DM Only)'}</code>
⏱️ <b>Critical Repeat Interval:</b> ${settings.alert_critical_repeat_mins || 15} mins
🆘 <b>Support Username:</b> @${settings.support_username || 'Earndaily_admin'}
</blockquote>

<i>Click button below to modify any parameter dynamically:</i>`
  );
}

function makeAdminSettingsKeyboard(settings) {
  return {
    inline_keyboard: [
      [
        btn(`💵 Edit Bonus`, 'admin_edit_bonus', null, 'primary'),
        btn(`👥 Edit Referral`, 'admin_edit_referral', null, 'primary')
      ],
      [
        btn(`📉 Edit Min W/D`, 'admin_edit_minwd', null, 'primary'),
        btn(`🛡️ Edit Max Cap`, 'admin_edit_maxcap', null, 'primary')
      ],
      [
        btn(`🚫 Edit Failed Limit`, 'admin_edit_failed_limit', null, 'primary'),
        btn(`📢 Set Alert Channel`, 'admin_edit_alert_chat', null, 'primary')
      ],
      [
        btn(`🆘 Edit Support Username`, 'admin_edit_support', null, 'primary')
      ],
      [
        btn(`🌐 Toggle Proxy (${settings.proxy_enabled === '1' ? 'ON' : 'OFF'})`, 'admin_toggle_proxy', null, settings.proxy_enabled === '1' ? 'success' : 'danger'),
        btn(`⚡ Test Proxy`, 'admin_test_proxy', null, 'primary')
      ],
      [
        btn(`‹ Back to Admin Panel`, 'admin_panel', null, 'primary')
      ]
    ]
  };
}

module.exports = {
  toSmallCaps,
  formatInr,
  quote,
  btn,
  makeMainMenuInlineKeyboard,
  makeTaskInlineKeyboard,
  makeSubPageKeyboard,
  makeAdminInlineKeyboard,
  buildMainMenuRichCard,
  buildTaskCard,
  buildWalletRichCard,
  buildPaymentSuccessCard,
  buildReferralRichCard,
  buildHistoryRichCard,
  buildSupportRichCard,
  buildAdminDashboardCard,
  buildAdminAlertsMenu,
  buildAdminSettingsCard,
  makeAdminSettingsKeyboard
};
