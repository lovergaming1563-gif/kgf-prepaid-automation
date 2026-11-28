// 16_kgf_prepaid_automation/quarantine.js
const config = require('./config');

class QuarantineEngine {
  constructor(db, channelNotifier = null) {
    this.db = db;
    this.notifier = channelNotifier;
    this.timer = null;
    this.intervalMs = 30000; // Check every 30 seconds
  }

  start() {
    if (this.timer) return;
    this.timer = setInterval(() => this.runMaintenanceCycle(), this.intervalMs);
    console.log('🛡️ Quarantine & Cooldown Engine started (30s interval).');
  }

  stop() {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
      console.log('🛡️ Quarantine & Cooldown Engine stopped.');
    }
  }

  async runMaintenanceCycle() {
    try {
      const now = Math.floor(Date.now() / 1000);

      // 1. Recycle accounts whose 45-minute FOD hold cooldown has expired
      const recycledCount = await this.db.recycleQuarantineAccounts();
      if (recycledCount > 0) {
        console.log(`♻️ Recycled ${recycledCount} accounts from 45-minute quarantine back to available pool.`);
        if (this.notifier && typeof this.notifier.logSystemEvent === 'function') {
          await this.notifier.logSystemEvent({
            type: 'QUARANTINE_RECYCLED',
            message: `♻️ <b>Quarantine Auto-Recovery:</b> ${recycledCount} accounts returned to active campaign pool.`
          }).catch(() => {});
        }
      }

      // 2. Scan for expired pending tasks (tasks created > TASK_EXPIRY_SECONDS ago without payment)
      const expiredTasks = await this.db.all(
        'SELECT * FROM tasks WHERE status = "pending" AND expires_at <= ?',
        [now]
      );

      for (const t of expiredTasks) {
        console.log(`⏰ Task ${t.task_id} expired for User ${t.user_id}. Isolating account ${t.account_id} for 45 mins.`);
        
        // Mark task failed & quarantine account
        await this.db.failOrCancelTask(t.task_id, 'EXPIRED_UNPAID');

        if (this.notifier && typeof this.notifier.logSystemEvent === 'function') {
          await this.notifier.logSystemEvent({
            type: 'TASK_EXPIRED_QUARANTINED',
            message: `⚠️ <b>Unpaid Task Expired:</b> Task <code>${t.task_id}</code> abandoned by User <code>${t.user_id}</code>. Account #<code>${t.account_id}</code> quarantined for 45 mins.`
          }).catch(() => {});
        }
      }
    } catch (err) {
      console.error('Error in quarantine maintenance cycle:', err);
    }
  }

  // Instant explicit quarantine
  async isolateAccount(accountId, minutes = config.DEFAULTS.COOLDOWN_MINUTES, reason = 'FOD_HOLD') {
    await this.db.quarantineAccount(accountId, minutes);
    if (this.notifier && typeof this.notifier.logSystemEvent === 'function') {
      await this.notifier.logSystemEvent({
        type: 'ACCOUNT_QUARANTINED',
        message: `🛡️ <b>Account Quarantined:</b> Account #<code>${accountId}</code> locked for ${minutes} mins (Reason: ${reason}).`
      }).catch(() => {});
    }
  }
}

module.exports = QuarantineEngine;
