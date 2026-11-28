// 16_kgf_prepaid_automation/index.js
const KgfPrepaidBot = require('./bot');
const config = require('./config');

async function main() {
  console.log('════════════════════════════════════════════════════════════════');
  console.log('🚀 INITIALIZING CASHBACHAT REWARDS AUTOMATION ENGINE');
  console.log('════════════════════════════════════════════════════════════════');

  const botInstance = new KgfPrepaidBot();
  await botInstance.db.init();

  const activeCamp = await botInstance.db.getActiveCampaign();
  if (!activeCamp) {
    console.warn('⚠️ No active campaign found. Use /admin -> New Campaign (with verified delivery address) to launch.');
  }

  const stats = await botInstance.db.getAccountStats();
  if (stats.total === 0) {
    console.warn('⚠️ Account pool is empty. Import verified accounts via scripts/import_accounts.js or /admin -> Pool Manager.');
  }
  console.log(`📊 Initial Accounts: Total: ${stats.total} (Available: ${stats.available}, Quarantine: ${stats.quarantine})`);

  // Launch Bot (supports degraded startup if proxy is unreachable)
  await botInstance.start();
}

if (require.main === module) {
  main().catch(err => {
    console.error('Fatal initialization error:', err);
    process.exit(1);
  });
}

module.exports = main;
