import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createSnapshot } from './snapshot.mjs';
import { scanChanges, applyChanges, buildDiff } from './patch.mjs';

function setup({ prefix = 'agent-sidecar-patch-', prepare } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  process.env.SIDECAR_HOME = path.join(root, 'sidecar-home');
  const active = path.join(root, 'active');
  fs.mkdirSync(active, { recursive: true });
  fs.writeFileSync(path.join(active, 'a.js'), 'one\n');
  fs.writeFileSync(path.join(active, 'b.js'), 'two\n');
  if (prepare) prepare(active);
  const snapshot = createSnapshot(active);
  return { root, active, snapshot };
}

function teardown(root, snapshot) {
  snapshot.cleanup();
  fs.rmSync(root, { recursive: true, force: true });
}

function removeLink(link) {
  try { fs.unlinkSync(link); } catch {
    try { fs.rmdirSync(link); } catch {}
  }
}

function createDirLink(target, link) {
  fs.symlinkSync(target, link, process.platform === 'win32' ? 'junction' : 'dir');
}

// 正常应用 + diff；路径含空格，确保 diff 不含绝对路径。
{
  const { root, active, snapshot } = setup({ prefix: 'agent-sidecar patch space ' });
  fs.writeFileSync(path.join(snapshot.workDir, 'a.js'), 'one fixed\n');
  fs.writeFileSync(path.join(snapshot.workDir, 'c.js'), 'new\n');
  fs.rmSync(path.join(snapshot.workDir, 'b.js'));

  const changes = scanChanges(snapshot.workDir, snapshot.manifest);
  assert.ok(changes.some((c) => c.path === 'a.js' && c.status === 'modified'));
  assert.ok(changes.some((c) => c.path === 'c.js' && c.status === 'added'));
  assert.ok(changes.some((c) => c.path === 'b.js' && c.status === 'deleted'));

  const result = applyChanges(active, snapshot.workDir, snapshot.manifest, changes);
  assert.deepStrictEqual(result.conflicts, []);
  assert.strictEqual(fs.readFileSync(path.join(active, 'a.js'), 'utf8'), 'one fixed\n');
  assert.strictEqual(fs.readFileSync(path.join(active, 'c.js'), 'utf8'), 'new\n');
  assert.ok(!fs.existsSync(path.join(active, 'b.js')));
  // Blocker 回归：不得在审查者可写的快照里落任何暂存目录。
  assert.ok(!fs.existsSync(path.join(snapshot.workDir, '.review-orig')));

  // 原文只从内存传递。
  assert.ok(Buffer.isBuffer(result.originals['a.js']));
  assert.strictEqual(result.originals['a.js'].toString('utf8'), 'one\n');
  assert.ok(Buffer.isBuffer(result.originals['b.js']));
  assert.strictEqual(result.originals['b.js'].toString('utf8'), 'two\n');
  assert.strictEqual(result.originals['c.js'], undefined);

  const diff = buildDiff(snapshot.workDir, changes, result.originals);
  assert.ok(diff.includes('a.js'));
  assert.ok(!diff.includes(root), 'diff 不得包含工作区绝对路径');
  assert.ok(!diff.includes(active), 'diff 不得包含活动工作区绝对路径');

  // 没有原文时明确标注不可用，而不是拿 apply 后的文件与自身对比。
  const noOriginals = buildDiff(snapshot.workDir, changes, {});
  assert.ok(noOriginals.includes('diff 不可用'));
  assert.ok(!noOriginals.includes(root));

  teardown(root, snapshot);
}

// 源文件在快照后被改：冲突，不覆盖
{
  const { root, active, snapshot } = setup();
  fs.writeFileSync(path.join(active, 'a.js'), 'executor wrote\n');
  fs.writeFileSync(path.join(snapshot.workDir, 'a.js'), 'reviewer wrote\n');
  const changes = scanChanges(snapshot.workDir, snapshot.manifest);
  const result = applyChanges(active, snapshot.workDir, snapshot.manifest, changes);
  assert.ok(result.conflicts.some((c) => c.path === 'a.js'));
  assert.strictEqual(fs.readFileSync(path.join(active, 'a.js'), 'utf8'), 'executor wrote\n');
  assert.strictEqual(result.originals['a.js'], undefined);
  teardown(root, snapshot);
}

// 路径穿越被拒绝
{
  const { root, active, snapshot } = setup();
  fs.writeFileSync(path.join(snapshot.workDir, 'evil.js'), 'x');
  const result = applyChanges(active, snapshot.workDir, snapshot.manifest, [
    { path: '../evil.js', status: 'added', size: 1 },
    { path: 'C:/Windows/evil.js', status: 'added', size: 1 },
  ]);
  assert.strictEqual(result.applied.length, 0);
  assert.strictEqual(result.conflicts.length, 2);
  teardown(root, snapshot);
}

// 删除目标变成目录 → not_a_file，不能误报 applied
{
  const { root, active, snapshot } = setup();
  fs.rmSync(path.join(active, 'b.js'));
  fs.mkdirSync(path.join(active, 'b.js'));
  const result = applyChanges(active, snapshot.workDir, snapshot.manifest, [
    { path: 'b.js', status: 'deleted', size: 0 },
  ]);
  assert.ok(result.conflicts.some((c) => c.path === 'b.js' && c.reason === 'not_a_file'));
  assert.strictEqual(result.applied.length, 0);
  assert.ok(fs.statSync(path.join(active, 'b.js')).isDirectory());
  teardown(root, snapshot);
}

// `..foo` 是合法文件名，应能正常应用（不能被当成 ..
{
  const { root, active, snapshot } = setup({
    prepare: (dir) => fs.writeFileSync(path.join(dir, '..foo'), 'old\n'),
  });
  fs.writeFileSync(path.join(snapshot.workDir, '..foo'), 'new\n');
  const changes = scanChanges(snapshot.workDir, snapshot.manifest);
  assert.ok(changes.some((c) => c.path === '..foo' && c.status === 'modified'));
  const result = applyChanges(active, snapshot.workDir, snapshot.manifest, changes);
  assert.deepStrictEqual(result.conflicts, []);
  assert.ok(result.applied.includes('..foo'));
  assert.strictEqual(fs.readFileSync(path.join(active, '..foo'), 'utf8'), 'new\n');
  teardown(root, snapshot);
}

// 超过 100 个文件
{
  const { root, active, snapshot } = setup();
  const changes = Array.from({ length: 101 }, (_, i) => ({
    path: `x${i}.js`, status: 'added', size: 1,
  }));
  const result = applyChanges(active, snapshot.workDir, snapshot.manifest, changes);
  assert.strictEqual(result.conflicts.length, 1);
  assert.strictEqual(result.conflicts[0].reason, 'too_many_files');
  assert.strictEqual(result.applied.length, 0);
  teardown(root, snapshot);
}

// 超过 5MB 后，剩余变更逐条记 skipped_after_limit，不能静默丢弃。
{
  const { root, active, snapshot } = setup();
  const chunk = Buffer.alloc(2 * 1024 * 1024, 1);
  for (const name of ['big1.bin', 'big2.bin', 'big3.bin', 'tail.js']) {
    fs.writeFileSync(path.join(snapshot.workDir, name), chunk);
  }
  const changes = ['big1.bin', 'big2.bin', 'big3.bin', 'tail.js'].map((name) => ({
    path: name, status: 'added', size: chunk.length,
  }));
  const result = applyChanges(active, snapshot.workDir, snapshot.manifest, changes);
  assert.deepStrictEqual(result.applied, ['big1.bin', 'big2.bin']);
  assert.ok(result.conflicts.some((c) => c.path === 'big3.bin' && c.reason === 'too_large'));
  assert.ok(result.conflicts.some((c) => c.path === 'tail.js' && c.reason === 'skipped_after_limit'));
  teardown(root, snapshot);
}

// Blocker 回归：审查者在 apply 前把快照内目录换成指向外部的 junction，
// apply 也不能把活动工作区原文写到快照外。
{
  const { root, active, snapshot } = setup();
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-sidecar-patch-victim-'));
  const victimDir = path.join(snapshot.workDir, '.review-orig');
  let linked = false;
  try {
    createDirLink(outside, victimDir);
    linked = true;
  } catch {}
  try {
    fs.writeFileSync(path.join(snapshot.workDir, 'a.js'), 'one fixed\n');
    const changes = scanChanges(snapshot.workDir, snapshot.manifest);
    const result = applyChanges(active, snapshot.workDir, snapshot.manifest, changes);
    assert.ok(result.applied.includes('a.js'));
    assert.deepStrictEqual(result.conflicts, []);
    if (linked) assert.deepStrictEqual(fs.readdirSync(outside), []);
  } finally {
    if (linked) removeLink(victimDir);
    teardown(root, snapshot);
    fs.rmSync(outside, { recursive: true, force: true });
  }
}

// 父链/暂存位置不可写穿：活动工作区里的 junction 不能把文件写到外部。
{
  const { root, active, snapshot } = setup();
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-sidecar-patch-outside-'));
  fs.writeFileSync(path.join(outside, 'secret.txt'), 'secret\n');
  const dirLink = path.join(active, 'linkdir');
  let linked = false;
  try {
    createDirLink(outside, dirLink);
    linked = true;
  } catch {
    // Windows 无权限创建链接时跳过该断言。
  }

  try {
    if (linked) {
      const viaDir = applyChanges(active, snapshot.workDir, snapshot.manifest, [
        { path: 'linkdir/evil.txt', status: 'added', size: 1 },
      ]);
      assert.ok(viaDir.conflicts.some((c) => c.path === 'linkdir/evil.txt' && c.reason === 'unsafe_symlink'));
      assert.ok(!fs.existsSync(path.join(outside, 'evil.txt')));
      assert.strictEqual(fs.readFileSync(path.join(outside, 'secret.txt'), 'utf8'), 'secret\n');
    }

    const fileLink = path.join(active, 'filelink.js');
    let fileLinked = false;
    try {
      fs.symlinkSync(path.join(outside, 'secret.txt'), fileLink, 'file');
      fileLinked = true;
    } catch {}
    if (fileLinked) {
      const viaFile = applyChanges(active, snapshot.workDir, snapshot.manifest, [
        { path: 'filelink.js', status: 'added', size: 1 },
      ]);
      assert.ok(viaFile.conflicts.some((c) => c.path === 'filelink.js' && c.reason === 'unsafe_symlink'));
      assert.strictEqual(fs.readFileSync(path.join(outside, 'secret.txt'), 'utf8'), 'secret\n');
      removeLink(fileLink);
    }
  } finally {
    if (linked) removeLink(dirLink);
    teardown(root, snapshot);
    fs.rmSync(outside, { recursive: true, force: true });
  }
}

console.log('patch.test ok');
