// 16_kgf_prepaid_automation/database.js
const sqlite3 = require('sqlite3').verbose();
const path = require('path');
const config = require('./config');

class AsyncMutex {
  constructor() {
    this.queue = Promise.resolve();
  }
  dispatch(fn) {
    return new Promise((resolve, reject) => {
      this.queue = this.queue.then(async () => {
        try {
          resolve(await fn());
        } catch (err) {
          reject(err);
        }
      });
    });
  }
}

class DatabaseEngine {
  constructor(dbPath = config.DB_PATH) {
    this.dbPath = path.resolve(dbPath);
    this.db = null;
    this.mutex = new AsyncMutex();
    // Settings cache (fix 9): in-memory, 30s TTL — settings reads no longer
    // hit SQLite on every call.
    this._settingsCache = new Map();
    this._settingsCacheTtlMs = 30000;
  }

  async init() {
    return new Promise((resolve, reject) => {
      this.db = new sqlite3.Database(this.dbPath, (err) => {
        if (err) return reject(err);
        this.setupPragmasAndTables()
          .then(resolve)
          .catch(reject);
      });
    });
  }

  // Helper to run query with promise
  run(sql, params = []) {
    return new Promise((resolve, reject) => {
      this.db.run(sql, params, function (err) {
        if (err) return reject(err);
        resolve({ lastID: this.lastID, changes: this.changes });
      });
    });
  }

  // Helper to fetch single row
  get(sql, params = []) {
    return new Promise((resolve, reject) => {
      this.db.get(sql, params, (err, row) => {
        if (err) return reject(err);
        resolve(row);
      });
    });
  }

  // Helper to fetch multiple rows
  all(sql, params = []) {
    return new Promise((resolve, reject) => {
      this.db.all(sql, params, (err, rows) => {
        if (err) return reject(err);
        resolve(rows || []);
      });
    });
  }

  // Helper for serialized atomic execution
  serialize(callback) {
    return new Promise((resolve, reject) => {
      this.db.serialize(() => {
        try {
          callback(resolve, reject);
        } catch (e) {
          reject(e);
        }
      });
    });
  }

  // Mutex-serialized SQLite transaction wrapper (ACID BEGIN IMMEDIATE / COMMIT / ROLLBACK)
  async withTransaction(fn) {
    return this.mutex.dispatch(async () => {
      await this.run('BEGIN IMMEDIATE;');
      try {
        const result = await fn();
        await this.run('COMMIT;');
        return result;
      } catch (err) {
        await this.run('ROLLBACK;').catch(() => {});
        throw err;
      }
    });
  }

  async setupPragmasAndTables() {
    // 1. High Performance WAL Mode & Integrity Pragmas
    await this.run('PRAGMA journal_mode = WAL;');
    await this.run('PRAGMA synchronous = NORMAL;');
    await this.run('PRAGMA busy_timeout = 5000;');
    await this.run('PRAGMA foreign_keys = ON;');

    // 2. Campaigns Table
    await this.run(`
      CREATE TABLE IF NOT EXISTS campaigns (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        product_url TEXT,
        product_id TEXT,
        address_json TEXT,
        bonus_payout REAL DEFAULT 5.0,
        max_qr_amount REAL DEFAULT 45.0,
        status TEXT DEFAULT 'active' CHECK(status IN ('active', 'paused', 'stopped')),
        total_target INTEGER DEFAULT 0,
        created_at INTEGER
      );
    `);

    // 3. Accounts Pool Table
    await this.run(`
      CREATE TABLE IF NOT EXISTS accounts (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        phone TEXT UNIQUE,
        session_json TEXT,
        campaign_id INTEGER,
        status TEXT DEFAULT 'available' CHECK(status IN ('available', 'locked', 'quarantine', 'used', 'failed')),
        locked_at INTEGER DEFAULT 0,
        cooldown_until INTEGER DEFAULT 0
      );
    `);
    await this.run('CREATE INDEX IF NOT EXISTS idx_acc_status_cooldown ON accounts(status, cooldown_until);');
    await this.run('CREATE INDEX IF NOT EXISTS idx_acc_campaign ON accounts(campaign_id);');

    // 4. Users Table
    await this.run(`
      CREATE TABLE IF NOT EXISTS users (
        telegram_id INTEGER PRIMARY KEY,
        username TEXT,
        wallet_balance REAL DEFAULT 0.0,
        total_tasks_done INTEGER DEFAULT 0,
        failed_payment_count INTEGER DEFAULT 0,
        is_blocked INTEGER DEFAULT 0,
        referred_by INTEGER DEFAULT 0,
        created_at INTEGER
      );
    `);

    // 5. Tasks Table
    await this.run(`
      CREATE TABLE IF NOT EXISTS tasks (
        task_id TEXT PRIMARY KEY,
        user_id INTEGER,
        account_id INTEGER,
        campaign_id INTEGER,
        order_id TEXT,
        juspay_order_id TEXT,
        client_auth_token TEXT,
        upi_intent_url TEXT,
        qr_amount REAL,
        bonus REAL,
        status TEXT DEFAULT 'pending' CHECK(status IN ('pending', 'paid', 'verified', 'ordered', 'failed', 'cancelled', 'refunded', 'pending_review')),
        juspay_txn_id TEXT,
        cart_session TEXT,
        created_at INTEGER,
        expires_at INTEGER
      );
    `);
    try { await this.run('ALTER TABLE tasks ADD COLUMN cart_session TEXT;'); } catch (_) {}
    try { await this.run('ALTER TABLE tasks ADD COLUMN order_ref TEXT;'); } catch (_) {}
    try { await this.run('ALTER TABLE tasks ADD COLUMN account_phone TEXT;'); } catch (_) {}
    try { await this.run('ALTER TABLE tasks ADD COLUMN cart_prepared_at INTEGER;'); } catch (_) {}
    try { await this.run('ALTER TABLE tasks ADD COLUMN task_claimed_at INTEGER;'); } catch (_) {}
    try { await this.run('ALTER TABLE tasks ADD COLUMN paid_at INTEGER;'); } catch (_) {}
    try { await this.run('ALTER TABLE tasks ADD COLUMN placed_at INTEGER;'); } catch (_) {}
    try { await this.run('ALTER TABLE tasks ADD COLUMN failure_reason TEXT;'); } catch (_) {}
    try { await this.run('ALTER TABLE tasks ADD COLUMN utr TEXT;'); } catch (_) {}
    try { await this.run('ALTER TABLE tasks ADD COLUMN paid_amount REAL;'); } catch (_) {}
    try { await this.run('ALTER TABLE tasks ADD COLUMN refunded_at INTEGER;'); } catch (_) {}
    try { await this.run('ALTER TABLE tasks ADD COLUMN juspay_txn_id TEXT;'); } catch (_) {}
    try { await this.run('ALTER TABLE accounts ADD COLUMN quarantine_reason TEXT;'); } catch (_) {}

    // Safe migration: ensure tasks status CHECK allows 'refunded' + 'pending_review'
    // and that juspay_txn_id exists (P0 fix: bank UTR vs Juspay txn id split).
    try {
      const tasksSql = await this.get("SELECT sql FROM sqlite_master WHERE type='table' AND name='tasks'");
      if (tasksSql && tasksSql.sql && tasksSql.sql.includes('CHECK(status IN') && (!tasksSql.sql.includes("'refunded'") || !tasksSql.sql.includes("'pending_review'") || !tasksSql.sql.includes('juspay_txn_id'))) {
        await this.run('PRAGMA foreign_keys = OFF;');
        await this.run(`
          CREATE TABLE tasks_new (
            task_id TEXT PRIMARY KEY,
            user_id INTEGER,
            account_id INTEGER,
            campaign_id INTEGER,
            order_id TEXT,
            juspay_order_id TEXT,
            client_auth_token TEXT,
            upi_intent_url TEXT,
            qr_amount REAL,
            bonus REAL,
            status TEXT DEFAULT 'pending' CHECK(status IN ('pending', 'paid', 'verified', 'ordered', 'failed', 'cancelled', 'refunded', 'pending_review')),
            juspay_txn_id TEXT,
            cart_session TEXT,
            created_at INTEGER,
            expires_at INTEGER,
            order_ref TEXT,
            account_phone TEXT,
            cart_prepared_at INTEGER,
            task_claimed_at INTEGER,
            paid_at INTEGER,
            placed_at INTEGER,
            failure_reason TEXT,
            utr TEXT,
            paid_amount REAL,
            refunded_at INTEGER,
            juspay_txn_id TEXT
          );
        `);
        await this.run(`
          INSERT INTO tasks_new (
            task_id, user_id, account_id, campaign_id, order_id, juspay_order_id, client_auth_token,
            upi_intent_url, qr_amount, bonus, status, cart_session, created_at, expires_at,
            order_ref, account_phone, cart_prepared_at, task_claimed_at, paid_at, placed_at,
            failure_reason, utr, paid_amount, refunded_at, juspay_txn_id
          )
          SELECT
            task_id, user_id, account_id, campaign_id, order_id, juspay_order_id, client_auth_token,
            upi_intent_url, qr_amount, bonus, status, cart_session, created_at, expires_at,
            order_ref, account_phone, cart_prepared_at, task_claimed_at, paid_at, placed_at,
            failure_reason, utr, paid_amount, refunded_at, juspay_txn_id
          FROM tasks;
        `);
        await this.run('DROP TABLE tasks;');
        await this.run('ALTER TABLE tasks_new RENAME TO tasks;');
        await this.run('PRAGMA foreign_keys = ON;');
      }
    } catch (e) {
      // Ignore if migration not needed
    }

    await this.run('CREATE INDEX IF NOT EXISTS idx_task_order_ref ON tasks(order_ref);');
    await this.run('CREATE INDEX IF NOT EXISTS idx_task_user_status ON tasks(user_id, status);');
    await this.run('CREATE INDEX IF NOT EXISTS idx_task_account ON tasks(account_id);');
    await this.run("CREATE UNIQUE INDEX IF NOT EXISTS idx_tasks_utr_unique ON tasks(utr) WHERE utr IS NOT NULL AND utr != '';");

    // Isolate any corrupt non-JSON account sessions so they are never claimed
    try {
      await this.run(
        "UPDATE accounts SET status = 'failed', locked_at = 0, cooldown_until = 0 WHERE status != 'failed' AND (session_json IS NULL OR substr(trim(session_json), 1, 1) != '{')"
      );
    } catch (_) {}

    // 6. Double-Entry Accounting Ledger Table
    await this.run(`
      CREATE TABLE IF NOT EXISTS ledger (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        user_id INTEGER,
        entry_type TEXT,
        amount REAL,
        balance_after REAL,
        reference_id TEXT,
        created_at INTEGER
      );
    `);
    await this.run('CREATE INDEX IF NOT EXISTS idx_ledger_user ON ledger(user_id);');

    // Safe migration: check if ledger has old check constraint
    try {
      const ledgerSql = await this.get("SELECT sql FROM sqlite_master WHERE type='table' AND name='ledger'");
      if (ledgerSql && ledgerSql.sql && ledgerSql.sql.includes('CHECK(entry_type IN')) {
        await this.run('PRAGMA foreign_keys = OFF;');
        await this.run('CREATE TABLE IF NOT EXISTS ledger_new (id INTEGER PRIMARY KEY AUTOINCREMENT, user_id INTEGER, entry_type TEXT, amount REAL, balance_after REAL, reference_id TEXT, created_at INTEGER);');
        await this.run('INSERT INTO ledger_new (id, user_id, entry_type, amount, balance_after, reference_id, created_at) SELECT id, user_id, entry_type, amount, balance_after, reference_id, created_at FROM ledger;');
        await this.run('DROP TABLE ledger;');
        await this.run('ALTER TABLE ledger_new RENAME TO ledger;');
        await this.run('CREATE INDEX IF NOT EXISTS idx_ledger_user ON ledger(user_id);');
        await this.run('PRAGMA foreign_keys = ON;');
      }
    } catch (e) {
      // Ignore if already clean
    }

    // 7. Withdrawals Table
    await this.run(`
      CREATE TABLE IF NOT EXISTS withdrawals (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        user_id INTEGER,
        amount REAL,
        method TEXT CHECK(method IN ('upi', 'bank')),
        payout_details TEXT,
        status TEXT DEFAULT 'pending' CHECK(status IN ('pending', 'approved', 'rejected')),
        channel_msg_id INTEGER DEFAULT 0,
        created_at INTEGER,
        processed_at INTEGER DEFAULT 0
      );
    `);
    await this.run('CREATE INDEX IF NOT EXISTS idx_withdrawals_status ON withdrawals(status);');

    // 8. Alerts Table (Real-Time Admin Alert System Log)
    await this.run(`
      CREATE TABLE IF NOT EXISTS alerts (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        severity TEXT CHECK(severity IN ('CRITICAL', 'WARNING', 'INFO')),
        event_type TEXT,
        title TEXT,
        message TEXT,
        task_id TEXT,
        user_id INTEGER,
        order_id TEXT,
        amount REAL,
        error_detail TEXT,
        metadata_json TEXT,
        status TEXT DEFAULT 'OPEN' CHECK(status IN ('OPEN', 'ACKNOWLEDGED', 'RESOLVED', 'ACTION_TAKEN')),
        acked_by TEXT,
        acked_at INTEGER DEFAULT 0,
        resolution_note TEXT,
        repeat_count INTEGER DEFAULT 1,
        last_reminded_at INTEGER DEFAULT 0,
        created_at INTEGER
      );
    `);
    await this.run('CREATE INDEX IF NOT EXISTS idx_alerts_status_sev ON alerts(status, severity);');
    await this.run('CREATE INDEX IF NOT EXISTS idx_alerts_created ON alerts(created_at);');
    await this.run('CREATE INDEX IF NOT EXISTS idx_alerts_task ON alerts(task_id);');

    // 9. Addresses Table (Saved Campaign Delivery Addresses)
    await this.run(`
      CREATE TABLE IF NOT EXISTS addresses (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        label TEXT,
        name TEXT,
        mobile TEXT,
        pincode TEXT,
        city TEXT,
        state TEXT,
        line1 TEXT,
        line2 TEXT,
        landmark TEXT,
        is_default INTEGER DEFAULT 0,
        created_at INTEGER
      );
    `);

    // 10. System Heartbeat Table (Crash & Downtime Detector)
    await this.run(`
      CREATE TABLE IF NOT EXISTS system_heartbeat (
        id INTEGER PRIMARY KEY,
        last_heartbeat_at INTEGER,
        bot_pid INTEGER,
        status TEXT,
        last_error TEXT
      );
    `);

    // 11. Settings Table
    await this.run(`
      CREATE TABLE IF NOT EXISTS settings (
        key TEXT PRIMARY KEY,
        value TEXT
      );
    `);

    // Insert Default Settings if not present
    const initSetting = async (k, v) => {
      const exists = await this.get('SELECT key FROM settings WHERE key = ?', [k]);
      if (!exists) {
        await this.run('INSERT INTO settings (key, value) VALUES (?, ?)', [k, String(v)]);
      }
    };

    await initSetting('min_withdrawal', config.DEFAULTS.MIN_WITHDRAWAL);
    await initSetting('upi_enabled', config.DEFAULTS.UPI_ENABLED ? '1' : '0');
    await initSetting('bank_enabled', config.DEFAULTS.BANK_ENABLED ? '1' : '0');
    await initSetting('upi_timing', 'instant');
    await initSetting('bank_timing', '48 hours');
    await initSetting('failed_limit', config.DEFAULTS.FAILED_PAYMENT_LIMIT);
    await initSetting('default_bonus', config.DEFAULTS.BONUS_PAYOUT);
    await initSetting('default_max_qr', config.DEFAULTS.MAX_QR_AMOUNT);
    await initSetting('referral_reward', config.DEFAULTS.REFERRAL_REWARD);
    await initSetting('proxy_enabled', '1');
    await initSetting('support_username', 'Earndaily_admin');
    await this.run('INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)', ['alert_chat_id', config.CHANNELS.SYSTEM_LOGS || '']);
    await initSetting('alert_critical_repeat_mins', '15');
    await initSetting('alert_pending_timeout_mins', '10');
    await initSetting('alert_block_spike_threshold', '10');
    await initSetting('alert_block_spike_window_mins', '10');
    await initSetting('alert_failure_rate_threshold', '30');
    await initSetting('alert_low_pool_threshold', '50');
    await initSetting('alert_daily_summary_time', '21:00');
    await initSetting('alert_info_to_dm', '0');
    await initSetting('alerts_enabled_critical', '1');
    await initSetting('alerts_enabled_warning', '1');
    await initSetting('alerts_enabled_info', '1');

    // NO fake default address is seeded here (fix 4): a made-up address
    // ("Pooja Verma / 110001 / Delhi") used to be auto-inserted and the
    // Quick Launch Preset then shipped 10,000 orders to it. The admin must
    // add a REAL delivery address via the address manager; without one,
    // Quick Launch refuses and Get Task fails safe with ADDRESS_MISSING.
  }

  // ═══════════════════════════════════════════════════════════════════════════
  // SETTINGS API
  // ═══════════════════════════════════════════════════════════════════════════
  async getSetting(key, defaultValue = null) {
    const cached = this._settingsCache.get(key);
    if (cached && Date.now() - cached.at < this._settingsCacheTtlMs) {
      return cached.value;
    }
    const row = await this.get('SELECT value FROM settings WHERE key = ?', [key]);
    const value = row ? row.value : defaultValue;
    this._settingsCache.set(key, { value, at: Date.now() });
    return value;
  }

  async setSetting(key, value) {
    this._settingsCache.delete(key);
    return this.run('INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)', [key, String(value)]);
  }

  async getAllSettings() {
    const rows = await this.all('SELECT key, value FROM settings');
    const settings = {};
    for (const r of rows) {
      settings[r.key] = r.value;
      this._settingsCache.set(r.key, { value: r.value, at: Date.now() });
    }
    return settings;
  }

  // Infra-quarantine release (fix 6): release ONLY accounts quarantined for
  // infrastructure reasons (proxy/network/Akamai/address), never genuine
  // FOD/price-cap quarantines. Returns { released, byReason }.
  static get INFRA_QUARANTINE_REASONS() {
    return ['PRODUCT_FETCH_FAILED', 'PROXY_UNREACHABLE', 'PROXY_UNCONFIGURED', 'PROXY_ERROR', 'NETWORK_ERROR', 'AKAMAI_BLOCKED_403', 'ADDRESS_MISSING'];
  }

  async releaseInfraQuarantineAccounts() {
    const reasons = DatabaseEngine.INFRA_QUARANTINE_REASONS;
    const placeholders = reasons.map(() => '?').join(',');
    const rows = await this.all(
      `SELECT quarantine_reason, COUNT(*) AS n FROM accounts WHERE status = 'quarantine' AND quarantine_reason IN (${placeholders}) GROUP BY quarantine_reason`,
      reasons
    );
    const byReason = {};
    let released = 0;
    for (const r of rows) { byReason[r.quarantine_reason] = r.n; released += r.n; }
    if (released > 0) {
      await this.run(
        `UPDATE accounts SET status = 'available', cooldown_until = 0, locked_at = 0, quarantine_reason = NULL WHERE status = 'quarantine' AND quarantine_reason IN (${placeholders})`,
        reasons
      );
    }
    return { released, byReason };
  }

  async getInfraQuarantineCount() {
    const reasons = DatabaseEngine.INFRA_QUARANTINE_REASONS;
    const placeholders = reasons.map(() => '?').join(',');
    const row = await this.get(
      `SELECT COUNT(*) AS n FROM accounts WHERE status = 'quarantine' AND quarantine_reason IN (${placeholders})`,
      reasons
    );
    return row ? row.n : 0;
  }

  async updateSettings(settingsObj) {
    return this.mutex.dispatch(async () => {
      for (const [k, v] of Object.entries(settingsObj)) {
        await this.setSetting(k, v);
      }
      return this.getAllSettings();
    });
  }

  // ═══════════════════════════════════════════════════════════════════════════
  // PERSISTENT ALERTS API (PART B)
  // ═══════════════════════════════════════════════════════════════════════════
  async createAlert({
    severity = 'WARNING',
    eventType = 'UNKNOWN',
    title = '',
    message = '',
    taskId = null,
    userId = null,
    orderId = null,
    amount = null,
    errorDetail = '',
    metadataJson = '{}'
  }) {
    return this.mutex.dispatch(async () => {
      const now = Math.floor(Date.now() / 1000);
      const res = await this.run(`
        INSERT INTO alerts (
          severity, event_type, title, message, task_id, user_id, order_id,
          amount, error_detail, metadata_json, status, repeat_count, last_reminded_at, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'OPEN', 1, ?, ?)
      `, [
        severity,
        eventType,
        title || eventType,
        message || '',
        taskId,
        userId,
        orderId,
        amount !== null && !isNaN(amount) ? parseFloat(amount) : null,
        errorDetail || '',
        typeof metadataJson === 'object' ? JSON.stringify(metadataJson) : String(metadataJson || '{}'),
        now,
        now
      ]);
      return res.lastID;
    });
  }

  async getAlert(id) {
    return this.get('SELECT * FROM alerts WHERE id = ?', [id]);
  }

  async getOpenAlerts(severity = null, limit = 20, offset = 0) {
    if (severity) {
      return this.all(
        'SELECT * FROM alerts WHERE status IN ("OPEN", "ACKNOWLEDGED") AND severity = ? ORDER BY created_at DESC LIMIT ? OFFSET ?',
        [severity, limit, offset]
      );
    }
    return this.all(
      'SELECT * FROM alerts WHERE status IN ("OPEN", "ACKNOWLEDGED") ORDER BY CASE severity WHEN "CRITICAL" THEN 1 WHEN "WARNING" THEN 2 ELSE 3 END, created_at DESC LIMIT ? OFFSET ?',
      [limit, offset]
    );
  }

  async acknowledgeAlert(id, adminName = 'Admin', note = '') {
    const now = Math.floor(Date.now() / 1000);
    return this.run(
      'UPDATE alerts SET status = "ACKNOWLEDGED", acked_by = ?, acked_at = ?, resolution_note = ? WHERE id = ?',
      [adminName, now, note || 'Acknowledged by Admin', id]
    );
  }

  async resolveAlert(id, adminName = 'Admin', note = '') {
    const now = Math.floor(Date.now() / 1000);
    return this.run(
      'UPDATE alerts SET status = "RESOLVED", acked_by = ?, acked_at = ?, resolution_note = ? WHERE id = ?',
      [adminName, now, note || 'Resolved by Admin', id]
    );
  }

  async setAlertActionTaken(id, adminName = 'Admin', actionNote = '') {
    const now = Math.floor(Date.now() / 1000);
    return this.run(
      'UPDATE alerts SET status = "ACTION_TAKEN", acked_by = ?, acked_at = ?, resolution_note = ? WHERE id = ?',
      [adminName, now, actionNote || 'Action taken', id]
    );
  }

  async getUnacknowledgedCriticalAlerts(repeatIntervalSeconds = 900) {
    const now = Math.floor(Date.now() / 1000);
    const cutoff = now - repeatIntervalSeconds;
    return this.all(
      'SELECT * FROM alerts WHERE severity = "CRITICAL" AND status = "OPEN" AND last_reminded_at <= ?',
      [cutoff]
    );
  }

  async updateAlertRepeat(id, count, lastRemindedAt) {
    return this.run(
      'UPDATE alerts SET repeat_count = ?, last_reminded_at = ? WHERE id = ?',
      [count, lastRemindedAt, id]
    );
  }

  async getRecentAlertCounts(eventType, windowSeconds = 600) {
    const cutoff = Math.floor(Date.now() / 1000) - windowSeconds;
    const row = await this.get(
      'SELECT COUNT(*) as count FROM alerts WHERE event_type = ? AND created_at >= ?',
      [eventType, cutoff]
    );
    return row ? row.count : 0;
  }

  async getAlertHistory(filter = {}, limit = 50, offset = 0) {
    let sql = 'SELECT * FROM alerts WHERE 1=1';
    const params = [];
    if (filter.severity) {
      sql += ' AND severity = ?';
      params.push(filter.severity);
    }
    if (filter.status) {
      sql += ' AND status = ?';
      params.push(filter.status);
    }
    if (filter.eventType) {
      sql += ' AND event_type = ?';
      params.push(filter.eventType);
    }
    sql += ' ORDER BY created_at DESC LIMIT ? OFFSET ?';
    params.push(limit, offset);
    return this.all(sql, params);
  }

  // ═══════════════════════════════════════════════════════════════════════════
  // SAVED CAMPAIGN ADDRESSES API
  // ═══════════════════════════════════════════════════════════════════════════
  async saveAddress({ label, name, mobile, pincode, city, state, line1, line2, landmark, isDefault = 0 }) {
    const now = Math.floor(Date.now() / 1000);
    if (isDefault) {
      await this.run('UPDATE addresses SET is_default = 0');
    }
    const res = await this.run(`
      INSERT INTO addresses (label, name, mobile, pincode, city, state, line1, line2, landmark, is_default, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `, [
      label || 'Custom Address',
      name || 'Buyer',
      mobile || '',
      pincode || '',
      city || '',
      state || '',
      line1 || '',
      line2 || '',
      landmark || '',
      isDefault ? 1 : 0,
      now
    ]);
    return res.lastID;
  }

  async getSavedAddresses() {
    return this.all('SELECT * FROM addresses ORDER BY is_default DESC, id DESC');
  }

  async getAddress(id) {
    return this.get('SELECT * FROM addresses WHERE id = ?', [id]);
  }

  async getDefaultAddress() {
    return this.get('SELECT * FROM addresses WHERE is_default = 1 ORDER BY id DESC LIMIT 1');
  }

  async setDefaultAddress(id) {
    await this.run('UPDATE addresses SET is_default = 0');
    return this.run('UPDATE addresses SET is_default = 1 WHERE id = ?', [id]);
  }

  // ═══════════════════════════════════════════════════════════════════════════
  // SYSTEM HEARTBEAT & CRASH RECOVERY
  // ═══════════════════════════════════════════════════════════════════════════
  async recordHeartbeat(pidOrStatus = 'running', statusOrError = 'running', error = null) {
    let pid = process.pid;
    let status = 'running';
    let err = '';

    if (typeof pidOrStatus === 'number') {
      pid = pidOrStatus;
      status = typeof statusOrError === 'string' ? statusOrError : 'running';
      err = error || '';
    } else if (typeof pidOrStatus === 'string') {
      status = pidOrStatus;
      err = typeof statusOrError === 'string' && statusOrError !== 'running' ? statusOrError : (error || '');
    }

    const now = Math.floor(Date.now() / 1000);
    return this.run(`
      INSERT OR REPLACE INTO system_heartbeat (id, last_heartbeat_at, bot_pid, status, last_error)
      VALUES (1, ?, ?, ?, ?)
    `, [now, pid, status, err]);
  }

  async checkLastHeartbeat() {
    const hb = await this.get('SELECT * FROM system_heartbeat WHERE id = 1');
    if (!hb || !hb.last_heartbeat_at) {
      return { crashed: false, downtimeMinutes: 0 };
    }
    const now = Math.floor(Date.now() / 1000);
    const diffSec = now - hb.last_heartbeat_at;
    const downtimeMinutes = Math.round(diffSec / 60);
    const crashed = hb.status !== 'clean_stop' && diffSec > 90;
    const lastHeartbeatStr = new Date(hb.last_heartbeat_at * 1000).toLocaleString('en-IN', { timeZone: 'Asia/Kolkata' });
    return {
      crashed,
      downtimeMinutes,
      lastHeartbeatAt: hb.last_heartbeat_at,
      lastHeartbeatStr,
      lastPid: hb.bot_pid,
      lastStatus: hb.status,
      lastError: hb.last_error
    };
  }

  // ═══════════════════════════════════════════════════════════════════════════
  // FAILURE SPIKE & ACCOUNT POOL TELEMETRY
  // ═══════════════════════════════════════════════════════════════════════════
  async getFailureRateLastHour() {
    const oneHourAgo = Math.floor(Date.now() / 1000) - 3600;
    const totalRow = await this.get('SELECT COUNT(*) as total FROM tasks WHERE created_at >= ?', [oneHourAgo]);
    const failedRow = await this.get('SELECT COUNT(*) as failed FROM tasks WHERE created_at >= ? AND status IN ("failed", "cancelled")', [oneHourAgo]);
    const total = totalRow ? totalRow.total : 0;
    const failed = failedRow ? failedRow.failed : 0;
    const rate = total > 0 ? (failed / total) * 100 : 0.0;
    return { total, failed, rate };
  }

  // ═══════════════════════════════════════════════════════════════════════════
  // USER MANAGEMENT
  // ═══════════════════════════════════════════════════════════════════════════
  async getOrCreateUser(telegramId, username = '', referrerId = 0) {
    return this.mutex.dispatch(async () => {
      const now = Math.floor(Date.now() / 1000);
      let user = await this.get('SELECT * FROM users WHERE telegram_id = ?', [telegramId]);
      if (!user) {
        // Prevent self-referral
        const validRef = (referrerId && referrerId !== telegramId) ? referrerId : 0;
        await this.run(
          'INSERT OR IGNORE INTO users (telegram_id, username, wallet_balance, total_tasks_done, failed_payment_count, is_blocked, referred_by, created_at) VALUES (?, ?, 0.0, 0, 0, 0, ?, ?)',
          [telegramId, username, validRef, now]
        );
        user = await this.get('SELECT * FROM users WHERE telegram_id = ?', [telegramId]);
      } else if (username && user.username !== username) {
        await this.run('UPDATE users SET username = ? WHERE telegram_id = ?', [username, telegramId]);
        user.username = username;
      }
      return user;
    });
  }

  async getUser(telegramId) {
    return this.get('SELECT * FROM users WHERE telegram_id = ?', [telegramId]);
  }

  async setUserBlockStatus(telegramId, isBlocked) {
    return this.run('UPDATE users SET is_blocked = ? WHERE telegram_id = ?', [isBlocked ? 1 : 0, telegramId]);
  }

  async resetUserFailedLimit(telegramId) {
    return this.run('UPDATE users SET failed_payment_count = 0 WHERE telegram_id = ?', [telegramId]);
  }

  // ═══════════════════════════════════════════════════════════════════════════
  // CAMPAIGN MANAGEMENT
  // ═══════════════════════════════════════════════════════════════════════════
  async createCampaign({ productUrl, productId, addressJson, bonusPayout, maxQrAmount, totalTarget }) {
    const now = Math.floor(Date.now() / 1000);
    const res = await this.run(
      'INSERT INTO campaigns (product_url, product_id, address_json, bonus_payout, max_qr_amount, status, total_target, created_at) VALUES (?, ?, ?, ?, ?, "active", ?, ?)',
      [
        productUrl || '',
        productId || '',
        typeof addressJson === 'object' ? JSON.stringify(addressJson) : (addressJson || '{}'),
        bonusPayout || config.DEFAULTS.BONUS_PAYOUT,
        maxQrAmount || config.DEFAULTS.MAX_QR_AMOUNT,
        totalTarget || 0,
        now
      ]
    );
    return res.lastID;
  }

  async getActiveCampaign() {
    return this.get('SELECT * FROM campaigns WHERE status = "active" ORDER BY id DESC LIMIT 1');
  }

  async getCampaign(id) {
    return this.get('SELECT * FROM campaigns WHERE id = ?', [id]);
  }

  async setCampaignStatus(id, status) {
    return this.run('UPDATE campaigns SET status = ? WHERE id = ?', [status, id]);
  }

  // ═══════════════════════════════════════════════════════════════════════════
  // ACCOUNT POOL & COOLDOWN QUARANTINE ENGINE
  // ═══════════════════════════════════════════════════════════════════════════
  async addAccountsBatch(accounts, campaignId = null) {
    let added = 0;
    let skipped = 0;
    for (const acc of accounts) {
      try {
        const parsed = typeof acc === 'string' ? JSON.parse(acc) : acc;
        const phone = parsed?.phone || parsed?.mobile;
        if (!phone || typeof parsed !== 'object' || parsed === null) { skipped++; continue; }
        const sessionJson = typeof acc === 'string' ? acc.trim() : JSON.stringify(parsed);
        if (!sessionJson.startsWith('{')) { skipped++; continue; }
        await this.run(
          'INSERT OR IGNORE INTO accounts (phone, session_json, campaign_id, status, locked_at, cooldown_until) VALUES (?, ?, ?, "available", 0, 0)',
          [String(phone), sessionJson, campaignId]
        );
        added++;
      } catch (e) {
        skipped++;
      }
    }
    return { added, skipped };
  }

  async getAccountStats() {
    const rows = await this.all(`
      SELECT status, COUNT(*) as count 
      FROM accounts 
      GROUP BY status
    `);
    const stats = { available: 0, locked: 0, quarantine: 0, used: 0, failed: 0, total: 0 };
    for (const r of rows) {
      stats[r.status] = r.count;
      stats.total += r.count;
    }
    return stats;
  }

  // Recycles accounts whose 45-minute FOD hold quarantine has expired
  async recycleQuarantineAccounts() {
    const now = Math.floor(Date.now() / 1000);
    const res = await this.run(
      'UPDATE accounts SET status = "available", cooldown_until = 0, locked_at = 0 WHERE status = "quarantine" AND cooldown_until <= ?',
      [now]
    );
    return res.changes;
  }

  // Quarantine an account for specified minutes (default 45). `reason` is
  // recorded so infra-quarantines can later be released selectively (fix 6).
  async quarantineAccount(accountId, minutes = config.DEFAULTS.COOLDOWN_MINUTES, reason = null) {
    const cooldownUntil = Math.floor(Date.now() / 1000) + (minutes * 60);
    return this.run(
      'UPDATE accounts SET status = "quarantine", cooldown_until = ?, locked_at = 0, quarantine_reason = ? WHERE id = ?',
      [cooldownUntil, reason, accountId]
    );
  }

  // Update session tokens (fresh xo/ox) while preserving canonical mobile/user_id keys
  async updateAccountSession(accountId, sessionJson) {
    let normalized = sessionJson;
    try {
      const obj = typeof sessionJson === 'string' ? JSON.parse(sessionJson) : sessionJson;
      if (obj && typeof obj === 'object') {
        const base = (obj.raw && typeof obj.raw === 'object') ? { ...obj.raw } : { ...obj };
        delete base.raw;
        const mobile = obj.mobile || obj.phone || obj.d10 || base.mobile || base.phone;
        const userId = obj.user_id || obj.uid || base.user_id || base.uid;
        if (mobile) base.mobile = String(mobile);
        if (userId) base.user_id = userId;
        if (obj.xo) base.xo = obj.xo;
        if (obj.ox) base.ox = obj.ox;
        if (obj.ids && !base.identity) base.identity = obj.ids;
        normalized = JSON.stringify(base);
      }
    } catch (_) {}
    const raw = typeof normalized === 'string' ? normalized : JSON.stringify(normalized);
    return this.run('UPDATE accounts SET session_json = ? WHERE id = ?', [raw, accountId]);
  }

  // ═══════════════════════════════════════════════════════════════════════════
  // ATOMIC TASK CLAIMING & EXECUTION
  // ═══════════════════════════════════════════════════════════════════════════
  async claimTaskForUser(userId, username = '') {
    return this.withTransaction(async () => {
      const now = Math.floor(Date.now() / 1000);
      const failedLimit = parseInt(await this.getSetting('failed_limit', config.DEFAULTS.FAILED_PAYMENT_LIMIT), 10);

      // 1. Verify User Eligibility
      let user = await this.get('SELECT * FROM users WHERE telegram_id = ?', [userId]);
      if (!user) {
        await this.run(
          'INSERT OR IGNORE INTO users (telegram_id, username, wallet_balance, total_tasks_done, failed_payment_count, is_blocked, referred_by, created_at) VALUES (?, ?, 0.0, 0, 0, 0, 0, ?)',
          [userId, username, now]
        );
        user = await this.get('SELECT * FROM users WHERE telegram_id = ?', [userId]);
      } else {
        if (user.is_blocked) {
          return { success: false, reason: 'USER_BLOCKED', message: 'Aapka account admin dwara block kiya gaya hai.' };
        }
        if (user.failed_payment_count >= failedLimit) {
          return { 
            success: false, 
            reason: 'FAILED_LIMIT_EXCEEDED', 
            message: `Aapne consecutive unpaid limit (${failedLimit}) reach kar li hai. Support se contact karein.` 
          };
        }
      }

      // 2. Check for active pending task
      const activeTask = await this.get(
        'SELECT * FROM tasks WHERE user_id = ? AND status = "pending" AND expires_at > ?',
        [userId, now]
      );
      if (activeTask) {
        return {
          success: false,
          reason: 'EXISTING_PENDING_TASK',
          task: activeTask,
          message: 'Aapka pehle se ek active task pending hai! Pehle use complete karein ya cancel karein.'
        };
      }

      // 3. Find Active Campaign
      const campaign = await this.getActiveCampaign();
      if (!campaign) {
        return { success: false, reason: 'NO_ACTIVE_CAMPAIGN', message: 'Filhal koi active campaign available nahi hai.' };
      }

      // 4. Atomically select and lock an available account with valid JSON session
      // Must not be in quarantine and cooldown must be passed
      const account = await this.get(
        "SELECT * FROM accounts WHERE status = 'available' AND cooldown_until <= ? AND substr(trim(session_json), 1, 1) = '{' ORDER BY id ASC LIMIT 1",
        [now]
      );

      if (!account) {
        return { success: false, reason: 'NO_ACCOUNTS_AVAILABLE', message: 'Filhal task pool me koi account free nahi hai. Kripya thodi der baad try karein!' };
      }

      // Lock account immediately
      await this.run('UPDATE accounts SET status = "locked", locked_at = ? WHERE id = ?', [now, account.id]);

      // Create Task Record
      const taskId = 'TASK_' + Date.now() + '_' + Math.floor(Math.random() * 10000);
      const expiresAt = now + config.DEFAULTS.TASK_EXPIRY_SECONDS;

      await this.run(
        'INSERT INTO tasks (task_id, user_id, account_id, campaign_id, qr_amount, bonus, status, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, "pending", ?, ?)',
        [taskId, userId, account.id, campaign.id, 0.0, campaign.bonus_payout, now, expiresAt]
      );

      const task = await this.get('SELECT * FROM tasks WHERE task_id = ?', [taskId]);

      return {
        success: true,
        task,
        account,
        campaign
      };
    });
  }

  // Update Task with Preorder / Juspay Details & Forensic Audit Trail
  async updateTaskPreorder(taskId, {
    orderId,
    juspayOrderId,
    clientAuthToken,
    upiIntentUrl,
    qrAmount,
    cartSession = null,
    orderRef = null,
    accountPhone = null,
    cartPreparedAt = null,
    taskClaimedAt = null
  }) {
    return this.run(`
      UPDATE tasks SET 
        order_id = ?, 
        juspay_order_id = ?, 
        client_auth_token = ?, 
        upi_intent_url = ?, 
        qr_amount = ?, 
        cart_session = ?,
        order_ref = COALESCE(?, order_ref),
        account_phone = COALESCE(?, account_phone),
        cart_prepared_at = COALESCE(?, cart_prepared_at),
        task_claimed_at = COALESCE(?, task_claimed_at)
      WHERE task_id = ?
    `, [
      orderId,
      juspayOrderId,
      clientAuthToken,
      upiIntentUrl,
      qrAmount,
      cartSession,
      orderRef,
      accountPhone,
      cartPreparedAt,
      taskClaimedAt,
      taskId
    ]);
  }

  // Forensic Audit Lookup by Order Ref, Meesho Order ID, Task ID, or Phone
  async getOrderAudit(ref) {
    if (!ref) return null;
    const q = String(ref).trim();
    return this.get(`
      SELECT 
        t.*,
        u.username,
        u.wallet_balance as user_balance,
        u.total_tasks_done,
        a.phone as account_phone_current,
        a.status as account_status,
        c.product_id,
        c.bonus_payout as campaign_bonus
      FROM tasks t
      LEFT JOIN users u ON t.user_id = u.telegram_id
      LEFT JOIN accounts a ON t.account_id = a.id
      LEFT JOIN campaigns c ON t.campaign_id = c.id
      WHERE t.order_ref = ? 
         OR t.order_id = ? 
         OR t.task_id = ? 
         OR t.juspay_order_id = ?
         OR t.account_phone = ?
      ORDER BY t.created_at DESC
      LIMIT 1
    `, [q, q, q, q, q]);
  }

  // ═══════════════════════════════════════════════════════════════════════════
  // ATOMIC TASK COMPLETION & DOUBLE-ENTRY LEDGER RECONCILIATION
  // ═══════════════════════════════════════════════════════════════════════════
  async completeTaskAndCredit(taskId, confirmedOrderNum, utr = null, paidAmount = null, juspayTxnId = null) {
    return this.withTransaction(async () => {
      const now = Math.floor(Date.now() / 1000);
      const referralReward = parseFloat(await this.getSetting('referral_reward', config.DEFAULTS.REFERRAL_REWARD));

      // 1. Fetch Task with Row-Lock
      const task = await this.get('SELECT * FROM tasks WHERE task_id = ?', [taskId]);
      if (!task) {
        return { success: false, reason: 'TASK_NOT_FOUND', message: 'No pending payment found.' };
      }

      // 2. Strict Anti-Double Spend Guard:
      // If task is already ordered/refunded/cancelled, reject duplicate calls
      if (task.status !== 'pending' && task.status !== 'paid') {
        return { 
          success: false, 
          reason: 'ALREADY_PROCESSED', 
          message: `Yeh task pehle hi verify ho chuka hai (Status: ${task.status}). Zero double-credit.` 
        };
      }

      const cleanUtr = utr ? String(utr).trim() : null;
      if (cleanUtr) {
        const dupUtr = await this.get(
          'SELECT task_id, user_id FROM tasks WHERE utr = ? AND task_id != ?',
          [cleanUtr, taskId]
        );
        if (dupUtr) {
          return {
            success: false,
            reason: 'DUPLICATE_UTR',
            existingTaskId: dupUtr.task_id,
            message: `Duplicate UTR detected (${cleanUtr} already used on task ${dupUtr.task_id}).`
          };
        }
      }

      const userId = task.user_id;
      const accountId = task.account_id;
      const principal = parseFloat(task.qr_amount) || 0.0;
      const bonus = parseFloat(task.bonus) || 0.0;
      const totalUserCredit = principal + bonus;

      // Defense-in-depth: validate paid amount if provided
      if (paidAmount !== null && paidAmount !== undefined) {
        const paidNum = parseFloat(paidAmount);
        if (Number.isNaN(paidNum) || Math.abs(paidNum - principal) > 0.01) {
          return {
            success: false,
            reason: 'AMOUNT_MISMATCH',
            expectedAmount: principal,
            paidAmount: paidNum,
            message: `Paid amount ₹${paidNum} does not match expected ₹${principal}.`
          };
        }
      }

      // 3. Mark Task as Ordered (with UTR & Paid Amount)
      await this.run(
        'UPDATE tasks SET status = "ordered", order_id = ?, utr = COALESCE(?, utr), paid_amount = COALESCE(?, paid_amount), juspay_txn_id = COALESCE(?, juspay_txn_id), paid_at = ?, placed_at = ? WHERE task_id = ?',
        [confirmedOrderNum || task.order_id, cleanUtr, paidAmount !== null && paidAmount !== undefined ? parseFloat(paidAmount) : null, juspayTxnId ? String(juspayTxnId) : null, now, now, taskId]
      );

      // 4. Mark Account as Used
      await this.run('UPDATE accounts SET status = "used", locked_at = 0 WHERE id = ?', [accountId]);

      // 5. Atomic Wallet & Double-Entry Ledger Credit for User
      const user = await this.get('SELECT * FROM users WHERE telegram_id = ?', [userId]);
      const currentBal = parseFloat(user.wallet_balance) || 0.0;

      // Ledger Entry 1: Principal Return
      const balAfterPrincipal = currentBal + principal;
      await this.run(
        'INSERT INTO ledger (user_id, entry_type, amount, balance_after, reference_id, created_at) VALUES (?, "CREDIT_TASK_PRINCIPAL", ?, ?, ?, ?)',
        [userId, principal, balAfterPrincipal, taskId, now]
      );

      // Ledger Entry 2: Task Incentive Bonus
      const balAfterBonus = balAfterPrincipal + bonus;
      await this.run(
        'INSERT INTO ledger (user_id, entry_type, amount, balance_after, reference_id, created_at) VALUES (?, "CREDIT_TASK_BONUS", ?, ?, ?, ?)',
        [userId, bonus, balAfterBonus, taskId, now]
      );

      // Update User Record: Increment wallet, increment task count, reset failed counter
      await this.run(
        'UPDATE users SET wallet_balance = ?, total_tasks_done = total_tasks_done + 1, failed_payment_count = 0 WHERE telegram_id = ?',
        [balAfterBonus, userId]
      );

      // 6. Referral Credit (if user was referred by someone)
      let referrerCredited = false;
      let referrerId = user.referred_by;
      if (referrerId && referrerId > 0 && referrerId !== userId) {
        const referrer = await this.get('SELECT * FROM users WHERE telegram_id = ?', [referrerId]);
        if (referrer) {
          const refBal = parseFloat(referrer.wallet_balance) || 0.0;
          const refBalAfter = refBal + referralReward;

          await this.run(
            'INSERT INTO ledger (user_id, entry_type, amount, balance_after, reference_id, created_at) VALUES (?, "CREDIT_REFERRAL", ?, ?, ?, ?)',
            [referrerId, referralReward, refBalAfter, taskId, now]
          );

          await this.run(
            'UPDATE users SET wallet_balance = ? WHERE telegram_id = ?',
            [refBalAfter, referrerId]
          );
          referrerCredited = true;
        }
      }

      return {
        success: true,
        taskId,
        userId,
        principal,
        bonus,
        totalUserCredit,
        newBalance: balAfterBonus,
        referrerId: referrerCredited ? referrerId : null,
        referralReward: referrerCredited ? referralReward : 0.0
      };
    });
  }

  // Cancel or Fail Task with 45-Min Cooldown Quarantine
  async failOrCancelTask(taskId, reason = 'USER_CANCELLED') {
    return this.withTransaction(async () => {
      const task = await this.get('SELECT * FROM tasks WHERE task_id = ?', [taskId]);
      if (!task) return { success: false, reason: 'NOT_FOUND' };
      if (task.status !== 'pending') return { success: false, reason: 'NOT_PENDING' };

      // Update Task
      const newStatus = reason === 'USER_CANCELLED' ? 'cancelled' : 'failed';
      await this.run('UPDATE tasks SET status = ?, failure_reason = ? WHERE task_id = ?', [newStatus, reason, taskId]);

      // Move Account to 45-min Quarantine Cooldown (reason recorded for
      // selective infra release; infra failures are released, not quarantined,
      // by the callers that know the failure is infra-side)
      await this.quarantineAccount(task.account_id, config.DEFAULTS.COOLDOWN_MINUTES, reason);

      // Increment user failed counter if payment failed
      if (newStatus === 'failed') {
        await this.run('UPDATE users SET failed_payment_count = failed_payment_count + 1 WHERE telegram_id = ?', [task.user_id]);
      }

      return { success: true, quarantinedAccountId: task.account_id };
    });
  }

  // Admin Manual Refund (e.g. User paid on Juspay but order failed on Meesho)
  async manualRefundTask(taskId, adminId = 0) {
    return this.withTransaction(async () => {
      const task = await this.get('SELECT * FROM tasks WHERE task_id = ?', [taskId]);
      if (!task) return { success: false, reason: 'TASK_NOT_FOUND', message: 'Task not found' };
      if (task.status === 'refunded') return { success: false, reason: 'ALREADY_REFUNDED', message: 'Task is already refunded' };
      if (task.status === 'ordered') {
        return {
          success: false,
          reason: 'ALREADY_ORDERED',
          message: 'Task is already ordered & credited! Cannot refund an ordered task.'
        };
      }
      if (task.status === 'cancelled') {
        return { success: false, reason: 'TASK_CANCELLED', message: 'Cancelled task cannot be refunded.' };
      }

      // Guard against duplicate principal credit in ledger
      const existingLedger = await this.all(
        'SELECT entry_type, user_id, amount FROM ledger WHERE reference_id = ?',
        [taskId]
      );
      const hasPrincipalCredit = existingLedger.some(e => e.entry_type === 'CREDIT_TASK_PRINCIPAL');
      if (hasPrincipalCredit) {
        return {
          success: false,
          reason: 'ALREADY_CREDITED',
          message: 'Principal has already been credited in ledger for this task.'
        };
      }

      const user = await this.get('SELECT * FROM users WHERE telegram_id = ?', [task.user_id]);
      if (!user) return { success: false, reason: 'USER_NOT_FOUND', message: 'User not found' };

      const refundAmount = parseFloat(task.qr_amount) || 0.0;
      if (refundAmount <= 0) {
        return { success: false, reason: 'INVALID_AMOUNT', message: 'Task has no valid paid QR amount to refund.' };
      }

      const now = Math.floor(Date.now() / 1000);
      let currentBal = parseFloat(user.wallet_balance) || 0.0;

      // Reverse any bonus or referral credits tied to this task if present
      for (const entry of existingLedger) {
        const amt = parseFloat(entry.amount) || 0.0;
        if (amt <= 0) continue;
        if (entry.entry_type === 'CREDIT_TASK_BONUS') {
          currentBal = Math.max(0, currentBal - amt);
          await this.run(
            'INSERT INTO ledger (user_id, entry_type, amount, balance_after, reference_id, created_at) VALUES (?, "DEBIT_BONUS_REVERSAL", ?, ?, ?, ?)',
            [entry.user_id, amt, currentBal, `REV_BONUS_${taskId}`, now]
          );
        } else if (entry.entry_type === 'CREDIT_REFERRAL') {
          const refUser = await this.get('SELECT wallet_balance FROM users WHERE telegram_id = ?', [entry.user_id]);
          if (refUser) {
            const refBal = Math.max(0, (parseFloat(refUser.wallet_balance) || 0.0) - amt);
            await this.run('UPDATE users SET wallet_balance = ? WHERE telegram_id = ?', [refBal, entry.user_id]);
            await this.run(
              'INSERT INTO ledger (user_id, entry_type, amount, balance_after, reference_id, created_at) VALUES (?, "DEBIT_REFERRAL_REVERSAL", ?, ?, ?, ?)',
              [entry.user_id, amt, refBal, `REV_REF_${taskId}`, now]
            );
          }
        }
      }

      const newBal = currentBal + refundAmount;
      await this.run('UPDATE users SET wallet_balance = ? WHERE telegram_id = ?', [newBal, task.user_id]);
      await this.run(
        'INSERT INTO ledger (user_id, entry_type, amount, balance_after, reference_id, created_at) VALUES (?, "CREDIT_TASK_REFUND", ?, ?, ?, ?)',
        [task.user_id, refundAmount, newBal, `REFUND_${taskId}`, now]
      );
      await this.run(
        'UPDATE tasks SET status = "refunded", refunded_at = ?, failure_reason = COALESCE(failure_reason, "ADMIN_MANUAL_REFUND") WHERE task_id = ?',
        [now, taskId]
      );

      return {
        success: true,
        taskId,
        userId: task.user_id,
        refundAmount,
        newBalance: newBal
      };
    });
  }

  // ═══════════════════════════════════════════════════════════════════════════
  // WITHDRAWALS & PAYOUT ENGINE
  // ═══════════════════════════════════════════════════════════════════════════
  async requestWithdrawal(userId, amount, method, payoutDetails) {
    return this.withTransaction(async () => {
      const now = Math.floor(Date.now() / 1000);
      const numAmount = parseFloat(amount);

      // Check min threshold
      const minWd = parseFloat(await this.getSetting('min_withdrawal', config.DEFAULTS.MIN_WITHDRAWAL));
      if (numAmount < minWd) {
        return { success: false, reason: 'BELOW_MINIMUM', message: `Minimum withdrawal amount ₹${minWd} hai.` };
      }

      // Check method active
      const upiOn = (await this.getSetting('upi_enabled', '1')) === '1';
      const bankOn = (await this.getSetting('bank_enabled', '1')) === '1';

      if (method === 'upi' && !upiOn) {
        return { success: false, reason: 'METHOD_DISABLED', message: 'UPI withdrawal filhal admin dwara band hai.' };
      }
      if (method === 'bank' && !bankOn) {
        return { success: false, reason: 'METHOD_DISABLED', message: 'Bank withdrawal filhal admin dwara band hai.' };
      }

      // Verify User Balance
      const user = await this.get('SELECT * FROM users WHERE telegram_id = ?', [userId]);
      if (!user || user.wallet_balance < numAmount) {
        return { success: false, reason: 'INSUFFICIENT_FUNDS', message: 'Aapke wallet me paryapt balance nahi hai.' };
      }

      // Debit Wallet Atomically
      const currentBal = parseFloat(user.wallet_balance);
      const balAfter = currentBal - numAmount;

      await this.run('UPDATE users SET wallet_balance = ? WHERE telegram_id = ?', [balAfter, userId]);

      // Insert Withdrawal Record
      const res = await this.run(
        'INSERT INTO withdrawals (user_id, amount, method, payout_details, status, created_at) VALUES (?, ?, ?, ?, "pending", ?)',
        [userId, numAmount, method, payoutDetails, now]
      );
      const withdrawalId = res.lastID;

      // Record Debit in Ledger
      await this.run(
        'INSERT INTO ledger (user_id, entry_type, amount, balance_after, reference_id, created_at) VALUES (?, "DEBIT_WITHDRAWAL", ?, ?, ?, ?)',
        [userId, numAmount, balAfter, `WD_${withdrawalId}`, now]
      );

      return {
        success: true,
        withdrawalId,
        userId,
        amount: numAmount,
        method,
        payoutDetails,
        newBalance: balAfter
      };
    });
  }

  async setWithdrawalChannelMsgId(withdrawalId, msgId) {
    return this.run('UPDATE withdrawals SET channel_msg_id = ? WHERE id = ?', [msgId, withdrawalId]);
  }

  async approveWithdrawal(withdrawalId) {
    return this.withTransaction(async () => {
      const now = Math.floor(Date.now() / 1000);
      const wd = await this.get('SELECT * FROM withdrawals WHERE id = ?', [withdrawalId]);
      if (!wd) return { success: false, reason: 'NOT_FOUND' };
      if (wd.status !== 'pending') return { success: false, reason: 'ALREADY_PROCESSED' };

      const upd = await this.run(
        'UPDATE withdrawals SET status = "approved", processed_at = ? WHERE id = ? AND status = "pending"',
        [now, withdrawalId]
      );
      if (upd.changes !== 1) return { success: false, reason: 'ALREADY_PROCESSED' };
      return { success: true, withdrawal: { ...wd, status: 'approved', processed_at: now } };
    });
  }

  async rejectWithdrawal(withdrawalId, reason = 'Admin Rejected') {
    return this.withTransaction(async () => {
      const now = Math.floor(Date.now() / 1000);
      const wd = await this.get('SELECT * FROM withdrawals WHERE id = ?', [withdrawalId]);
      if (!wd) return { success: false, reason: 'NOT_FOUND' };
      if (wd.status !== 'pending') return { success: false, reason: 'ALREADY_PROCESSED' };

      // Atomically mark rejected
      const upd = await this.run(
        'UPDATE withdrawals SET status = "rejected", processed_at = ? WHERE id = ? AND status = "pending"',
        [now, withdrawalId]
      );
      if (upd.changes !== 1) return { success: false, reason: 'ALREADY_PROCESSED' };

      // Refund User Wallet
      const user = await this.get('SELECT * FROM users WHERE telegram_id = ?', [wd.user_id]);
      const currentBal = parseFloat(user.wallet_balance) || 0.0;
      const balAfter = currentBal + parseFloat(wd.amount);

      await this.run('UPDATE users SET wallet_balance = ? WHERE telegram_id = ?', [balAfter, wd.user_id]);

      // Write Rollback Entry in Ledger
      await this.run(
        'INSERT INTO ledger (user_id, entry_type, amount, balance_after, reference_id, created_at) VALUES (?, "ROLLBACK_CREDIT", ?, ?, ?, ?)',
        [wd.user_id, wd.amount, balAfter, `WD_REJECT_${withdrawalId}`, now]
      );

      return { success: true, withdrawal: { ...wd, status: 'rejected', processed_at: now }, newBalance: balAfter };
    });
  }

  // ═══════════════════════════════════════════════════════════════════════════
  // DOUBLE-ENTRY AUDIT & RECONCILIATION ENGINE
  // ═══════════════════════════════════════════════════════════════════════════
  async auditLedgerIntegrity() {
    const users = await this.all('SELECT telegram_id, username, wallet_balance FROM users');
    let totalAudited = 0;
    let discrepancies = [];

    for (const u of users) {
      totalAudited++;
      const entries = await this.all('SELECT entry_type, amount FROM ledger WHERE user_id = ? ORDER BY id ASC', [u.telegram_id]);
      
      let computedBalance = 0.0;
      for (const e of entries) {
        if (
          e.entry_type === 'CREDIT_TASK_PRINCIPAL' ||
          e.entry_type === 'CREDIT_TASK_BONUS' ||
          e.entry_type === 'CREDIT_REFERRAL' ||
          e.entry_type === 'ROLLBACK_CREDIT' ||
          e.entry_type === 'CREDIT_TASK_REFUND'
        ) {
          computedBalance += parseFloat(e.amount);
        } else if (
          e.entry_type === 'DEBIT_WITHDRAWAL' ||
          e.entry_type === 'DEBIT_BONUS_REVERSAL' ||
          e.entry_type === 'DEBIT_REFERRAL_REVERSAL'
        ) {
          computedBalance -= parseFloat(e.amount);
        }
      }

      // Allow 0.001 floating point precision tolerance
      const diff = Math.abs(computedBalance - parseFloat(u.wallet_balance));
      if (diff > 0.01) {
        discrepancies.push({
          telegramId: u.telegram_id,
          username: u.username,
          walletBalance: u.wallet_balance,
          computedBalance: computedBalance,
          discrepancy: diff
        });
      }
    }

    return {
      auditedUsers: totalAudited,
      clean: discrepancies.length === 0,
      discrepancyCount: discrepancies.length,
      discrepancies
    };
  }

  // Close database cleanly
  close() {
    return new Promise((resolve, reject) => {
      if (!this.db) return resolve();
      this.db.close((err) => {
        if (err) return reject(err);
        resolve();
      });
    });
  }
}

module.exports = DatabaseEngine;
