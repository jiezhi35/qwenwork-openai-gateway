import fs from 'node:fs';
import path from 'node:path';

const ALIAS_EXTRA = [
  { id: 'lite', owner: 'qwenwork', note: '内部轻量模型（标题/OCR/判题）', format: 'openai/chat-completions' },
  { id: 'omni', owner: 'qwenwork', note: '多模态 OCR 模型', format: 'openai/chat-completions' }
];

const FALLBACK_IDS = [
  'flash', 'pro', 'qwen4-max', 'qwen3.8-max-preview', 'qwen3.8-flash',
  'minimax-m4', 'step-5', 'glm-5.4', 'ling-3.1-flash',
  'deepseek-flash', 'deepseek-v4-pro', 'glm-5.3', 'glm-5.3-flash', 'kimi-k3.1-pro', 'minimax-m3.1-flash'
];

const PROVIDER_PREFIX = /^(qwenwork|qwen|qwenworkcn|qw|openai|anthropic|deepseek|glm|moonshot|zhipu)\//i;

/* /api/desktop/chat-modes 的真实结构：{ catalog: [ { key, enable, format, i18n:{display_name:{zh,en}, description:{...}}, max_input_tokens, is_reasoning, is_vl, frontier, price_factor } ] } */
function parseCatalog(j) {
  const arr = j.catalog || j.data || j.modes || j.models || (Array.isArray(j) ? j : []);
  if (!Array.isArray(arr)) return [];
  const out = [];
  const seen = new Set();
  for (const e of arr) {
    if (e.enable === false) continue;
    const id = e.key || e.id || e.model || e.name;
    if (!id || seen.has(id)) continue;
    seen.add(id);
    const dn = (e.i18n && e.i18n.display_name) || {};
    const ds = (e.i18n && e.i18n.description) || {};
    out.push({
      id: String(id),
      owner: e.owner || e.provider || 'qwenwork',
      note: ds.zh || ds.en || e.note || e.description || '',
      displayName: dn.zh || dn.en || String(id),
      format: e.format || 'openai/chat-completions',
      context: e.max_input_tokens || e.context_length || null,
      reasoning: !!e.is_reasoning,
      vision: !!e.is_vl,
      frontier: !!e.frontier,
      priceFactor: e.price_factor ?? null
    });
  }
  return out;
}

export function makeModels({ cfg, accounts, log }) {
  const CACHE = path.join(cfg.dataDir || '.', 'models.cache.json');
  let memo = { at: 0, list: [] };

  function ttl() { return (cfg.modelCacheHours || 6) * 3600 * 1000; }

  function fromDisk() {
    try {
      if (!fs.existsSync(CACHE)) return null;
      const c = JSON.parse(fs.readFileSync(CACHE, 'utf8'));
      if (c.at && Date.now() - c.at < ttl() && Array.isArray(c.list) && c.list.length) return c;
    } catch {}
    return null;
  }

  function withExtras(list) {
    for (const e of ALIAS_EXTRA) if (!list.some(m => m.id === e.id)) list.push({ ...e });
    return list;
  }

  async function fetchLive() {
    const tried = [];
    const seenAcc = new Set();
    for (let i = 0; i < 3; i++) {
      const acc = accounts.pick(seenAcc);
      if (!acc) break;
      seenAcc.add(acc.id);
      try {
        // chat-modes 吃的是宿主 token（auth-v2.dat 里的），不是 MaaS token
        let host = accounts.readHost(acc);
        const base = cfg.gateway.replace(/\/+$/, '');
        const mk = async (t) => fetch(base + '/api/desktop/chat-modes', {
          headers: {
            Authorization: 'Bearer ' + t,
            Accept: 'application/json',
            ...cfg.upstream
          }
        });

        let r = await mk(host.token);
        if ((r.status === 401 || r.status === 403) && cfg.autoRefresh !== false) {
          log('chat-modes 401, refreshing host token', { acc: acc.label });
          await r.text().catch(() => {});
          await accounts.refreshHost(acc, 'chat-modes-' + r.status);
          host = accounts.readHost(acc);
          r = await mk(host.token);
        }
        if (!r.ok) { tried.push({ acc: acc.label, status: r.status }); await r.text().catch(() => {}); continue; }
        const j = await r.json();
        const list = parseCatalog(j);
        if (!list.length) { tried.push({ acc: acc.label, err: 'empty catalog', keys: Object.keys(j).slice(0, 6) }); continue; }
        return list;
      } catch (e) {
        tried.push({ acc: acc.label, err: String(e.message || e) });
      }
    }
    log('fetch models failed', { tried });
    return null;
  }

  async function get() {
    if (memo.list.length && Date.now() - memo.at < ttl()) return memo.list;
    const disk = fromDisk();
    if (disk) { memo = disk; return disk.list; }
    const live = await fetchLive();
    if (live && live.length) {
      memo = { at: Date.now(), list: withExtras(live) };
      try { fs.writeFileSync(CACHE, JSON.stringify(memo), 'utf8'); } catch {}
      log('models ready', { count: memo.list.length, source: 'live' });
      return memo.list;
    }
    if (!memo.list.length) {
      memo = { at: 0, list: withExtras(FALLBACK_IDS.map(id => ({ id, owner: 'qwenwork', format: 'openai/chat-completions' }))) };
      log('models fallback', { count: memo.list.length });
    }
    return memo.list;
  }

  function toOpenAI(m) {
    return {
      id: m.id,
      object: 'model',
      created: 1700000000,
      owned_by: m.owner || 'qwenwork',
      permission: [],
      root: m.id,
      parent: null,
      description: m.note || '',
      context_length: m.context || null
    };
  }

  function normalizeModel(bodyObj, models) {
    const ids = new Set(models.map(m => m.id));
    let model = bodyObj.model;
    if (!model || typeof model !== 'string') model = cfg.defaultModel;
    model = String(model).trim();
    if (PROVIDER_PREFIX.test(model)) model = model.replace(PROVIDER_PREFIX, '');

    if (!ids.has(model)) {
      const aliases = cfg.modelAliases || {};
      const lower = model.toLowerCase();
      if (aliases[model]) model = aliases[model];
      else if (aliases[lower]) model = aliases[lower];
      else if (ids.has(lower)) model = lower;
      else if (/^gpt-|^o[1-9]/.test(lower)) model = aliases['gpt-4o'] || cfg.defaultModel;
      else if (/^claude/.test(lower)) model = aliases['claude-3-5-sonnet'] || cfg.defaultModel;
      else if (/^gemini/.test(lower)) model = aliases['gemini-2.5-flash'] || cfg.defaultModel;
      else if (/^kimi/.test(lower)) model = aliases['kimi'] || cfg.defaultModel;
      else if (cfg.mapUnknownModelToDefault) model = cfg.defaultModel;
    }
    bodyObj.model = model;
    for (const k of Object.keys(bodyObj)) if (bodyObj[k] === null || bodyObj[k] === undefined) delete bodyObj[k];
    return bodyObj;
  }

  function applyReasoningPolicy(obj) {
    const hasEffort = obj.reasoning_effort !== undefined;
    const r = obj.reasoning;
    const thinks = hasEffort || (r && (r.enabled !== false || r.effort || r.max_tokens));
    if (thinks) {
      const mt = Number(obj.max_tokens || obj.max_completion_tokens || 0);
      if (!mt || mt < 256) obj.max_tokens = 2048;
    }
    delete obj.reasoning_effort;
    delete obj.reasoning;
    return obj;
  }

  function invalidate() {
    memo = { at: 0, list: [] };
    try { fs.unlinkSync(CACHE); } catch {}
  }

  return { get, toOpenAI, normalizeModel, applyReasoningPolicy, invalidate, parseCatalog };
}

/* 本地 token 估算（上游不提供 count_tokens） */
export function roughTokens(v) {
  if (v == null) return 0;
  if (typeof v === 'string') {
    let cjk = 0, other = 0;
    for (const ch of v) { if (ch.charCodeAt(0) > 0x2e80) cjk += 1; else other += 1; }
    return Math.ceil(cjk * 1.0 + other / 4);
  }
  if (Array.isArray(v)) return v.reduce((s, x) => s + roughTokens(x), 0);
  if (typeof v === 'object') {
    let s = 0;
    for (const [k, x] of Object.entries(v)) { s += roughTokens(k); s += roughTokens(x); }
    return s;
  }
  return 1;
}

export function countRequestTokens(obj) {
  let n = 0;
  if (Array.isArray(obj.messages)) {
    for (const m of obj.messages) {
      n += 4;
      n += roughTokens(m.role);
      if (typeof m.content === 'string') n += roughTokens(m.content);
      else if (Array.isArray(m.content)) {
        for (const part of m.content) {
          if (part && part.type === 'text') n += roughTokens(part.text);
          else if (part && part.type === 'image_url') n += 850;
          else n += roughTokens(part);
        }
      }
      if (m.tool_calls) n += roughTokens(m.tool_calls);
    }
  }
  if (typeof obj.system === 'string') n += roughTokens(obj.system) + 4;
  else if (Array.isArray(obj.system)) n += roughTokens(obj.system) + 4;
  n += roughTokens(obj.prompt || obj.input || '');
  return n;
}