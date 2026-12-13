import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createSnapshot } from './snapshot.mjs';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-sidecar-snap-'));
process.env.SIDECAR_HOME = path.join(root, 'sidecar-home');
fs.mkdirSync(path.join(root, 'src'), { recursive: true });
fs.writeFileSync(path.join(root, 'src', 'a.js'), 'hello\n');
fs.writeFileSync(path.join(root, 'README.md'), '# demo\n');
fs.mkdirSync(path.join(root, 'node_modules', 'x'), { recursive: true });
fs.writeFileSync(path.join(root, 'node_modules', 'x', 'huge.js'), 'ignore me');
fs.mkdirSync(path.join(root, '.git'), { recursive: true });
fs.writeFileSync(path.join(root, '.git', 'config'), 'ignore');

// Sidecar 自己的配置/记忆目录不能进入快照（即使用户绑定了家目录）。
fs.mkdirSync(path.join(root, '.agent-sidecar'), { recursive: true });
fs.writeFileSync(path.join(root, '.agent-sidecar', 'config.json'), '{"token":"secret"}');
fs.mkdirSync(process.env.SIDECAR_HOME, { recursive: true });
fs.writeFileSync(path.join(process.env.SIDECAR_HOME, 'config.json'), '{"token":"env-secret"}');

// `.review-orig` 不再有特殊含义，真实同名目录必须正常进入快照。
fs.mkdirSync(path.join(root, '.review-orig'));
fs.writeFileSync(path.join(root, '.review-orig', 'keep.txt'), 'keep\n');

// 单文件 > 2MB 跳过。
fs.writeFileSync(path.join(root, 'big.bin'), Buffer.alloc(2 * 1024 * 1024 + 1, 1));

// 数据/日志/密钥/自定义忽略文件不能进入快照。
fs.mkdirSync(path.join(root, 'data'), { recursive: true });
fs.writeFileSync(path.join(root, 'data', 'raw.csv'), 'a,b\n1,2\n');
fs.mkdirSync(path.join(root, 'logs'), { recursive: true });
fs.writeFileSync(path.join(root, 'logs', 'run.log'), 'noise\n');
fs.writeFileSync(path.join(root, '.env'), 'TOKEN=secret\n');
fs.writeFileSync(path.join(root, 'secret.pem'), 'secret\n');
fs.mkdirSync(path.join(root, 'keepout'), { recursive: true });
fs.writeFileSync(path.join(root, 'keepout', 'note.txt'), 'ignore me\n');
fs.writeFileSync(path.join(root, 'tmpfile.tmp'), 'ignore me\n');
fs.writeFileSync(path.join(root, '.sidecarignore'), 'keepout/\n*.tmp\n');

// 指向外部目录的 junction/符号链接必须跳过。
const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-sidecar-snap-outside-'));
fs.writeFileSync(path.join(outside, 'secret.txt'), 'secret\n');
const linkPath = path.join(root, 'linkdir');
let linked = false;
try {
  fs.symlinkSync(outside, linkPath, process.platform === 'win32' ? 'junction' : 'dir');
  linked = true;
} catch {
  // Windows 无权限时跳过链接断言，其余逻辑仍覆盖。
}

function removeLink(link) {
  try { fs.unlinkSync(link); } catch {
    try { fs.rmdirSync(link); } catch {}
  }
}

const snapshot = createSnapshot(root);

assert.ok(fs.existsSync(path.join(snapshot.workDir, 'src', 'a.js')));
assert.ok(fs.existsSync(path.join(snapshot.workDir, 'README.md')));
assert.ok(!fs.existsSync(path.join(snapshot.workDir, 'node_modules')));
assert.ok(!fs.existsSync(path.join(snapshot.workDir, '.git')));
assert.ok(fs.existsSync(path.join(snapshot.workDir, '.review-orig', 'keep.txt')));
assert.ok(snapshot.manifest['.review-orig/keep.txt']);
assert.ok(!snapshot.manifest['big.bin']);
assert.ok(!fs.existsSync(path.join(snapshot.workDir, 'big.bin')));
assert.ok(!snapshot.manifest['.agent-sidecar/config.json'], 'Sidecar 默认目录不能进快照');
assert.ok(!fs.existsSync(path.join(snapshot.workDir, '.agent-sidecar')));
assert.ok(!snapshot.manifest['sidecar-home/config.json'], '自定义 SIDECAR_HOME 也不能进快照');
assert.ok(!fs.existsSync(path.join(snapshot.workDir, 'sidecar-home')));
assert.ok(!snapshot.manifest['data/raw.csv'], 'CSV 数据不能进快照');
assert.ok(!snapshot.manifest['logs/run.log'], '日志不能进快照');
assert.ok(!snapshot.manifest['.env'], '密钥文件不能进快照');
assert.ok(!snapshot.manifest['secret.pem'], '私钥不能进快照');
assert.ok(!snapshot.manifest['keepout/note.txt'], '.sidecarignore 目录规则生效');
assert.ok(!snapshot.manifest['tmpfile.tmp'], '.sidecarignore 通配规则生效');
assert.strictEqual(snapshot.mode, 'full');
assert.strictEqual(snapshot.note, '');
if (linked) {
  assert.ok(!fs.existsSync(path.join(snapshot.workDir, 'linkdir')));
  assert.ok(!snapshot.manifest['linkdir/secret.txt']);
}
assert.ok(snapshot.manifest['src/a.js'].sha256);
assert.ok(snapshot.manifest['src/a.js'].size > 0);

// 修改快照不影响源
fs.writeFileSync(path.join(snapshot.workDir, 'src', 'a.js'), 'changed\n');
assert.strictEqual(fs.readFileSync(path.join(root, 'src', 'a.js'), 'utf8'), 'hello\n');

// 非字符串/空路径必须显式报错，不能静默快照 cwd。
assert.throws(() => createSnapshot(''), /工作区路径无效/);
assert.throws(() => createSnapshot('   '), /工作区路径无效/);
assert.throws(() => createSnapshot(undefined), /工作区路径无效/);
assert.throws(() => createSnapshot(123), /工作区路径无效/);

snapshot.cleanup();
assert.ok(!fs.existsSync(snapshot.workDir));
if (linked) removeLink(linkPath);
fs.rmSync(root, { recursive: true, force: true });
fs.rmSync(outside, { recursive: true, force: true });

console.log('snapshot.test ok');
