import fs from 'node:fs';
import path from 'node:path';
import { jwtPeek } from './crypt.mjs';

const REFRESH_MARGIN_MS = 30 * 60 * 1000;
const UPSTREAM_MARGIN_MS = 5 * 60 * 1000;
const FAIL_COOLDOWN_MS = 60 * 1000;      // 失败后冷却 60s
const MAX_FAILS_BEFORE_DISABLE = 5;

export function makeAccounts({ cfg, crypt, store, log }) {
  const inflightRefresh = new Map();   // accId -> Promise
  const inflightMint = new Map();      // accId -> Promise

  /* ---------------- 单账号 host 凭据 ---------------- */

  function authPathOf(acc) {
    return acc.authFile ? path.resolve(acc.authFile) : path.join(cfg.appDir, 'auth-v2.dat');
  }

  function readHost(acc) {
    const p = authPathOf(acc);
    const raw = crypt.readAuthFile(p);
    const token = raw.token || raw.accessToken || '';
    if (!token) throw new Error('no token in ' + path.basename(p));
    const peek = jwtPeek(token);
    let exp = peek.exp;
    if (!exp) { try { exp = Date.parse(raw.expiresAt) || 0; } catch {} }
    return { token, exp, aud: peek.aud, email: peek.email || peek.sub, raw };
  }

  function writeHost(acc, obj) {
    crypt.writeAuthFile(authPathOf(acc), obj);
  }

  /* ---------------- 续期 ---------------- */

  async function refreshHost(acc, reason) {
    const id = acc.id;
    if (inflightRefresh.has(id)) return inflightRefresh.get(id);

    const p = (async () => {
      const filePath = authPathOf(acc);
      const j = crypt.readAuthFile(filePath);
      let rt = j.refreshToken;
      const cid = j.oauthClientId || 'qwenwork-desktop-app';
      const origin = ((j.endpoints && (j.endpoints.oauthOrigin || j.endpoints.authOrigin)) || 'https://qwenwork.cn').replace(/\/+$/, '');
      if (!rt) throw new Error('no refreshToken in auth file — sign in with the desktop client once');

      const lockFile = filePath + '.refresh.lock';
      if (fs.existsSync(lockFile)) {
        const age = Date.now() - fs.statSync(lockFile).mtimeMs;
        if (age < 60000) throw new Error('another refresh in flight (' + Math.round(age / 1000) + 's)');
      }
      try { fs.writeFileSync(lockFile, String(process.pid), 'utf8'); } catch {}

      const paths = Array.isArray(cfg.oauthTokenPaths) && cfg.oauthTokenPaths.length
        ? cfg.oauthTokenPaths
        : ['/auth/oauth/token', '/oauth2/token'];
      const tried = [];
      let salvaged = null;

      const salvage = (newRt) => {
        if (!newRt || newRt === j.refreshToken) return;
        salvaged = newRt;
        try {
          crypt.writeAuthFile(filePath, { ...j, refreshToken: newRt });
          log('refreshToken salvaged', { acc: acc.label, len: newRt.length });
        } catch (e) { log('salvage write failed', String(e.message || e)); }
      };

      try {
        for (const tp of paths) {
          const url = origin + tp;
          let r, txt;
          try {
            r = await fetch(url, {
              method: 'POST',
              headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
              body: new URLSearchParams({ grant_type: 'refresh_token', refresh_token: rt, client_id: cid })
            });
            txt = await r.text();
          } catch (e) { tried.push({ path: tp, err: String(e.message || e) }); continue; }
          if (!r.ok) { tried.push({ path: tp, status: r.status, body: txt.slice(0, 120) }); continue; }

          let t;
          try { t = JSON.parse(txt); } catch { tried.push({ path: tp, err: 'not JSON' }); continue; }
          if (!t.access_token) { tried.push({ path: tp, err: 'no access_token' }); continue; }

          const peek = jwtPeek(t.access_token);
          let expIso = j.expiresAt;
          if (peek.exp) expIso = new Date(peek.exp).toISOString();
          else if (t.expires_in) expIso = new Date(Date.now() + t.expires_in * 1000).toISOString();

          const next = { ...j, token: t.access_token, refreshToken: t.refresh_token || rt, expiresAt: expIso };

          // 验票：必须能 mint 才算真成功（/oauth2/token 会给 aud 为空的废票）
          const probe = await mintOnceRaw(next.token);
          if (!probe.ok) {
            tried.push({ path: tp, status: probe.status, err: 'rejected by mint (aud=' + JSON.stringify(peek.aud) + ')', body: probe.txt.slice(0, 100) });
            if (t.refresh_token && t.refresh_token !== rt) { rt = t.refresh_token; salvage(t.refresh_token); }
            continue;
          }

          crypt.writeAuthFile(filePath, next);
          store.update(acc.id, {
            status: 'ok',
            lastOkAt: Date.now(),
            failCount: 0,
            cooldownUntil: 0,
            lastError: null
          });
          log('oauth refresh ok', { acc: acc.label, reason, path: tp, aud: peek.aud, exp: expIso, rotated: !!t.refresh_token });
          return next;
        }
        throw new Error('all refresh endpoints failed: ' + JSON.stringify(tried) + (salvaged ? ' [new refreshToken salvaged]' : ''));
      } finally {
        try { fs.unlinkSync(lockFile); } catch {}
      }
    })().finally(() => inflightRefresh.delete(id));

    inflightRefresh.set(id, p);
    return p;
  }

  /* ---------------- 上游 MaaS token ---------------- */

  async function mintOnceRaw(hostToken) {
    const url = cfg.gateway.replace(/\/+$/, '') + cfg.mintPath;
    const r = await fetch(url, {
      method: 'POST',
      headers: {
        Authorization: 'Bearer ' + hostToken,
        'Content-Type': 'application/json',
        Accept: 'application/json',
        'X-QwenWork-Version': '2.4.7',
        'X-QwenWork-Platform': 'windows',
        'X-QwenWork-Arch': 'x64',
        'X-QwenWork-Channel': 'stable'
      },
      body: '{}'
    });
    const txt = await r.text();
    return { ok: r.ok, status: r.status, txt };
  }

  async function ensureHost(acc, force) {
    let h = readHost(acc);
    const left = h.exp - Date.now();
    const wantRefresh = force || (cfg.autoRefresh !== false && h.exp && left < REFRESH_MARGIN_MS);
    if (wantRefresh) {
      try {
        await refreshHost(acc, force ? 'forced' : 'preemptive');
        h = readHost(acc);
      } catch (e) {
        if (force) throw e;
        log('preemptive refresh failed, using current token', { acc: acc.label, err: String(e.message || e) });
      }
    }
    // 更新状态
    const nowLeft = h.exp - Date.now();
    let status = 'ok';
    if (h.exp && nowLeft <= 0) status = 'expired';
    else if (h.exp && nowLeft < 24 * 3600 * 1000) status = 'expiring';
    const patch = { status, email: acc.email || h.email || null };
    if (status !== 'ok') patch.lastError = status === 'expired' ? 'host token expired' : null;
    store.update(acc.id, patch);
    return h;
  }

  async function getUpstream(acc, force) {
    const id = acc.id;
    const cached = acc.tokenCache;
    if (!force && cached && cached.token && cached.upstreamExp - Date.now() > UPSTREAM_MARGIN_MS) {
      return cached;
    }
    if (inflightMint.has(id)) return inflightMint.get(id);

    const p = (async () => {
      let host = await ensureHost(acc, false);
      let r = await mintOnceRaw(host.token);

      if (!r.ok && (r.status === 401 || r.status === 403) && cfg.autoRefresh !== false) {
        log('mint rejected, refreshing host token', { acc: acc.label, status: r.status });
        await refreshHost(acc, 'mint-' + r.status);
        host = readHost(acc);
        r = await mintOnceRaw(host.token);
      }

      if (!r.ok) {
        const msg = 'mint HTTP ' + r.status + ' ' + r.txt.slice(0, 200);
        const fails = (acc.failCount || 0) + 1;
        store.update(id, {
          status: r.status === 401 || r.status === 403 ? 'invalid' : 'expired',
          lastError: msg,
          lastFailAt: Date.now(),
          failCount: fails,
          cooldownUntil: Date.now() + FAIL_COOLDOWN_MS * Math.min(fails, 5),
          tokenCache: null
        });
        throw new Error(msg);
      }

      const j = JSON.parse(r.txt);
      const tk = j.access_token || j.accessToken;
      if (!tk) throw new Error('mint response missing access_token');

      const cache = {
        token: tk,
        baseUrl: (j.base_url || j.baseUrl || cfg.baseUrlFallback).replace(/\/+$/, ''),
        upstreamExp: j.expires_at_ms || (Date.now() + (j.ttl_ms || 7200000)),
        hostExp: host.exp
      };
      store.update(id, {
        status: 'ok',
        lastOkAt: Date.now(),
        failCount: 0,
        cooldownUntil: 0,
        lastError: null,
        tokenCache: cache
      });
      // 让调用方拿到的 acc 对象也带上新缓存
      acc.tokenCache = cache;
      log('mint ok', { acc: acc.label, baseUrl: cache.baseUrl, exp: new Date(cache.upstreamExp).toISOString(), tokenLen: tk.length });
      return cache;
    })().finally(() => inflightMint.delete(id));

    inflightMint.set(id, p);
    return p;
  }

  /* ---------------- 选号 + 失败切换 ---------------- */

  function pick(exclude = new Set()) {
    for (const a of store.ranked()) {
      if (exclude.has(a.id)) continue;
      if ((a.cooldownUntil || 0) > Date.now()) continue;
      return a;
    }
    // 全在冷却里：挑冷却最早结束的
    const cands = store.ranked().filter(a => !exclude.has(a.id));
    if (!cands.length) return null;
    cands.sort((x, y) => (x.cooldownUntil || 0) - (y.cooldownUntil || 0));
    return cands[0];
  }

  /*
    用账号池执行一次上游调用。
    fn({ acc, token, baseUrl }) => Response
    失败（401/403/429/5xx）自动换下一个账号。最多试 n 个账号。
  */
  async function withFailover(fn, { maxAttempts = 3, tried = null } = {}) {
    const exclude = new Set();
    const attempts = [];
    let lastErr = null;

    for (let i = 0; i < maxAttempts; i++) {
      const acc = pick(exclude);
      if (!acc) break;
      exclude.add(acc.id);

      try {
        const up = await getUpstream(acc, false);
        const r = await fn({ acc, token: up.token, baseUrl: up.baseUrl });
        attempts.push({ acc: acc.label, status: r.status });

        // 2xx / 4xx(非鉴权) 都算这个账号可用
        if (r.status < 500 && r.status !== 401 && r.status !== 403 && r.status !== 429) {
          store.recordUsage(acc.id, {});
          return { r, acc, attempts };
        }

        // 鉴权失败：尝试强制刷新一次再试
        if (r.status === 401 || r.status === 403) {
          await r.text().catch(() => {});
          try {
            const up2 = await getUpstream(acc, true);
            const r2 = await fn({ acc, token: up2.token, baseUrl: up2.baseUrl });
            attempts.push({ acc: acc.label, status: r2.status, retried: true });
            if (r2.status < 500 && r2.status !== 401 && r2.status !== 403) {
              store.recordUsage(acc.id, {});
              return { r: r2, acc, attempts };
            }
            lastErr = new Error('upstream ' + r2.status + ' after refresh');
          } catch (e) { lastErr = e; }
          store.update(acc.id, { status: 'invalid', lastError: String(lastErr && lastErr.message || lastErr), failCount: (acc.failCount || 0) + 1, cooldownUntil: Date.now() + FAIL_COOLDOWN_MS });
        } else if (r.status === 429) {
          store.update(acc.id, { cooldownUntil: Date.now() + 30 * 1000, lastError: 'rate limited (429)' });
          lastErr = new Error('upstream 429');
        } else {
          store.update(acc.id, { cooldownUntil: Date.now() + 15 * 1000, lastError: 'upstream ' + r.status });
          lastErr = new Error('upstream ' + r.status);
        }
        await r.text().catch(() => {});
      } catch (e) {
        lastErr = e;
        attempts.push({ acc: acc.label, error: String(e.message || e) });
        store.recordUsage(acc.id, { error: true });
      }
    }

    throw Object.assign(lastErr || new Error('no usable account'), { attempts });
  }

  /* ---------------- 启动时迁移 ---------------- */

  function bootstrap() {
    const existing = store.list();
    if (existing.length) return existing;
    const legacy = path.join(cfg.appDir, 'auth-v2.dat');
    if (fs.existsSync(legacy)) {
      let email = null;
      try { email = readHost({ authFile: legacy }).email; } catch {}
      const acc = store.add({ label: '默认账号', email, authFile: legacy });
      log('bootstrapped default account from auth-v2.dat', { email });
      return [acc];
    }
    return [];
  }

  /* 定时巡检：快过期的提前续、过期的标记 */
  function startWatcher(intervalMs = 10 * 60 * 1000) {
    const t = setInterval(async () => {
      for (const a of store.list()) {
        if (!a.enabled) continue;
        try {
          const h = readHost(a);
          const left = h.exp - Date.now();
          if (cfg.autoRefresh !== false && h.exp && left > 0 && left < REFRESH_MARGIN_MS) {
            log('watcher: refreshing soon-to-expire account', { acc: a.label, leftMin: Math.round(left / 60000) });
            await refreshHost(a, 'watcher');
          } else if (h.exp && left <= 0) {
            store.update(a.id, { status: 'expired', lastError: 'host token expired' });
          } else if (cfg.autoRefresh !== false && h.exp && left < 24 * 3600 * 1000) {
            store.update(a.id, { status: 'expiring' });
          } else if (h.exp) {
            store.update(a.id, { status: 'ok' });
          }
        } catch (e) {
          store.update(a.id, { status: 'invalid', lastError: String(e.message || e) });
        }
      }
    }, intervalMs);
    t.unref?.();
    return t;
  }

  return {
    bootstrap,
    readHost,
    writeHost,
    refreshHost,
    ensureHost,
    getUpstream,
    mintOnceRaw,
    pick,
    withFailover,
    startWatcher,
    authPathOf
  };
}