import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { readWorkspaceFile } from './read.mjs';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-sidecar-read-'));
const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-sidecar-outside-'));

function write(rel, content) {
  const target = path.join(root, rel);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, content, 'utf8');
}

function expectCode(fn, code) {
  let caught = null;
  try { fn(); } catch (err) { caught = err; }
  assert.ok(caught, `expected ${code}`);
  assert.strictEqual(caught.code, code);
}

try {
  write('docs/plan.md', '第一段\n第二段\n第三段\n第四段');
  const full = readWorkspaceFile(root, 'docs/plan.md');
  assert.strictEqual(full.path, 'docs/plan.md');
  assert.strictEqual(full.total, '第一段\n第二段\n第三段\n第四段'.length);
  assert.strictEqual(full.offset, 0);
  assert.strictEqual(full.nextOffset, null);
  assert.strictEqual(full.truncated, false);

  const page1 = readWorkspaceFile(root, 'docs/plan.md', { offset: 0, maxChars: 6 });
  assert.strictEqual(page1.text, '第一段\n第二');
  assert.strictEqual(page1.nextOffset, 6);
  const page2 = readWorkspaceFile(root, 'docs/plan.md', { offset: page1.nextOffset, maxChars: 6 });
  assert.ok(page2.text.startsWith('段\n第三'));
  assert.strictEqual(page2.offset, 6);

  const tail = readWorkspaceFile(root, 'docs/plan.md', { offset: 9999 });
  assert.strictEqual(tail.text, '');
  assert.strictEqual(tail.offset, full.total);
  assert.strictEqual(tail.nextOffset, null);

  // 工作区内绝对路径可以读；工作区外绝对路径拒绝。
  const abs = readWorkspaceFile(root, path.join(root, 'docs/plan.md'));
  assert.strictEqual(abs.path, 'docs/plan.md');
  fs.writeFileSync(path.join(outside, 'secret.txt'), 'outside', 'utf8');
  expectCode(() => readWorkspaceFile(root, path.join(outside, 'secret.txt')), 'blocked_path');

  // 路径穿越与非法路径。
  expectCode(() => readWorkspaceFile(root, '../secret.txt'), 'invalid_path');
  expectCode(() => readWorkspaceFile(root, 'docs/../../secret.txt'), 'invalid_path');
  expectCode(() => readWorkspaceFile(root, 'docs/\0plan.md'), 'invalid_path');
  expectCode(() => readWorkspaceFile(root, 'docs//plan.md'), 'invalid_path');
  expectCode(() => readWorkspaceFile(root, ''), 'invalid_path');

  // 目录 / 缺失。
  expectCode(() => readWorkspaceFile(root, 'docs'), 'not_a_file');
  expectCode(() => readWorkspaceFile(root, 'docs/nope.md'), 'not_found');

  // 二进制与敏感文件。
  fs.writeFileSync(path.join(root, 'image.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47]));
  expectCode(() => readWorkspaceFile(root, 'image.png'), 'binary_file');
  fs.writeFileSync(path.join(root, 'blob.dat'), Buffer.from([0, 1, 2, 3]));
  expectCode(() => readWorkspaceFile(root, 'blob.dat'), 'binary_file');
  write('.env', 'TOKEN=secret');
  expectCode(() => readWorkspaceFile(root, '.env'), 'blocked_path');
  write('.env.local', 'TOKEN=secret');
  expectCode(() => readWorkspaceFile(root, '.env.local'), 'blocked_path');
  write('.git/config', '[core]');
  expectCode(() => readWorkspaceFile(root, '.git/config'), 'blocked_path');
  write('keys/server.pem', 'secret');
  expectCode(() => readWorkspaceFile(root, 'keys/server.pem'), 'blocked_path');
  write('id_rsa', 'secret');
  expectCode(() => readWorkspaceFile(root, 'id_rsa'), 'blocked_path');
  write('.npmrc', '//registry:_authToken=secret');
  expectCode(() => readWorkspaceFile(root, '.npmrc'), 'blocked_path');
  write('.ssh/config', 'Host *');
  expectCode(() => readWorkspaceFile(root, '.ssh/config'), 'blocked_path');

  // 超大文件。
  write('big.txt', 'x'.repeat(2048));
  expectCode(() => readWorkspaceFile(root, 'big.txt', { maxBytes: 1024 }), 'file_too_large');

  // 软链逃逸（Windows 无权限时跳过）。
  try {
    fs.symlinkSync(outside, path.join(root, 'link'), 'junction');
    expectCode(() => readWorkspaceFile(root, 'link/secret.txt'), 'blocked_path');
  } catch {
    // 没有创建软链权限时跳过该断言。
  }

  console.log('workspace read.test ok');
} finally {
  try { fs.rmSync(root, { recursive: true, force: true }); } catch { /* ignore */ }
  try { fs.rmSync(outside, { recursive: true, force: true }); } catch { /* ignore */ }
}
