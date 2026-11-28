// 16_kgf_prepaid_automation/scripts/import_accounts.js
// v3.2: the accounts file MUST be passed as a CLI argument. The old hardcoded
// Windows fallback was removed — and the usage check runs BEFORE requiring
// '../database', so a no-arg run fails fast with usage even on a clean VPS
// where `npm install` has not run yet (no sqlite3 crash).
if (require.main === module && !process.argv[2]) {
  console.error('Usage: node scripts/import_accounts.js <path-to-accounts-file.txt>');
  process.exit(1);
}

const fs = require('fs');
const readline = require('readline');
const path = require('path');
const DatabaseEngine = require('../database');

async function importAccountsFile(filePath, campaignId = null) {
  const resolvedPath = path.resolve(filePath);
  if (!fs.existsSync(resolvedPath)) {
    console.error(`❌ File not found: ${resolvedPath}`);
    return { added: 0, skipped: 0 };
  }

  console.log(`\n📥 Reading accounts from: ${path.basename(resolvedPath)}...`);
  const db = new DatabaseEngine();
  await db.init();

  const fileStream = fs.createReadStream(resolvedPath);
  const rl = readline.createInterface({
    input: fileStream,
    crlfDelay: Infinity
  });

  const accounts = [];
  let lineNumber = 0;

  for await (const line of rl) {
    lineNumber++;
    const trimmed = line.trim();
    if (!trimmed) continue;

    try {
      const acc = JSON.parse(trimmed);
      const phone = acc.mobile || acc.phone;
      if (phone) {
        accounts.push({
          phone: String(phone),
          session_json: trimmed,
          campaign_id: campaignId
        });
      }
    } catch (e) {
      // Skip malformed lines
    }
  }

  console.log(`Parsed ${accounts.length} valid accounts from ${lineNumber} lines. Ingesting into SQLite WAL database in high-speed batches...`);

  const startTime = Date.now();
  let totalAdded = 0;
  let totalSkipped = 0;
  const batchSize = 500;

  for (let i = 0; i < accounts.length; i += batchSize) {
    const chunk = accounts.slice(i, i + batchSize);
    await new Promise((resolve, reject) => {
      db.db.serialize(() => {
        db.db.run('BEGIN TRANSACTION');
        const stmt = db.db.prepare('INSERT OR IGNORE INTO accounts (phone, session_json, campaign_id, status, locked_at, cooldown_until) VALUES (?, ?, ?, "available", 0, 0)');
        
        for (const item of chunk) {
          stmt.run(item.phone, item.session_json, item.campaign_id, function (err) {
            if (err) totalSkipped++;
            else if (this.changes > 0) totalAdded++;
            else totalSkipped++;
          });
        }

        stmt.finalize((err) => {
          if (err) return reject(err);
          db.db.run('COMMIT', (err) => {
            if (err) reject(err);
            else resolve();
          });
        });
      });
    });
  }

  const elapsedMs = Date.now() - startTime;
  console.log(`✅ Ingest complete in ${elapsedMs}ms! Total Added: ${totalAdded}, Skipped (duplicates): ${totalSkipped}`);

  const stats = await db.getAccountStats();
  console.log('📊 Current Live Pool Statistics:', stats);

  await db.close();
  return { added: totalAdded, skipped: totalSkipped, stats };
}

if (require.main === module) {
  const targetFile = process.argv[2];
  importAccountsFile(targetFile).catch(console.error);
}

module.exports = importAccountsFile;
