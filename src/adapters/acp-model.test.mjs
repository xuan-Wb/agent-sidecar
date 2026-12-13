import assert from 'node:assert';
import { pickAcpModel } from './acp.mjs';

const model = pickAcpModel([
  { id: 'mode', category: 'mode', type: 'select', currentValue: 'default', options: [] },
  {
    id: 'model',
    name: 'Model',
    category: 'model',
    type: 'select',
    currentValue: 'deepseek-v4-flash[1M]',
    options: [
      { value: 'default', name: 'Default' },
      { value: 'deepseek-v4-flash[1M]', name: 'deepseek-v4-flash[1M]' },
    ],
  },
]);
assert.deepStrictEqual(model, {
  modelId: 'deepseek-v4-flash[1M]',
  options: [
    { id: 'default', label: 'Default' },
    { id: 'deepseek-v4-flash[1M]', label: 'deepseek-v4-flash[1M]' },
  ],
});

assert.strictEqual(pickAcpModel([]), null);
assert.strictEqual(pickAcpModel(null), null);
assert.strictEqual(pickAcpModel([{ id: 'model', category: 'model', currentValue: '' }]), null);

// 最多保留 20 个选项
const many = pickAcpModel([{
  id: 'model',
  category: 'model',
  currentValue: 'm0',
  options: Array.from({ length: 30 }, (_, i) => ({ value: `m${i}`, name: `Model ${i}` })),
}]);
assert.strictEqual(many.options.length, 20);

// DSH 风格：currentValue 是 JSON 数组字符串，options 按组嵌套
const dsh = pickAcpModel([
  {
    id: 'model',
    category: 'model',
    type: 'select',
    currentValue: '["deepseek-official","deepseek-v4-flash"]',
    options: [
      {
        group: 'deepseek-official',
        name: 'DeepSeek',
        options: [
          { value: '["deepseek-official","deepseek-v4-flash"]', name: 'deepseek-v4-flash' },
          { value: '["deepseek-official","deepseek-v4-pro"]', name: 'DeepSeek-V4-Pro' },
        ],
      },
    ],
  },
]);
assert.strictEqual(dsh.modelId, 'deepseek-v4-flash');
assert.deepStrictEqual(dsh.options, [
  { id: '["deepseek-official","deepseek-v4-flash"]', label: 'deepseek-v4-flash', group: 'deepseek-official' },
  { id: '["deepseek-official","deepseek-v4-pro"]', label: 'DeepSeek-V4-Pro', group: 'deepseek-official' },
]);

console.log('acp-model.test ok');
