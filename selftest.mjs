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

// 429 = 套餐限流（上游），等 2.5s 重试一次再判定
async function hit(method, p, body, tries = 2) {
  let r;
  for (let i = 0; i < tries; i++) {
    r = await fetch(B + p, { method, headers: H, body: body ? JSON.stringify(body) : undefined });
    if (r.status !== 429) break;
    if (i < tries - 1) { await r.text().catch(() => {}); await new Promise(x => setTimeout(x, 2500)); }
  }
  const txt = await r.text();
  let j = null; try { j = JSON.parse(txt); } catch {}
  return { s: r.status, j, txt };
}

console.log('target: ' + B + '\n');

// 1. 基础端点
let r = await hit('GET', '/healthz');
rec('GET /healthz', r.s === 200 && r.j?.status === 'ok', 'models=' + r.j?.model_count);

r = await hit('GET', '/v1/models');
const ids = (r.j?.data || []).map(m => m.id);
rec('GET /v1/models', r.s === 200 && ids.length > 0, 'count=' + ids.length);

r = await hit('GET', '/v1/models/flash');
rec('GET /v1/models/flash', r.s === 200 && r.j?.id === 'flash');

// 2. chat completions（非流式）
r = await hit('POST', '/v1/chat/completions', { model: 'flash', messages: [{ role: 'user', content: 'reply with the single word: pong' }], max_tokens: 32 });
const c1 = r.j?.choices?.[0]?.message?.content || '';
rec('POST /v1/chat/completions', r.s === 200 && c1.length > 0, JSON.stringify(c1.slice(0, 40)));

// 3. 流式（429 重试一次）
{
  let chunks = 0, sawDone = false, status = 0;
  for (let i = 0; i < 2; i++) {
    chunks = 0; sawDone = false;
    const resp = await fetch(B + '/v1/chat/completions', { method: 'POST', headers: H, body: JSON.stringify({ model: 'flash', stream: true, messages: [{ role: 'user', content: 'count 1 to 3' }], max_tokens: 48 }) });
    status = resp.status;
    if (status === 429) { await resp.text().catch(() => {}); await new Promise(x => setTimeout(x, 2500)); continue; }
    let raw = '';
    const dec = new TextDecoder();
    for await (const part of resp.body) {
      raw += dec.decode(part, { stream: true });
      if (raw.includes('data: [DONE]')) sawDone = true;
      chunks = (raw.match(/^data: \{/gm) || []).length;
      if (sawDone) break;
    }
    break;
  }
  rec('POST /v1/chat/completions (SSE)', status === 200 && chunks > 0 && sawDone, 'chunks=' + chunks + (status === 429 ? ' (rate-limited)' : ''));
}

// 4. 模型别名
r = await hit('POST', '/v1/chat/completions', { model: 'gpt-4o', messages: [{ role: 'user', content: 'hi' }], max_tokens: 24 });
rec('alias gpt-4o -> pro', r.s === 200 && r.j?.model === 'pro', 'model=' + r.j?.model);

// 5. Anthropic 端点
r = await hit('POST', '/v1/messages', { model: 'qwen4-max', max_tokens: 32, messages: [{ role: 'user', content: 'hi' }] });
rec('POST /v1/messages', r.s === 200 && (r.j?.content || []).length > 0);

// 6. Responses 端点
r = await hit('POST', '/v1/responses', { model: 'flash', input: 'hi' });
rec('POST /v1/responses', r.s === 200 && !!r.j?.id);

// 7. count_tokens
r = await hit('POST', '/v1/messages/count_tokens', { model: 'flash', messages: [{ role: 'user', content: 'hello world' }] });
rec('POST /v1/messages/count_tokens', r.s === 200 && typeof r.j?.input_tokens === 'number', 'in=' + r.j?.input_tokens);

// 8. 余额
r = await hit('GET', '/v1/balance');
rec('GET /v1/balance', r.s === 200 && typeof r.j?.balance === 'number', 'balance=' + r.j?.balance);

// 9. 鉴权
{
  const bad = await fetch(B + '/v1/models', { headers: { Authorization: 'Bearer wrong' } });
  rec('bad key -> 401', bad.status === 401);
}

console.log('\n' + pass + ' passed, ' + fail + ' failed');
process.exit(fail ? 1 : 0);
