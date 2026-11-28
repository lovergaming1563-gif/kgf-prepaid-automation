// 16_kgf_prepaid_automation/scripts/package_clean.js
// Builds a clean, secret-free source zip excluding .env, *.db*, node_modules, and logs.
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const projectDir = path.resolve(__dirname, '..');
const outZip = path.resolve(projectDir, '..', '16_kgf_prepaid_automation.zip');
const stageDir = path.resolve(projectDir, '..', '.clean_bundle_stage');
const stageProject = path.join(stageDir, '16_kgf_prepaid_automation');

const EXCLUDED_NAMES = new Set(['node_modules', '.env', '.git']);
const EXCLUDED_EXTS = ['.db', '.db-wal', '.db-shm', '.db.bak', '.log', '.zip'];

function shouldExclude(name) {
  if (EXCLUDED_NAMES.has(name)) return true;
  if (name.startsWith('.env.') && name !== '.env.example') return true;
  return EXCLUDED_EXTS.some(ext => name.endsWith(ext));
}

function copyClean(src, dst) {
  fs.mkdirSync(dst, { recursive: true });
  for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
    if (shouldExclude(entry.name)) continue;
    const s = path.join(src, entry.name);
    const d = path.join(dst, entry.name);
    if (entry.isDirectory()) {
      copyClean(s, d);
    } else if (entry.isFile()) {
      fs.copyFileSync(s, d);
    }
  }
}

if (fs.existsSync(stageDir)) fs.rmSync(stageDir, { recursive: true, force: true });
if (fs.existsSync(outZip)) fs.unlinkSync(outZip);

copyClean(projectDir, stageProject);

if (process.platform === 'win32') {
  execFileSync('powershell', [
    '-NoProfile', '-Command',
    `Compress-Archive -Path '${stageProject}' -DestinationPath '${outZip}' -Force`
  ], { stdio: 'inherit' });
} else {
  execFileSync('zip', ['-r', outZip, '16_kgf_prepaid_automation'], { cwd: stageDir, stdio: 'inherit' });
}

fs.rmSync(stageDir, { recursive: true, force: true });
const sizeKb = (fs.statSync(outZip).size / 1024).toFixed(1);
console.log(`✅ Clean secret-free bundle created: ${outZip} (${sizeKb} KB)`);
