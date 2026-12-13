import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

const now = () => Date.now();
const rid = (p) => p + '_' + crypto.randomBytes(8).toString('hex');

/* 原子写：临时文件 + rename */
function writeJsonAtomic(p, obj) {
  const tmp = p + '.tmp-' + process.pid + '-' + crypto.randomBytes(3).toString('hex');
  fs.writeFileSync(tmp, JSON.stringify(obj, null, 2), 'utf8');
  fs.renameSync(tmp, p);
}

function sha256(s) {
  return crypto.createHash('sha256').update(String(s), 'utf8').digest('hex');
}

/* ---------------- API Key 管理 ---------------- */
/*
  data/keys.json
  [{ id, name, key, keyHash, createdAt, lastUsedAt, revoked, usage: { requests, promptTokens, completionTokens, totalTokens, errors } }]
*/
export const KEY_PREFIX = 'sk-qw-';

export function makeKeyStore(dir) {
  const FILE = path.join(dir, 'keys.json');
  const lock = { busy: false };

  function load() {
    try {
      if (!fs.existsSync(FILE)) return [];
      const j = JSON.parse(fs.readFileSync(FILE, 'utf8'));
      return Array.isArray(j) ? j : (j.keys || []);
    } catch { return []; }
  }
  function save(list) { writeJsonAtomic(FILE, list); }

  function list() {
    return load().map(k => ({
      id: k.id,
      name: k.name,
      key: k.key,
      createdAt: k.createdAt,
      lastUsedAt: k.lastUsedAt || null,
      revoked: !!k.revoked,
      usage: k.usage || { requests: 0, promptTokens: 0, completionTokens: 0, totalTokens: 0, errors: 0 }
    }));
  }

  function create(name) {
    const all = load();
    const plain = KEY_PREFIX + crypto.randomBytes(24).toString('hex');
    const rec = {
      id: rid('key'),
      name: name || ('key-' + (all.length + 1)),
      key: plain,
      keyHash: sha256(plain),
      createdAt: now(),
      lastUsedAt: null,
      revoked: false,
      usage: { requests: 0, promptTokens: 0, completionTokens: 0, totalTokens: 0, errors: 0 }
    };
    all.push(rec);
    save(all);
    return { id: rec.id, name: rec.name, key: plain, createdAt: rec.createdAt };
  }

  function revoke(id) {
    const all = load();
    const k = all.find(x => x.id === id);
    if (!k) return null;
    k.revoked = true;
    save(all);
    return { id: k.id, revoked: true };
  }

  function remove(id) {
    const all = load();
    const i = all.findIndex(x => x.id === id);
    if (i < 0) return false;
    all.splice(i, 1);
    save(all);
    return true;
  }

  function rename(id, name) {
    const all = load();
    const k = all.find(x => x.id === id);
    if (!k) return null;
    k.name = name;
    save(all);
    return { id: k.id, name: k.name };
  }

  /* 校验：返回命中的 key 记录（或 null） */
  function verify(plain) {
    if (!plain) return null;
    const h = sha256(plain);
    const k = load().find(x => x.keyHash === h && !x.revoked);
    return k || null;
  }

  /* 记账（内存里累积，定期刷盘） */
  function recordUsage(id, { promptTokens = 0, completionTokens = 0, totalTokens = 0, error = false }) {
    const all = load();
    const k = all.find(x => x.id === id);
    if (!k) return;
    k.lastUsedAt = now();
    const u = k.usage || (k.usage = { requests: 0, promptTokens: 0, completionTokens: 0, totalTokens: 0, errors: 0 });
    u.requests += 1;
    u.promptTokens += promptTokens || 0;
    u.completionTokens += completionTokens || 0;
    u.totalTokens += totalTokens || (promptTokens + completionTokens) || 0;
    if (error) u.errors += 1;
    save(all);
  }

  function statsGlobal() {
    const all = load();
    const agg = { keys: all.length, active: 0, requests: 0, promptTokens: 0, completionTokens: 0, totalTokens: 0, errors: 0 };
    for (const k of all) {
      if (!k.revoked) agg.active += 1;
      const u = k.usage || {};
      agg.requests += u.requests || 0;
      agg.promptTokens += u.promptTokens || 0;
      agg.completionTokens += u.completionTokens || 0;
      agg.totalTokens += u.totalTokens || 0;
      agg.errors += u.errors || 0;
    }
    return agg;
  }

  return { FILE, list, create, revoke, remove, rename, verify, recordUsage, statsGlobal };
}

/* ---------------- 账号池 ---------------- */
/*
  data/accounts.json
  [{ id, label, email, authFile, enabled, createdAt,
     status: 'unknown'|'ok'|'expiring'|'expired'|'invalid',
     lastOkAt, lastFailAt, lastError, failCount, cooldownUntil,
     usage: { requests, errors, promptTokens, completionTokens, totalTokens },
     tokenCache: { accessToken, exp, baseUrl, upstreamExp } }]
*/
export function makeAccountStore(dir) {
  const FILE = path.join(dir, 'accounts.json');

  function load() {
    try {
      if (!fs.existsSync(FILE)) return [];
      const j = JSON.parse(fs.readFileSync(FILE, 'utf8'));
      return Array.isArray(j) ? j : (j.accounts || []);
    } catch { return []; }
  }
  function save(list) { writeJsonAtomic(FILE, list); }

  function list() { return load(); }

  function get(id) { return load().find(a => a.id === id) || null; }

  function add({ label, email, authFile }) {
    const all = load();
    const rec = {
      id: rid('acc'),
      label: label || ('account-' + (all.length + 1)),
      email: email || null,
      authFile,
      enabled: true,
      createdAt: now(),
      status: 'unknown',
      lastOkAt: null,
      lastFailAt: null,
      lastError: null,
      failCount: 0,
      cooldownUntil: 0,
      usage: { requests: 0, errors: 0, promptTokens: 0, completionTokens: 0, totalTokens: 0 },
      tokenCache: null
    };
    all.push(rec);
    save(all);
    return rec;
  }

  function update(id, patch) {
    const all = load();
    const a = all.find(x => x.id === id);
    if (!a) return null;
    Object.assign(a, patch);
    save(all);
    return a;
  }

  function remove(id) {
    const all = load();
    const i = all.findIndex(x => x.id === id);
    if (i < 0) return false;
    all.splice(i, 1);
    save(all);
    return true;
  }

  function recordUsage(id, { promptTokens = 0, completionTokens = 0, totalTokens = 0, error = false }) {
    const all = load();
    const a = all.find(x => x.id === id);
    if (!a) return;
    const u = a.usage || (a.usage = { requests: 0, errors: 0, promptTokens: 0, completionTokens: 0, totalTokens: 0 });
    u.requests += 1;
    u.promptTokens += promptTokens || 0;
    u.completionTokens += completionTokens || 0;
    u.totalTokens += totalTokens || (promptTokens + completionTokens) || 0;
    if (error) u.errors += 1;
    save(all);
  }

  /* 可用性排序：ok 优先、成功率高的优先、冷却中的排后 */
  function ranked() {
    const t = now();
    return load()
      .filter(a => a.enabled)
      .map(a => {
        const u = a.usage || {};
        const req = u.requests || 0;
        const err = u.errors || 0;
        const rate = req ? (req - err) / req : 1;
        const cooling = (a.cooldownUntil || 0) > t;
        let score = 0;
        if (a.status === 'ok') score += 1000;
        else if (a.status === 'expiring') score += 700;
        else if (a.status === 'unknown') score += 500;
        else if (a.status === 'expired' || a.status === 'invalid') score += 0;
        score += rate * 100;
        score -= (a.failCount || 0) * 20;
        if (cooling) score -= 10000;
        return { acc: a, score, rate, cooling };
      })
      .sort((x, y) => y.score - x.score)
      .map(x => x.acc);
  }

  function statsGlobal() {
    const all = load();
    const agg = { accounts: all.length, enabled: 0, ok: 0, expired: 0, invalid: 0, requests: 0, errors: 0, totalTokens: 0, promptTokens: 0, completionTokens: 0 };
    for (const a of all) {
      if (a.enabled) agg.enabled += 1;
      if (a.status === 'ok' || a.status === 'expiring') agg.ok += 1;
      else if (a.status === 'expired') agg.expired += 1;
      else if (a.status === 'invalid') agg.invalid += 1;
      const u = a.usage || {};
      agg.requests += u.requests || 0;
      agg.errors += u.errors || 0;
      agg.totalTokens += u.totalTokens || 0;
      agg.promptTokens += u.promptTokens || 0;
      agg.completionTokens += u.completionTokens || 0;
    }
    return agg;
  }

  return { FILE, list, get, add, update, remove, recordUsage, ranked, statsGlobal, save };
}

/* ---------------- 请求日志（内存环形 + 落盘） ---------------- */
export function makeRequestLog({ dir, capacity = 500 }) {
  const FILE = path.join(dir, 'requests.jsonl');
  const ring = [];
  let dirty = 0;

  function push(entry) {
    const rec = {
      t: now(),
      id: entry.id || rid('req'),
      ...entry
    };
    ring.push(rec);
    if (ring.length > capacity) ring.shift();
    dirty += 1;
    if (dirty >= 20) flush();
    return rec;
  }

  function flush() {
    if (!dirty) return;
    try {
      const lines = ring.slice(-dirty).map(r => JSON.stringify(r)).join('\n') + '\n';
      fs.appendFileSync(FILE, lines, 'utf8');
      dirty = 0;
    } catch {}
  }

  function recent(n = 100) { return ring.slice(-n).reverse(); }

  function windowStats(ms) {
    const t = now();
    const from = t - ms;
    const rows = ring.filter(r => r.t >= from);
    const ok = rows.filter(r => r.status >= 200 && r.status < 400).length;
    const err = rows.filter(r => r.status >= 400 || r.error).length;
    const pt = rows.reduce((s, r) => s + (r.promptTokens || 0), 0);
    const ct = rows.reduce((s, r) => s + (r.completionTokens || 0), 0);
    const lat = rows.filter(r => r.ms > 0).map(r => r.ms).sort((a, b) => a - b);
    return {
      count: rows.length,
      ok,
      err,
      successRate: rows.length ? Math.round(ok / rows.length * 1000) / 10 : null,
      promptTokens: pt,
      completionTokens: ct,
      totalTokens: pt + ct,
      p50: lat.length ? lat[Math.floor(lat.length * 0.5)] : null,
      p95: lat.length ? lat[Math.floor(lat.length * 0.95)] : null
    };
  }

  /* 按分钟分桶，给图表用 */
  function series(minutes = 60) {
    const t = now();
    const buckets = [];
    const startMin = Math.floor(t / 60000) * 60000 - (minutes - 1) * 60000;
    const map = new Map();
    for (let i = 0; i < minutes; i++) {
      const ts = startMin + i * 60000;
      const b = { ts, count: 0, ok: 0, err: 0, tokens: 0 };
      map.set(ts, b);
      buckets.push(b);
    }
    for (const r of ring) {
      const ts = Math.floor(r.t / 60000) * 60000;
      const b = map.get(ts);
      if (!b) continue;
      b.count += 1;
      if (r.status >= 200 && r.status < 400 && !r.error) b.ok += 1; else b.err += 1;
      b.tokens += (r.promptTokens || 0) + (r.completionTokens || 0);
    }
    return buckets;
  }

  function byModel() {
    const m = new Map();
    for (const r of ring) {
      const k = r.model || '(none)';
      const e = m.get(k) || { model: k, count: 0, tokens: 0, errors: 0 };
      e.count += 1;
      e.tokens += (r.promptTokens || 0) + (r.completionTokens || 0);
      if (r.status >= 400 || r.error) e.errors += 1;
      m.set(k, e);
    }
    return [...m.values()].sort((a, b) => b.count - a.count);
  }

  function byAccount() {
    const m = new Map();
    for (const r of ring) {
      const k = r.accountLabel || '(none)';
      const e = m.get(k) || { account: k, count: 0, tokens: 0, errors: 0 };
      e.count += 1;
      e.tokens += (r.promptTokens || 0) + (r.completionTokens || 0);
      if (r.status >= 400 || r.error) e.errors += 1;
      m.set(k, e);
    }
    return [...m.values()].sort((a, b) => b.count - a.count);
  }

  /* 启动时把落盘的最近记录读回环形缓冲，重启后图表不清零 */
  function restore(n = capacity) {
    try {
      if (!fs.existsSync(FILE)) return 0;
      const stat = fs.statSync(FILE);
      // 只读尾部 ~2MB，避免大文件拖慢启动
      const MAX = 2 * 1024 * 1024;
      const start = Math.max(0, stat.size - MAX);
      const fd = fs.openSync(FILE, 'r');
      const len = stat.size - start;
      const buf = Buffer.alloc(len);
      fs.readSync(fd, buf, 0, len, start);
      fs.closeSync(fd);
      const txt = buf.toString('utf8');
      const lines = txt.split('\n').filter(Boolean);
      const parsed = [];
      for (const line of lines) {
        try { parsed.push(JSON.parse(line)); } catch {}
      }
      const take = parsed.slice(-n);
      ring.length = 0;
      ring.push(...take);
      return take.length;
    } catch { return 0; }
  }

  setInterval(() => { try { flush(); } catch {} }, 5000).unref?.();

  return { push, flush, recent, windowStats, series, byModel, byAccount, restore, size: () => ring.length };
}

/* ---------------- 会话（面板登录态） ---------------- */
export function makeSessionStore(dir, ttlMs = 7 * 24 * 3600 * 1000) {
  const FILE = path.join(dir, 'sessions.json');
  function load() {
    try { return JSON.parse(fs.readFileSync(FILE, 'utf8')); } catch { return {}; }
  }
  function save(o) { writeJsonAtomic(FILE, o); }

  function create(meta) {
    const all = load();
    const t = now();
    for (const k of Object.keys(all)) if (all[k].exp < t) delete all[k];
    const sid = crypto.randomBytes(24).toString('hex');
    all[sid] = { createdAt: t, exp: t + ttlMs, ...meta };
    save(all);
    return sid;
  }
  function get(sid) {
    if (!sid) return null;
    const all = load();
    const s = all[sid];
    if (!s) return null;
    if (s.exp < now()) { delete all[sid]; save(all); return null; }
    return s;
  }
  function destroy(sid) {
    const all = load();
    if (all[sid]) { delete all[sid]; save(all); }
  }
  return { create, get, destroy };
}