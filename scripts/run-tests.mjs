import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function walk(dir, out = []) {
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name === 'dist') continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(full, out);
    else if (/\.test\.(mjs|js)$/i.test(entry.name) && !entry.name.includes('.bak-')) {
      out.push(path.relative(root, full).split(path.sep).join('/'));
    }
  }
  return out;
}

const tests = [...walk(path.join(root, 'src')), ...walk(path.join(root, 'desktop'))].sort();
if (tests.length === 0) {
  console.error('No test files found.');
  process.exit(1);
}

let failed = 0;
for (const rel of tests) {
  const isDesktop = rel.startsWith('desktop/');
  const cwd = isDesktop ? path.join(root, 'desktop') : root;
  const target = isDesktop ? rel.slice('desktop/'.length) : rel;
  console.log(`\n=== ${rel} ===`);
  const result = spawnSync(process.execPath, [target], { cwd, stdio: 'inherit', env: process.env });
  if (result.error) {
    failed += 1;
    console.error(`FAILED (spawn): ${rel}: ${result.error.message}`);
  } else if (result.status !== 0) {
    failed += 1;
    console.error(`FAILED (exit ${result.status}): ${rel}`);
  }
}

console.log(`\n${tests.length - failed}/${tests.length} test files passed`);
process.exit(failed ? 1 : 0);
