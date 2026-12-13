'use strict';

const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {
  createLogger, redact, dateStamp, prune, MAX_BYTES,
} = require('./logger');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-sidecar-log-'));
const sidecarHome = path.join(dir, 'sidecar-home');
const workspacePath = path.join(path.parse(os.tmpdir()).root, 'agent-sidecar-fake-workspace', 'secret-repo');
fs.mkdirSync(sidecarHome, { recursive: true });
fs.writeFileSync(
  path.join(sidecarHome, 'workspaces.json'),
  JSON.stringify({ workspaces: { ws_1: { path: workspacePath, name: 'secret-repo' } } }),
);

const stdout = [];
const stderr = [];
const logger = createLogger(dir, {
  secret: 'super-secret-token',
  sidecarHome,
  paths: [{ value: sidecarHome, label: '<sidecar-home>' }],
  stdout: { write: (text) => stdout.push(text) },
  stderr: { write: (text) => stderr.push(text) },
});

logger.info('token=super-secret-token connected');
logger.error('SIDECAR_DEVICE_TOKEN=super-secret-token boom');
logger.info(`local ${path.join(sidecarHome, 'status.json')} and ${os.homedir()}\\project`);
logger.info(`workspace ${workspacePath} active`);

const file = path.join(dir, `sidecar-${dateStamp()}.log`);
const text = fs.readFileSync(file, 'utf8');
assert.ok(!text.includes('super-secret-token'), '日志不能包含明文 token');
assert.ok(text.includes('<redacted>'), '日志应包含脱敏占位符');
assert.ok(text.includes('connected'), '普通文本应保留');
assert.ok(text.includes('<sidecar-home>'), 'Sidecar 路径应脱敏');
assert.ok(text.includes('<home>'), 'Home 路径应脱敏');
assert.ok(text.includes('<workspace>'), 'workspaces.json 中的项目路径应脱敏');
assert.ok(!text.includes(workspacePath), '日志不能包含工作区绝对路径');
assert.ok(!text.includes(os.homedir()), '日志不能包含 Home 绝对路径');
assert.strictEqual(stdout.length, 3);
assert.strictEqual(stderr.length, 1);
assert.ok(stdout.every((line) => !line.includes('super-secret-token')));

// URL 中的 token 参数只替换值，不误删整个 URL
assert.strictEqual(
  redact('https://x/api?token=abc&a=1'),
  'https://x/api?token=<redacted>&a=1',
);
assert.strictEqual(redact('normal text 普通日志'), 'normal text 普通日志');
assert.strictEqual(redact('SIDECAR_DEVICE_TOKEN=abc'), 'SIDECAR_DEVICE_TOKEN=<redacted>');
assert.strictEqual(redact('Authorization: Bearer abc.def'), 'Authorization: <redacted>');
assert.ok(!redact('{"token":"abc"}').includes('abc'));

// 5MB 轮转：先放一个超过阈值的文件，再写一行触发改名
fs.appendFileSync(file, Buffer.alloc(MAX_BYTES + 1, 0x61));
logger.info('after rotate');
const rotated = path.join(dir, `sidecar-${dateStamp()}.1.log`);
assert.ok(fs.existsSync(rotated), '超过 5MB 应轮转出 .1.log');
assert.ok(fs.existsSync(file), '轮转后应继续写当天日志');

// 保留 7 天：10 天前的日志应被删除
const oldStamp = dateStamp(new Date(Date.now() - 10 * 24 * 60 * 60 * 1000));
const oldFile = path.join(dir, `sidecar-${oldStamp}.log`);
fs.writeFileSync(oldFile, 'old');
prune(dir);
assert.ok(!fs.existsSync(oldFile), '超过 7 天的日志应被清理');
assert.ok(fs.existsSync(file), '当天日志应保留');

// 配对成功后 setSecret(newToken)：新 token 也必须被脱敏。
logger.setSecret('rotated-secret-token');
logger.info('new device token rotated-secret-token connected');
const afterSecretUpdate = fs.readFileSync(file, 'utf8');
assert.ok(!afterSecretUpdate.includes('rotated-secret-token'), 'setSecret 后新 token 不能出现在日志');
assert.ok(afterSecretUpdate.includes('<redacted>'));

fs.rmSync(dir, { recursive: true, force: true });
console.log('logger.test ok');
