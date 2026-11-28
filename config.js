// 16_kgf_prepaid_automation/config.js
const path = require('path');
require('dotenv').config({ path: path.join(__dirname, '.env') });

const botToken = process.env.KGF_BOT_TOKEN || process.env.BOT_TOKEN;

// Strict Secret Enforcement: Refuse to start without BOT_TOKEN (Never hardcode fallback tokens)
if (!botToken || botToken.trim() === '' || botToken.includes('your_telegram_bot_token_here')) {
  console.error('\n🛑 FATAL CONFIG ERROR: BOT_TOKEN is missing or not configured in .env!');
  console.error('Per Security Rule Issue 3, the bot strictly refuses to start without a valid BOT_TOKEN in .env.\n');
  if (process.env.NODE_ENV !== 'test') {
    process.exit(1);
  }
}

const masterAdminId = parseInt(process.env.MASTER_ADMIN_ID || '0', 10);
if (!masterAdminId && process.env.NODE_ENV !== 'test') {
  console.warn('⚠️ WARNING: MASTER_ADMIN_ID is not configured in .env! Admin alerts and panel will be restricted.');
}

// Simulate second guard (P0 fix): SIMULATE_MODE only takes effect when the
// operator explicitly opts in with ALLOW_SIMULATE=true AND the database is NOT
// the production-named DB (kgf_prepaid.db). A single wrong deploy flag can no
// longer silently fake CHARGED payments against the live pool.
const simulateRequested = process.env.SIMULATE_MODE === 'true';
const allowSimulate = process.env.ALLOW_SIMULATE === 'true';
const dbPathForGuard = process.env.DB_PATH
  ? (require('path').isAbsolute(process.env.DB_PATH) ? process.env.DB_PATH : require('path').resolve(__dirname, process.env.DB_PATH))
  : require('path').join(__dirname, 'kgf_prepaid.db');
const isProductionDb = require('path').basename(dbPathForGuard) === 'kgf_prepaid.db';
const simulateMode = simulateRequested && allowSimulate && !isProductionDb;
if (simulateRequested && !allowSimulate) {
  console.error('\n🛑 SIMULATE_MODE=true was requested but ALLOW_SIMULATE=true is NOT set — simulate mode REFUSED. Running in LIVE mode.\n');
}
if (simulateRequested && allowSimulate && isProductionDb) {
  console.error('\n🛑 FATAL: SIMULATE_MODE requested against production database (kgf_prepaid.db). Refusing to start. Use a temp/test DB (DB_PATH) for simulated runs.\n');
  if (process.env.NODE_ENV !== 'test') {
    process.exit(1);
  }
}
// Loud warning if simulate mode is enabled
if (simulateMode) {
  console.warn('\n⚠️⚠️⚠️ WARNING: SIMULATE_MODE IS ON! REAL PAYMENTS AND MEESHO ORDERS ARE BYPASSED! ⚠️⚠️⚠️\n');
}

module.exports = {
  // Telegram Bot Credentials (strictly from .env)
  BOT_TOKEN: botToken || '',
  BOT_NAME: process.env.BOT_NAME || 'CashBachat',
  BOT_USERNAME: process.env.BOT_USERNAME || 'CashBachatBot',
  ORDER_PREFIX: process.env.ORDER_PREFIX || 'CB-ORD-',
  
  // Master Admin Telegram ID
  MASTER_ADMIN_ID: masterAdminId,
  
  // 3-Channel Segregated Hub
  CHANNELS: {
    WITHDRAWALS: process.env.CHANNEL_WITHDRAWALS || null,   // Channel 1: Payout Approvals
    ORDERS: process.env.CHANNEL_ORDERS || null,             // Channel 2: Live Verified Orders
    SYSTEM_LOGS: process.env.CHANNEL_SYSTEM_LOGS || null    // Channel 3: Quarantine & Telemetry
  },

  // Mandatory Gatekeeper Channel (Username without @ or ID)
  GATEKEEPER_CHANNEL: process.env.GATEKEEPER_CHANNEL || '',

  // Indian Residential Proxy (Loaded strictly from .env)
  PROXY_URL: process.env.PROXY_URL || '',

  // Execution Mode (Defaults strictly to false in production)
  SIMULATE_MODE: simulateMode,
  ALLOW_SIMULATE: allowSimulate,
  SIMULATE_REQUESTED: simulateRequested,

  // System Engine Defaults
  DEFAULTS: {
    BONUS_PAYOUT: 5.0,        // ₹5 default task bonus
    MAX_QR_AMOUNT: 45.0,      // ₹45 ceiling threshold
    REFERRAL_REWARD: 2.0,     // ₹2 per completed task
    MIN_WITHDRAWAL: 30.0,     // ₹30 min withdrawal
    FAILED_PAYMENT_LIMIT: 3,  // 3 consecutive unpaid tasks trigger block
    TASK_EXPIRY_SECONDS: 600, // 10 minutes to pay QR
    COOLDOWN_MINUTES: 45,     // 45-minute FOD hold quarantine
    UPI_ENABLED: true,
    BANK_ENABLED: true
  },

  // Network & API Endpoints
  MEESHO_HOST: 'prod.meeshoapi.com',
  JUSPAY: {
    MID: 'meesho',
    TXN_URL: 'https://public.releases.juspay.in/wapi/txns',
    STATUS_URL: 'https://api.juspay.in/order/payment-status'
  },

  // Database Path (Strictly resolved relative to project root)
  DB_PATH: process.env.DB_PATH 
    ? (path.isAbsolute(process.env.DB_PATH) ? process.env.DB_PATH : path.resolve(__dirname, process.env.DB_PATH))
    : path.join(__dirname, 'kgf_prepaid.db')
};
