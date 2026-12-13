// 测试用假 CLI：读取 stdin，按 fixture 输出 NDJSON。
// 用法：node fake-cli.mjs <fixturePath|-> <success|error|hang|noresult>
import fs from 'node:fs';

const [fixturePath, mode = 'success'] = process.argv.slice(2);
let input = '';

process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => { input += chunk; });
process.stdin.on('end', () => {
  if (mode === 'flagfail') {
    process.stderr.write('error: unknown option: --bad-flag\n');
    process.exit(2);
    return;
  }
  if (mode === 'error') {
    process.stderr.write(`fake cli failed after input: ${input.slice(0, 20)}\n`);
    process.stdout.write('{"type":"item.completed","item":{"id":"x","type":"agent_message","text":"partial"}}\n');
    process.exit(3);
    return;
  }

  if (fixturePath && fixturePath !== '-') {
    process.stdout.write(fs.readFileSync(fixturePath, 'utf8'));
  }

  if (mode === 'hang') {
    setInterval(() => {}, 1000);
    return;
  }
  process.exit(0);
});
