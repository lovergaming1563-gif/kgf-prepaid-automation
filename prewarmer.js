// 16_kgf_prepaid_automation/prewarmer.js
const meeshoApi = require('./meesho_api');
const config = require('./config');

class TaskPrewarmer {
  constructor(db, channels) {
    this.db = db;
    this.channels = channels;
    this.buffer = [];
    this.maxBufferSize = Math.max(2, parseInt(process.env.PREWARM_BUFFER_SIZE || '30', 10) || 30);
    this.isGenerating = false;
    this.isStopped = false;
    this.timer = null;
    this.replenishTimeout = null;
    this.proxyBackoffUntil = 0;
    this.proxyConsecutiveFailures = 0;
    this.lastProxyAlertAt = 0;
    this.lastProxyCriticalAt = 0;
    this.proxyWasDown = false; // set when a proxy failure is seen; cleared on recovery
  }

  isProxyOrTransportFailure(res) {
    if (!res) return false;
    if (res.isProxyError) return true;
    const reason = String(res.reason || '').toUpperCase();
    return ['PROXY_UNREACHABLE', 'PROXY_UNCONFIGURED', 'PROXY_ERROR', 'PROXY_DISABLED', 'NETWORK_ERROR'].includes(reason);
  }

  async notifyProxyBackoff(errDetail) {
    const now = Date.now();
    this.proxyWasDown = true;
    if (!this.channels || typeof this.channels.sendAdminAlert !== 'function') return;
    // Sustained proxy failure (>= 4 consecutive failures, ~2 min) escalates
    // from WARNING to CRITICAL (rate-limited to once per 10 minutes).
    if (this.proxyConsecutiveFailures >= 4 && (now - this.lastProxyCriticalAt > 600000)) {
      this.lastProxyCriticalAt = now;
      await this.channels.sendAdminAlert({
        eventType: 'PROXY_DOWN_ESCALATED',
        severity: 'CRITICAL',
        title: 'Proxy Down — Escalated (Prewarmer Stalled)',
        errorDetail: `Residential proxy has failed ${this.proxyConsecutiveFailures} times in a row (${errDetail || 'Proxy unreachable'}). Prewarmer is backed off, zero accounts quarantined. Check PROXY_URL / proxy plan.`,
        autoAction: 'Prewarmer paused; no accounts burned. Verify proxy, then it auto-resumes.',
        actionButtons: [
          [require('telegraf').Markup.button.callback('♻️ Release Infra Quarantine', 'admin_release_infra')]
        ]
      }).catch(() => {});
      return;
    }
    // Rate-limit proxy backoff WARNING alerts to once every 2 minutes
    if (now - this.lastProxyAlertAt > 120000) {
      this.lastProxyAlertAt = now;
      await this.channels.sendAdminAlert({
        eventType: 'PREWARMER_PROXY_BACKOFF',
        severity: 'WARNING',
        title: 'Prewarmer Paused (Proxy Unreachable)',
        errorDetail: `Proxy/network error prevented prewarming: ${errDetail || 'Proxy unreachable'}. Zero accounts quarantined; backing off before retry.`,
        autoAction: 'Account released back to available pool; prewarmer backing off',
        actionButtons: [
          [require('telegraf').Markup.button.callback('♻️ Release Infra Quarantine', 'admin_release_infra')]
        ]
      }).catch(() => {});
    }
  }

  // Called when proxy health recovers after a failure streak.
  async notifyProxyRecovered() {
    if (!this.proxyWasDown) return;
    this.proxyWasDown = false;
    this.proxyConsecutiveFailures = 0;
    this.proxyBackoffUntil = 0;
    if (this.channels && typeof this.channels.sendAdminAlert === 'function') {
      await this.channels.sendAdminAlert({
        eventType: 'PROXY_RECOVERED',
        severity: 'INFO',
        title: 'Proxy Recovered — Prewarmer Resumed',
        errorDetail: 'Residential proxy health check passed after a failure streak. Prewarmer and task claiming auto-resumed.',
        autoAction: 'No action needed'
      }).catch(() => {});
    }
  }

  start() {
    this.isStopped = false;
    if (this.timer) return;
    this.replenish().catch(() => {});
    this.timer = setInterval(() => {
      this.evictExpired();
      this.replenish().catch(() => {});
    }, 8000);
  }

  stop() {
    this.isStopped = true;
    if (this.replenishTimeout) {
      clearTimeout(this.replenishTimeout);
      this.replenishTimeout = null;
    }
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    // Cleanly release all pre-warmed accounts back to available pool
    for (const item of this.buffer) {
      if (item.account?.id) {
        this.db.run('UPDATE accounts SET status = "available", locked_at = 0 WHERE id = ?', [item.account.id]).catch(() => {});
      }
    }
    this.buffer = [];
  }

  evictExpired() {
    const now = Date.now();
    const remaining = [];
    for (const item of this.buffer) {
      // Evict prepared carts older than the task expiry (600s) so a claimed
      // cart never expires before the user can pay for it.
      if (now - item.createdAt > 600 * 1000) {
        if (item.account?.id) {
          this.db.run('UPDATE accounts SET status = "available", locked_at = 0 WHERE id = ?', [item.account.id]).catch(() => {});
        }
      } else {
        remaining.push(item);
      }
    }
    this.buffer = remaining;
  }

  hasReadyTask() {
    this.evictExpired();
    return this.buffer.length > 0;
  }

  // Atomically claim a prepared cart session and finalize Preorder + QR real-time on click (~1.5s)
  async claimPreparedCart(userId, username) {
    this.evictExpired();
    if (this.buffer.length === 0) return null;

    // Pop the prepared cart session
    const ready = this.buffer.shift();
    const now = Math.floor(Date.now() / 1000);
    const expiresAt = now + config.DEFAULTS.TASK_EXPIRY_SECONDS;

    // REAL-TIME ON-CLICK FINALIZATION: Steps 6, 7 & 8 (~1.5s Execution)
    const finRes = await meeshoApi.finalizePreorderAndQr({
      session: ready.cartPrepared.session || ready.account.session_json,
      cartSession: ready.cartPrepared.cartSession,
      addressId: ready.cartPrepared.addressId,
      realCartPrice: ready.cartPrepared.realCartPrice || ready.cartPrepared.amount,
      simulate: ready.cartPrepared.simulated
    });

    if (!finRes || !finRes.success || !finRes.qrPngBuffer) {
      if (this.isProxyOrTransportFailure(finRes)) {
        // Proxy/network failure is NOT the account's fault -> release account back to pool
        await this.db.run('UPDATE accounts SET status = "available", locked_at = 0 WHERE id = ?', [ready.account.id]).catch(() => {});
        await this.notifyProxyBackoff(finRes?.error || finRes?.reason);
      } else {
        // Account/preorder rejection -> quarantine account
        await this.db.quarantineAccount(ready.account.id, 45);
      }
      return {
        success: false,
        error: finRes?.error || 'Finalization failed',
        reason: finRes?.reason,
        isProxyError: this.isProxyOrTransportFailure(finRes)
      };
    }

    // Ensure user exists in DB
    await this.db.run(
      'INSERT OR IGNORE INTO users (telegram_id, username, wallet_balance, total_tasks_done, failed_payment_count, is_blocked, referred_by, created_at) VALUES (?, ?, 0.0, 0, 0, 0, 0, ?)',
      [userId, username, now]
    );

    // Insert task into DB with complete Forensic Audit Data
    await this.db.run(`
      INSERT INTO tasks (
        task_id, order_ref, user_id, account_id, account_phone, campaign_id,
        order_id, juspay_order_id, client_auth_token, upi_intent_url,
        qr_amount, bonus, status, cart_session,
        cart_prepared_at, task_claimed_at, created_at, expires_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, "pending", ?, ?, ?, ?, ?)
    `, [
      ready.taskId,
      ready.orderRef,
      userId,
      ready.account.id,
      ready.account.phone,
      ready.campaign.id,
      finRes.orderNum,
      finRes.juspayOrderId,
      finRes.clientAuthToken,
      finRes.upiIntentUrl,
      finRes.amount,
      ready.campaign.bonus_payout || 5.0,
      finRes.cartSession || ready.cartPrepared.cartSession,
      Math.floor(ready.createdAt / 1000),
      now,
      now,
      expiresAt
    ]);

    // Asynchronously replenish buffer with next prepared cart
    setImmediate(() => this.replenish().catch(() => {}));

    return {
      success: true,
      taskId: ready.taskId,
      orderRef: ready.orderRef,
      preorderRes: finRes,
      account: ready.account,
      campaign: ready.campaign,
      bonus: ready.campaign.bonus_payout || 5.0,
      expiresAt
    };
  }

  // Backward-compatible alias
  async claimReadyTask(userId, username) {
    return this.claimPreparedCart(userId, username);
  }

  // Replenish pre-warmed buffer in the background (Steps 1 to 5 ONLY)
  async replenish() {
    if (this.isStopped || this.isGenerating || this.buffer.length >= this.maxBufferSize) return;
    if (Date.now() < this.proxyBackoffUntil) return;
    this.isGenerating = true;

    let account = null;
    try {
      const campaign = await this.db.getActiveCampaign();
      if (!campaign || this.isStopped) return;

      // Require a configured delivery address before prewarming live carts
      let addressObj = null;
      if (campaign.address_json && campaign.address_json !== '{}') {
        try { addressObj = JSON.parse(campaign.address_json); } catch (_) {}
      }

      const now = Math.floor(Date.now() / 1000);
      account = await this.db.get(
        "SELECT * FROM accounts WHERE status = 'available' AND cooldown_until <= ? AND substr(trim(session_json), 1, 1) = '{' ORDER BY id ASC LIMIT 1",
        [now]
      );
      if (!account || this.isStopped) return;

      // Lock account while generating
      await this.db.run('UPDATE accounts SET status = "locked", locked_at = ? WHERE id = ?', [now, account.id]);

      const maxCap = parseFloat(campaign.max_qr_amount || config.DEFAULTS.MAX_QR_AMOUNT);
      // Pre-warm Step 1 to 5 (Cart & Payment Info - NO Meesho preorder, NO QR!)
      const prepRes = await meeshoApi.prepareCartSession({
        session: account.session_json,
        campaign,
        address: addressObj,
        maxPriceCap: maxCap,
        simulate: config.SIMULATE_MODE
      });

      if (this.isStopped) {
        // If stopped during creation, release account back
        await this.db.run('UPDATE accounts SET status = "available", locked_at = 0 WHERE id = ?', [account.id]).catch(() => {});
        return;
      }

      if (prepRes.success && prepRes.cartSession) {
        if (this.proxyWasDown) await this.notifyProxyRecovered();
        this.proxyConsecutiveFailures = 0;
        this.proxyBackoffUntil = 0;
        if (prepRes.session) {
          await this.db.updateAccountSession(account.id, prepRes.session).catch(() => {});
        }
        const taskId = 'TASK_' + Date.now() + '_' + Math.floor(Math.random() * 10000);
        const orderRef = (config.ORDER_PREFIX || 'CB-ORD-') + Math.floor(10000 + Math.random() * 90000);
        this.buffer.push({
          taskId,
          orderRef,
          account,
          campaign,
          cartPrepared: prepRes,
          createdAt: Date.now()
        });
        console.log(`⚡ [Prewarmer] Cart session ready up to Step 5: Ref: ${orderRef} | Task: ${taskId} (Buffer: ${this.buffer.length}/${this.maxBufferSize})`);
      } else if (this.isProxyOrTransportFailure(prepRes)) {
        // Proxy/network failure: NEVER quarantine account! Release back & back off prewarmer.
        await this.db.run('UPDATE accounts SET status = "available", locked_at = 0 WHERE id = ?', [account.id]).catch(() => {});
        this.proxyConsecutiveFailures++;
        const backoffMs = Math.min(60000, 15000 * this.proxyConsecutiveFailures);
        this.proxyBackoffUntil = Date.now() + backoffMs;
        console.warn(`⚠️ [Prewarmer] Proxy/network error (${prepRes.reason}). Released Account #${account.id} without quarantine; backing off ${Math.round(backoffMs / 1000)}s.`);
        await this.notifyProxyBackoff(prepRes.error || prepRes.reason);
      } else if (prepRes.reason === 'ADDRESS_MISSING') {
        // Campaign address missing/incomplete: config fault, NOT the account's
        // fault — release it and stop prewarming until admin fixes the address.
        await this.db.run('UPDATE accounts SET status = "available", locked_at = 0 WHERE id = ?', [account.id]).catch(() => {});
        console.warn(`⚠️ [Prewarmer] Campaign address missing — released Account #${account.id} without quarantine.`);
        await this.channels.sendAdminAlert({
          eventType: 'CAMPAIGN_ADDRESS_MISSING',
          severity: 'CRITICAL',
          title: 'Campaign Address Missing — Prewarming Stopped',
          errorDetail: prepRes.error || 'No valid campaign delivery address configured. No fake address will be used.',
          autoAction: 'Set a verified delivery address on the active campaign'
        }).catch(() => {});
        this.proxyBackoffUntil = Date.now() + 60000;
      } else {
        // Account / price cap / Akamai rejection -> quarantine account
        await this.db.quarantineAccount(account.id, 45, prepRes.reason || prepRes.error);
        console.warn(`⚠️ [Prewarmer] Account #${account.id} quarantined (Reason: ${prepRes.reason || prepRes.error})`);
      }
    } catch (err) {
      if (account && account.id) {
        await this.db.run('UPDATE accounts SET status = "available", locked_at = 0 WHERE id = ?', [account.id]).catch(() => {});
      }
      if (!this.isStopped) {
        console.error('⚠️ [Prewarmer] Error preparing cart session:', err.message);
      }
    } finally {
      this.isGenerating = false;
      // If still below target, not in proxy backoff, and bot not stopped, continue replenishing
      if (!this.isStopped && this.buffer.length < this.maxBufferSize && Date.now() >= this.proxyBackoffUntil) {
        this.replenishTimeout = setTimeout(() => {
          if (!this.isStopped) this.replenish().catch(() => {});
        }, 500);
      }
    }
  }
}

module.exports = TaskPrewarmer;
