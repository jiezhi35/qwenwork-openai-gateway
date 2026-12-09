import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const DIR = path.dirname(fileURLToPath(import.meta.url));
const CFG_PATH = path.join(DIR, 'config.json');
if (!fs.existsSync(CFG_PATH)) {
  console.error('先启动一次 server.mjs 让它生成 config.json（里面含 apiKey），再跑本脚本。');
  process.exit(1);
}
const cfg = JSON.parse(fs.readFileSync(CFG_PATH, 'utf8').replace(/^\uFEFF/, ''));
const KEY = process.env.GATEWAY_KEY || cfg.apiKey;
const HOST = cfg.listen && cfg.listen !== '0.0.0.0' ? cfg.listen : '127.0.0.1';
const B = 'http://' + HOST + ':' + (cfg.port || 18200);
const H = { 'Authorization': 'Bearer ' + KEY, 'Content-Type': 'application/json' };
let pass = 0, fail = 0;
function rec(name, ok, extra) {
  ok ? pass++ : fail++;
  console.log((ok ? '  OK   ' : '  FAIL ') + name.padEnd(42) + (extra ? '  ' + extra : ''));
}

// 多模型并发验收表格
const models = ['flash', 'deepseek-flash', 'glm-5.4', 'kimi-k3.1-pro', 'qwen3.8-flash', 'step-5'];
const t0 = Date.now();
// 429 = 套餐限流（不是网关问题）：等 2.5s 重试一次，仍 429 就标 rate-limited
async function once(m) {
  const s = Date.now();
  const r = await fetch(B + '/v1/chat/completions', {
    method: 'POST', headers: H,
    body: JSON.stringify({ model: m, messages: [{ role: 'user', content: 'reply with one short greeting' }], max_tokens: 32 })
  });
  const j = await r.json().catch(() => ({}));
  return { status: r.status, ms: Date.now() - s, eff: j.model || '-', text: (j.choices?.[0]?.message?.content || '').replace(/\s+/g, ' ').slice(0, 24) };
}
const rows = await Promise.all(models.map(async (m) => {
  try {
    let x = await once(m);
    if (x.status === 429) { await new Promise(r => setTimeout(r, 2500)); x = await once(m); }
    if (x.status === 429) x.text = '(rate-limited by plan)';
    return { model: m, ...x };
  } catch (e) {
    return { model: m, status: 'ERR', ms: 0, eff: '-', text: e.message.slice(0, 40) };
  }
}));
console.log('model'.padEnd(20) + 'status'.padEnd(8) + 'ms'.padEnd(8) + 'upstream-model'.padEnd(22) + 'text');
console.log('-'.repeat(95));
for (const r of rows) {
  console.log(String(r.model).padEnd(20) + String(r.status).padEnd(8) + String(r.ms).padEnd(8) + String(r.eff).padEnd(22) + r.text);
}
const ok = rows.filter(r => r.status === 200).length;
const rl = rows.filter(r => r.status === 429).length;
console.log('\n' + ok + '/' + rows.length + ' ok' + (rl ? ' (' + rl + ' rate-limited by plan)' : '') + ', total ' + (Date.now() - t0) + 'ms');
process.exit(ok + rl === rows.length ? 0 : 1);
