// 16_kgf_prepaid_automation/tests/run_all.js
const runConcurrencyTest = require('./test_concurrency');
const runDoubleSpendTest = require('./test_double_spend');
const runQuarantineCooldownTest = require('./test_quarantine_cooldown');
const runMaxPriceCapTest = require('./test_max_price_cap');
const runLedgerIntegrityTest = require('./test_ledger_integrity');
const runWithdrawalFlowTest = require('./test_withdrawal_flow');
const runSecurityGuardsTest = require('./test_security_guards');
const runAdminAlertsTest = require('./test_admin_alerts');
const runLiveSystemAudit = require('./test_full_system_live');
const runAuditFixesTest = require('./test_audit_fixes');
const runV32DoubleTapTest = require('./test_v32_double_tap_guard');

async function runTestSuite() {
  console.log('════════════════════════════════════════════════════════════════');
  console.log('🧪 KGF PREPAID ORDER AUTOMATION — MASTER TEST RUNNER & AUDIT');
  console.log('════════════════════════════════════════════════════════════════');

  const suiteStart = Date.now();
  const results = [];

  const runSingle = async (name, type, fn) => {
    const t0 = Date.now();
    try {
      await fn();
      const elapsed = Date.now() - t0;
      results.push({ name, type, status: 'PASSED', elapsed });
    } catch (err) {
      const elapsed = Date.now() - t0;
      results.push({ name, type, status: 'FAILED', elapsed, error: err.message });
    }
  };

  // Section 1: Core Financial & Concurrency Unit / Simulated Tests
  await runSingle('1. Concurrency & Race Condition (50 Parallel Users)', 'UNIT / SIMULATED', runConcurrencyTest);
  await runSingle('2. Anti-Double Spending (10 Rapid "I Paid" Calls)', 'UNIT / SIMULATED', runDoubleSpendTest);
  await runSingle('3. 45-Min FOD Cooldown Quarantine Isolation', 'UNIT / SIMULATED', runQuarantineCooldownTest);
  await runSingle('4. Strict Maximum QR Price Cap Enforcement', 'UNIT / SIMULATED', runMaxPriceCapTest);
  await runSingle('5. Double-Entry Ledger Integrity (1,000 Micro-Txns)', 'UNIT / SIMULATED', runLedgerIntegrityTest);
  await runSingle('6. End-to-End Withdrawal Flow & Admin Settlement', 'UNIT / SIMULATED', runWithdrawalFlowTest);

  // Section 2: Audit Issue Fixes — Negative Path & Security Guards
  await runSingle('7. Negative Paths & Security Guards (6 Negative Guards)', 'UNIT / SIMULATED', runSecurityGuardsTest);

  // Section 3: Part B Real-Time Admin Alert Engine
  await runSingle('8. Real-Time Admin Alert System (7 Core Alert Behaviors)', 'UNIT / SIMULATED', runAdminAlertsTest);

  // Section 4: Live System End-to-End Pool Integration
  await runSingle('9. Full 9-Step Simulated Integration on 11,000 Pool', 'SIMULATED', runLiveSystemAudit);

  // Section 5: Audit Issue Fixes Verification (P0, P1, P2 & Proxy-Down Simulation)
  await runSingle('10. Audit Fixes (UTR, Amount, Refund, Proxy-Down, UI)', 'UNIT / SIMULATED', runAuditFixesTest);

  // Section 6: v3.2 Duplicate "I Paid" Behavioural Guard
  await runSingle('11. v3.2 Double-Tap Guard (Concurrent I Paid + pending_review + Import Path)', 'UNIT / SIMULATED', runV32DoubleTapTest);

  const totalTime = ((Date.now() - suiteStart) / 1000).toFixed(2);
  const passedCount = results.filter(r => r.status === 'PASSED').length;

  console.log('\n════════════════════════════════════════════════════════════════');
  console.log('📊 FINAL TEST AUDIT SCORECARD');
  console.log('════════════════════════════════════════════════════════════════');
  for (const r of results) {
    const icon = r.status === 'PASSED' ? '✅' : '❌';
    const tag = `[${r.type}]`.padEnd(19);
    console.log(`${icon} ${tag} ${r.name.padEnd(56)} [${r.status}] (${r.elapsed}ms)`);
    if (r.error) console.log(`   └─ Error: ${r.error}`);
  }
  console.log('────────────────────────────────────────────────────────────────');
  console.log(`🎯 OVERALL SCORE: ${passedCount} / ${results.length} PASSED (Pass Rate: ${((passedCount / results.length) * 100).toFixed(0)}%)`);
  console.log(`⏱️ Total Master Test Execution Time: ${totalTime}s`);
  console.log('════════════════════════════════════════════════════════════════');

  if (passedCount !== results.length) {
    process.exit(1);
  }
}

if (require.main === module) {
  runTestSuite();
}

module.exports = runTestSuite;
