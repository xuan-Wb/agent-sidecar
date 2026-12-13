// Windows 的 cmd.exe / 部分 CLI 会按系统代码页（中文 Windows 为 GBK/936）输出。
// 统一先按 UTF-8 解码；出现替换字符（U+FFFD）时再用 GBK 重解。
// Node 与 Electron 默认带 full ICU，TextDecoder('gbk') 可用；不可用时退回 UTF-8。

const REPLACEMENT = '�';

export function decodeOutput(input) {
  if (input == null) return '';
  if (typeof input === 'string') return input;

  const buffer = Buffer.isBuffer(input) ? input : Buffer.from(input);
  const utf8 = buffer.toString('utf8');
  if (!utf8.includes(REPLACEMENT)) return utf8;

  try {
    const gbk = new TextDecoder('gbk').decode(buffer);
    return gbk.includes(REPLACEMENT) ? utf8.replaceAll(REPLACEMENT, '') : gbk;
  } catch {
    return utf8.replaceAll(REPLACEMENT, '');
  }
}

/** 把多行输出压成一行，便于在诊断卡片里展示。 */
export function oneLine(text, max = 200) {
  const value = String(text ?? '')
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .map((line) => line.trim())
    .find(Boolean) || '';
  return value.slice(0, Math.max(0, Number(max) || 200));
}
