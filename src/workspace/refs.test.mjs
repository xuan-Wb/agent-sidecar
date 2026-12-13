import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  addWorkspace, getWorkspace, listWorkspaces, workspaceRef, removeWorkspace,
} from './refs.mjs';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-sidecar-ws-'));
try {
  const config = {};
  const added = addWorkspace(config, dir);
  assert.match(added.ref, /^ws_[0-9a-f]{16}$/);
  assert.strictEqual(added.name, path.basename(dir));
  assert.strictEqual(workspaceRef(dir), added.ref);
  assert.strictEqual(getWorkspace(config, added.ref).path, path.resolve(dir));
  assert.deepStrictEqual(listWorkspaces(config), [{ ref: added.ref, name: added.name }]);
  assert.throws(() => addWorkspace(config, path.join(dir, 'missing')), /目录不存在/);
  assert.throws(() => addWorkspace(config, ''), /目录不能为空/);
  assert.throws(() => addWorkspace(config, '   '), /目录不能为空/);
  assert.throws(() => addWorkspace(config, undefined), /目录不能为空/);
  assert.strictEqual(getWorkspace(config, 'ws_nope'), null);

  // 删除登记：只移除引用，目录仍然存在。
  const removed = removeWorkspace(config, added.ref);
  assert.strictEqual(removed.ref, added.ref);
  assert.strictEqual(removed.name, added.name);
  assert.strictEqual(getWorkspace(config, added.ref), null);
  assert.deepStrictEqual(listWorkspaces(config), []);
  assert.strictEqual(fs.existsSync(dir), true, '删除登记不能删除磁盘目录');
  assert.throws(() => removeWorkspace(config, added.ref), /工作区不存在/);
  assert.throws(() => removeWorkspace(config, 'not-a-ref'), /绑定 ID 格式不正确/);
  assert.throws(() => removeWorkspace(null, added.ref), /工作区不存在/);
} finally {
  fs.rmSync(dir, { recursive: true, force: true });
}

console.log('refs.test ok');
