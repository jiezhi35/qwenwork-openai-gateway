import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import crypto from 'node:crypto';
import os from 'node:os';
import { fileURLToPath } from 'node:url';

import { makeCrypt, jwtPeek } from './lib/crypt.mjs';
import { makeKeyStore, makeAccountStore, makeRequestLog, makeSessionStore } from './lib/store.mjs';
import { makeAccounts } from './lib/accounts.mjs';
import { makeModels, countRequestTokens } from './lib/models.mjs';
import { makeWebLogin } from './lib/weblogin.mjs';
import { makeOAuthLogin } from './lib/oauthlogin.mjs';

const DIR = path.dirname(fileURLToPath(import.meta.url));
const LOGDIR = path.join(DIR, 'logs');
const DATA_DIR = path.join(DIR, 'data');
const PUBLIC_DIR = path.join(DIR, 'public');
for (const d of [LOGDIR, DATA_DIR]) fs.mkdirSync(d, { recursive: true });

const CFG_PATH = path.join(DIR, 'config.json');
const MK_PATH = path.join(DIR, 'masterkey.hex');

function defaultAppDir() {
  if (process.platform === 'win32') return path.join(process.env.APPDATA || '', 'QwenWorkCN');
  if (process.platform === 'darwin') return path.join(os.homedir(), 'Library', 'Application Support', 'QwenWorkCN');
  return path.join(os.homedir(), '.config', 'QwenWorkCN');
}

const DEFAULTS = {
  listen: '0.0.0.0',
  ipv6: true,
  port: 18200,
  apiKey: '',
  requireClientKey: true,
  gateway: 'https://gateway.qwenwork.cn',
  mintPath: '/api/desktop-sessions',
  baseUrlFallback: 'https://api9.qwenwork.cn',
  defaultModel: 'flash',
  mapUnknownModelToDefault: true,
  modelCacheHours: 6,
  modelAliases: {},
  appDir: '',
  dataDir: '',
  autoRefresh: true,
  oauthTokenPaths: ['/auth/oauth/token', '/oauth2/token'],
  retryOn429: 2,
  failoverAttempts: 3,
  adminPassword: '',
  upstream: {
    'x-mm-client-request-source': 'qwenwork_desktop',
    'x-mm-device-type': 'windows',
    'User-Agent': 'QwenWorkCN/2.4.7'
  }
};

function stripBom(s) { return s.charCodeAt(0) === 0xfeff ? s.slice(1) : s; }

function writeCfg(cfg) {
  try {
    const tmp = CFG_PATH + '.tmp-' + process.pid;
    fs.writeFileSync(tmp, JSON.stringify(cfg, null, 2), 'utf8');
    fs.renameSync(tmp, CFG_PATH);
  } catch (e) { console.error('[cfg] write failed', e.message); }
}

const DEFAULT_ALIASES = {
  'gpt-4o': 'pro', 'gpt-4o-mini': 'flash', 'gpt-4.1': 'pro', 'gpt-4.1-mini': 'flash',
  'o1': 'pro', 'o3': 'pro', 'o4-mini': 'flash',
  'claude-3-5-sonnet': 'qwen4-max', 'claude-sonnet-4': 'qwen4-max', 'claude-3-5-haiku': 'flash',
  'gemini-2.5-pro': 'qwen3.8-max-preview', 'gemini-2.5-flash': 'qwen3.8-flash',
  'deepseek-chat': 'deepseek-flash', 'deepseek-reasoner': 'deepseek-v4-pro',
  'glm-4': 'glm-5.3', 'kimi': 'kimi-k3.1-pro'
};

function loadCfg() {
  let raw = {};
  if (fs.existsSync(CFG_PATH)) raw = JSON.parse(stripBom(fs.readFileSync(CFG_PATH, 'utf8')));
  const cfg = { ...DEFAULTS, ...raw, upstream: { ...DEFAULTS.upstream, ...(raw.upstream || {}) } };
  if (!cfg.appDir) cfg.appDir = defaultAppDir();
  cfg.dataDir = cfg.dataDir ? path.resolve(cfg.dataDir) : DATA_DIR;
  fs.mkdirSync(cfg.dataDir, { recursive: true });
  let dirty = false;
  if (!cfg.apiKey) { cfg.apiKey = 'sk-qwenwork-' + crypto.randomBytes(16).toString('hex'); dirty = true; }
  if (!cfg.adminPassword) { cfg.adminPassword = crypto.randomBytes(9).toString('base64url'); dirty = true; }
  if (!cfg.modelAliases || !Object.keys(cfg.modelAliases).length) { cfg.modelAliases = { ...DEFAULT_ALIASES }; dirty = true; }
  if (dirty) writeCfg(cfg);
  return cfg;
}

const CFG = loadCfg();

function log(...a) {
  const line = '[' + new Date().toISOString() + '] ' + a.map(x => typeof x === 'string' ? x : JSON.stringify(x)).join(' ');
  console.log(line);
  try { fs.appendFileSync(path.join(LOGDIR, 'proxy.log'), line + '\n'); } catch {}
}

const crypt = makeCrypt({ appDir: CFG.appDir, mkPath: MK_PATH });
const keys = makeKeyStore(CFG.dataDir);
const accountStore = makeAccountStore(CFG.dataDir);
const reqlog = makeRequestLog({ dir: CFG.dataDir, capacity: 800 });
const sessions = makeSessionStore(CFG.dataDir);

const accounts = makeAccounts({ cfg: CFG, crypt, store: accountStore, log });
accounts.bootstrap();
accounts.startWatcher(10 * 60 * 1000);

/* 余额缓存（5 分钟），避免每次面板刷新都打上游 */
let balCache = { at: 0, balance: null, admission: null };
async function getBalance(force) {
  if (!force && balCache.balance != null && Date.now() - balCache.at < 5 * 60 * 1000) return balCache;
  try {
    let lastErr = null, got = false;
    const seen = new Set();
    for (let i = 0; i < 3 && !got; i++) {
      const acc = accounts.pick(seen);
      if (!acc) break;
      seen.add(acc.id);
      try {
        const host = accounts.readHost(acc);
        const r = await fetch(CFG.gateway.replace(/\/+$/, '') + '/api/v1/adapter/user/balance', {
          headers: { Authorization: 'Bearer ' + host.token, Accept: 'application/json', ...CFG.upstream }
        });
        if (!r.ok) { lastErr = 'HTTP ' + r.status; await r.text().catch(() => {}); continue; }
        const j = await r.json();
        balCache = {
          at: Date.now(),
          balance: (j && j.data && j.data.balance) ?? null,
          freezeCredit: (j && j.data && j.data.freeze_credit) ?? 0,
          admission: (j && j.data && j.data.admission) || null,
          err: null
        };
        got = true;
      } catch (e) { lastErr = String(e.message || e); }
    }
    if (!got) balCache = { at: Date.now(), balance: balCache.balance, freezeCredit: balCache.freezeCredit, admission: balCache.admission, err: lastErr };
  } catch (e) {
    balCache = { at: Date.now(), balance: balCache.balance, freezeCredit: balCache.freezeCredit, admission: balCache.admission, err: String(e.message || e) };
  }
  return balCache;
}

/* 重启后把历史请求读回来，图表和统计不清零 */
const restored = reqlog.restore(800);
if (restored) log('request history restored', { rows: restored });

const models = makeModels({ cfg: CFG, accounts, log });
const weblogin = makeWebLogin({ cfg: CFG, log, dataDir: CFG.dataDir });

/* ---- 找本机浏览器（OAuth 登录要用真浏览器跑 qwenwork 自己的授权页）---- */
function findChromium() {
  const cands = [
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
    process.env.LOCALAPPDATA ? path.join(process.env.LOCALAPPDATA, 'Google\\Chrome\\Application\\chrome.exe') : '',
    'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
    'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
    process.env.PROGRAMFILES ? path.join(process.env.PROGRAMFILES, 'Microsoft\\Edge\\Application\\msedge.exe') : '',
    process.env['PROGRAMFILES(X86)'] ? path.join(process.env['PROGRAMFILES(X86)'], 'Microsoft\\Edge\\Application\\msedge.exe') : ''
  ].filter(Boolean);
  for (const p of cands) { try { if (fs.existsSync(p)) return p; } catch {} }
  return null;
}
const CHROMIUM = findChromium();
log('chromium probe', { path: CHROMIUM || '(none)' });

const oauthlogin = makeOAuthLogin({
  cfg: CFG,
  log,
  chromium: CHROMIUM,
  profileDir: path.join(CFG.dataDir, 'chrome-oauth'),
  port: 9334
});
/* ---------------- HTTP 工具 ---------------- */

function readBody(req, limit = 64 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', c => {
      size += c.length;
      if (size > limit) { reject(new Error('body too large')); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

function sendJson(res, code, obj) {
  const buf = Buffer.from(JSON.stringify(obj), 'utf8');
  res.writeHead(code, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': buf.length,
    'Cache-Control': 'no-store'
  });
  res.end(buf);
}

function errObj(code, msg, type) {
  return { error: { message: msg || code, type: type || code, code } };
}

function parseCookies(req) {
  const out = {};
  const raw = req.headers.cookie || '';
  for (const part of raw.split(';')) {
    const i = part.indexOf('=');
    if (i < 0) continue;
    out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  }
  return out;
}

function bearerOf(req) {
  const h = req.headers.authorization || '';
  const m = /^Bearer\s+(.+)$/i.exec(h);
  return m ? m[1].trim() : '';
}

/* OpenAI 客户端鉴权：config.apiKey 或任一未吊销的 API Key */
function clientKeyOk(req) {
  if (CFG.requireClientKey === false) return { ok: true, keyId: null, keyName: '(disabled)' };
  const t = bearerOf(req) || String(req.headers['x-api-key'] || '') || String(req.query?.api_key || '');
  if (!t) return { ok: false };
  if (t === CFG.apiKey) return { ok: true, keyId: 'master', keyName: 'master' };
  const rec = keys.verify(t);
  if (rec) return { ok: true, keyId: rec.id, keyName: rec.name };
  return { ok: false };
}

/* 面板/管理 API 鉴权：session cookie 或 bearer(adminPassword / master apiKey) */
function adminOk(req) {
  const sid = parseCookies(req)['qw_sid'];
  const s = sessions.get(sid);
  if (s) return { ok: true, via: 'session', user: s.user };
  const t = bearerOf(req);
  if (t && t === CFG.adminPassword) return { ok: true, via: 'password' };
  if (t && t === CFG.apiKey) return { ok: true, via: 'masterkey' };
  return { ok: false };
}

/* ---------------- 静态文件 ---------------- */

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
  '.map': 'application/json'
};

function serveStatic(req, res, relPath) {
  let p = decodeURIComponent(relPath).replace(/^\/+/, '');
  if (!p || p.endsWith('/')) p += 'index.html';
  const abs = path.resolve(PUBLIC_DIR, p);
  if (!abs.startsWith(PUBLIC_DIR)) { res.writeHead(403); return res.end('forbidden'); }
  if (!fs.existsSync(abs) || !fs.statSync(abs).isFile()) {
    // SPA fallback
    const idx = path.join(PUBLIC_DIR, 'index.html');
    if (fs.existsSync(idx)) {
      const buf = fs.readFileSync(idx);
      res.writeHead(200, { 'Content-Type': MIME['.html'], 'Content-Length': buf.length });
      return res.end(buf);
    }
    res.writeHead(404); return res.end('not found');
  }
  const ext = path.extname(abs).toLowerCase();
  const buf = fs.readFileSync(abs);
  const noCache = ['.html', '.js', '.mjs', '.css'].includes(ext);
  res.writeHead(200, {
    'Content-Type': MIME[ext] || 'application/octet-stream',
    'Content-Length': buf.length,
    'Cache-Control': noCache ? 'no-store, must-revalidate' : 'public, max-age=3600'
  });
  res.end(buf);
}

/* ---------------- SSE 广播（面板实时） ---------------- */

const sseClients = new Set();

function broadcast(event, data) {
  const payload = 'event: ' + event + '\ndata: ' + JSON.stringify(data) + '\n\n';
  for (const c of sseClients) {
    try { c.write(payload); } catch { sseClients.delete(c); }
  }
}

setInterval(() => {
  for (const c of sseClients) { try { c.write(': ping\n\n'); } catch { sseClients.delete(c); } }
}, 20000).unref?.();
/* ---------------- 上游调用 ---------------- */

function buildHeaders(token, stream, extra) {
  return {
    ...CFG.upstream,
    ...(extra || {}),
    Authorization: 'Bearer ' + token,
    'Content-Type': 'application/json',
    Accept: stream ? 'text/event-stream' : 'application/json'
  };
}

async function callUpstream({ baseUrl, token }, pathname, bodyBuf, { stream }) {
  return fetch(baseUrl + pathname, {
    method: 'POST',
    headers: buildHeaders(token, stream),
    body: bodyBuf
  });
}

function withRetry429(fn, max) {
  return async () => {
    let r = await fn();
    for (let i = 0; i < max; i++) {
      if (r.status !== 429 && r.status < 500) break;
      await r.text().catch(() => {});
      const wait = 700 * (i + 1) + Math.floor(Math.random() * 400);
      log('retry after ' + r.status, { wait });
      await new Promise(res => setTimeout(res, wait));
      r = await fn();
    }
    return r;
  };
}

/* ---------------- token 统计 ---------------- */

function sumUsage(usage) {
  if (!usage || typeof usage !== 'object') return { prompt: 0, completion: 0, total: 0 };
  const prompt = Number(usage.prompt_tokens ?? usage.input_tokens ?? 0) || 0;
  const completion = Number(usage.completion_tokens ?? usage.output_tokens ?? 0) || 0;
  const total = Number(usage.total_tokens ?? (prompt + completion)) || 0;
  return { prompt, completion, total };
}

/* 流式响应里抽 usage（有的在最后一个 chunk，有的在 message_delta） */
function extractUsageFromSSE(text) {
  let prompt = 0, completion = 0, total = 0;
  let saw = false;
  for (const line of text.split('\n')) {
    if (!line.startsWith('data:')) continue;
    const payload = line.slice(5).trim();
    if (!payload || payload === '[DONE]') continue;
    try {
      const j = JSON.parse(payload);
      const u = j.usage || (j.message && j.message.usage) || (j.response && j.response.usage);
      if (u) {
        const s = sumUsage(u);
        if (s.prompt) prompt = s.prompt;
        if (s.completion) completion = s.completion;
        if (s.total) total = s.total;
        saw = true;
      }
      // Anthropic 风格
      if (j.type === 'message_start' && j.message && j.message.usage) {
        prompt = Number(j.message.usage.input_tokens) || prompt;
        saw = true;
      }
      if (j.type === 'message_delta' && j.usage) {
        completion = Number(j.usage.output_tokens) || completion;
        saw = true;
      }
    } catch {}
  }
  return { prompt, completion, total: total || (prompt + completion), saw };
}
/* ---------------- 管理 API ---------------- */

async function adminApi(req, res, p, u) {
  const auth = adminOk(req);

  if (p === '/admin/api/login') {
    if (req.method !== 'POST') return sendJson(res, 405, errObj('method_not_allowed', 'POST only'));
    const raw = await readBody(req);
    let o = {};
    try { o = JSON.parse(raw.toString('utf8') || '{}'); } catch { return sendJson(res, 400, errObj('invalid_json', 'bad json')); }
    if (String(o.password || '') !== CFG.adminPassword) {
      await new Promise(r => setTimeout(r, 400));
      return sendJson(res, 401, errObj('invalid_password', '密码不正确'));
    }
    const sid = sessions.create({ user: 'admin', ua: String(req.headers['user-agent'] || '').slice(0, 120) });
    res.setHeader('Set-Cookie', 'qw_sid=' + sid + '; Path=/; HttpOnly; SameSite=Lax; Max-Age=' + (7 * 24 * 3600));
    return sendJson(res, 200, { ok: true });
  }

  if (p === '/admin/api/logout') {
    sessions.destroy(parseCookies(req)['qw_sid']);
    res.setHeader('Set-Cookie', 'qw_sid=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0');
    return sendJson(res, 200, { ok: true });
  }

  if (!auth.ok) return sendJson(res, 401, errObj('unauthorized', '请先登录管理面板'));

  if (p === '/admin/api/me') {
    return sendJson(res, 200, { ok: true, via: auth.via, baseUrl: '/v1', requireClientKey: CFG.requireClientKey });
  }

  /* ---- 总览 ---- */
  if (p === '/admin/api/overview') {
    const accStats = accountStore.statsGlobal();
    const keyStats = keys.statsGlobal();
    const w1h = reqlog.windowStats(3600 * 1000);
    const w24h = reqlog.windowStats(24 * 3600 * 1000);
    const w5m = reqlog.windowStats(5 * 60 * 1000);
    const accountsLive = accountStore.list().map(a => {
      let hostExp = null, hostLeft = null, email = a.email, readable = true, readError = null;
      try {
        const h = accounts.readHost(a);
        hostExp = h.exp || null;
        hostLeft = h.exp ? Math.round((h.exp - Date.now()) / 60000) : null;
        email = email || h.email || null;
      } catch (e) { readable = false; readError = String(e.message || e); }
      return {
        id: a.id, label: a.label, email, enabled: a.enabled, status: a.status,
        readable, readError,
        hostExpiresAt: hostExp ? new Date(hostExp).toISOString() : null,
        hostRemainingMinutes: hostLeft,
        lastOkAt: a.lastOkAt, lastFailAt: a.lastFailAt, lastError: a.lastError,
        failCount: a.failCount || 0, cooldownUntil: a.cooldownUntil || 0,
        usage: a.usage || {}
      };
    });
    const bal = await getBalance(false);
    return sendJson(res, 200, {
      ok: true,
      uptimeSec: Math.round(process.uptime()),
      balance: bal.balance,
      balanceUnit: '积分',
      freezeCredit: bal.freezeCredit ?? 0,
      balanceAt: bal.at,
      accounts: { total: accStats.accounts, enabled: accStats.enabled, ok: accStats.ok, expired: accStats.expired, invalid: accStats.invalid, list: accountsLive },
      keys: keyStats,
      windows: { m5: w5m, h1: w1h, h24: w24h },
      series: reqlog.series(60),
      byModel: reqlog.byModel(),
      byAccount: reqlog.byAccount(),
      recent: reqlog.recent(50)
    });
  }

  /* ---- 实时事件流 ---- */
  if (p === '/admin/api/stream') {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no'
    });
    res.write(': connected\n\n');
    const bal0 = await getBalance(false);
    const snap = {
      balance: bal0.balance, balanceUnit: '积分', freezeCredit: bal0.freezeCredit || 0,
      windows: { m5: reqlog.windowStats(5 * 60 * 1000), h1: reqlog.windowStats(3600 * 1000) },
      series: reqlog.series(60),
      accounts: accountStore.list().map(a => ({ id: a.id, label: a.label, status: a.status, usage: a.usage })),
      recent: reqlog.recent(30)
    };
    res.write('event: snapshot\ndata: ' + JSON.stringify(snap) + '\n\n');
    sseClients.add(res);
    req.on('close', () => sseClients.delete(res));
    return;
  }

  /* ---- 账号登录通道（真浏览器 OAuth2 授权码，扫码 / 验证码 / SSO 全在这一个页面） ---- */
  if (p === '/admin/api/login/browser/start' && req.method === 'POST') {
    if (!CHROMIUM) return sendJson(res, 400, errObj('no_browser', '没找到 Chrome / Edge，装一个再试'));
    const raw = await readBody(req);
    let o = {};
    try { o = JSON.parse(raw.toString('utf8') || '{}'); } catch {}
    try {
      const r = await oauthlogin.start({ useHeadless: o.headless !== false });
      return sendJson(res, 200, { ok: true, ...r });
    } catch (e) {
      log('browser login start failed', String(e.message || e));
      return sendJson(res, 502, errObj('start_failed', String(e.message || e)));
    }
  }

  if (p === '/admin/api/login/browser/state' && req.method === 'GET') {
    const withShot = u.searchParams.get('shot') === '1';
    try {
      const s = await oauthlogin.status(withShot);
      return sendJson(res, 200, { ok: true, ...s });
    } catch (e) {
      return sendJson(res, 502, errObj('state_failed', String(e.message || e)));
    }
  }

  if (p === '/admin/api/login/browser/input' && req.method === 'POST') {
    const raw = await readBody(req);
    let o = {};
    try { o = JSON.parse(raw.toString('utf8') || '{}'); } catch {}
    try {
      const V = oauthlogin.viewport || { w: 480, h: 720 };
      // 面板传的是相对比例 rx/ry（0~1），比传绝对像素稳：截图被 CSS 缩放过也不会错位
      const hasRel = o.rx !== undefined || o.ry !== undefined;
      const px = hasRel ? Math.round((Number(o.rx) || 0) * V.w) : Math.round(Number(o.x) || 0);
      const py = hasRel ? Math.round((Number(o.ry) || 0) * V.h) : Math.round(Number(o.y) || 0);
      if (o.action === 'click') {
        await oauthlogin.click(px, py, { clickCount: Number(o.count) || 1 });
        if (o.text) { await new Promise(r => setTimeout(r, 140)); await oauthlogin.typeText(String(o.text)); }
      } else if (o.action === 'type') {
        if (o.text === undefined) return sendJson(res, 400, errObj('bad_action', 'type 需要 text'));
        if (hasRel || o.x !== undefined) { await oauthlogin.click(px, py); await new Promise(r => setTimeout(r, 140)); }
        await oauthlogin.typeText(String(o.text));
      } else if (o.action === 'clickText') {
        const want = String(o.text || '').slice(0, 40);
        if (!want) return sendJson(res, 400, errObj('bad_action', 'clickText 需要 text'));
        const box = await oauthlogin.evaluate(`(()=>{
          const W=${JSON.stringify(want)};
          const sel='button,a,[role="button"],div,span,li,label,td,p';
          const all=[...document.querySelectorAll(sel)].filter(e=>{
            const r=e.getBoundingClientRect();
            return r.width>0 && r.height>0 && r.top<=(innerHeight+200);
          });
          const pick=all.find(e=>{ const s=((e.innerText||'').replace(/\\s+/g,' ')).trim(); return s===W; })
                  || all.find(e=>{ const s=((e.innerText||'').replace(/\\s+/g,' ')).trim(); return s && s.length<=40 && s.includes(W); });
          if(!pick) return null;
          pick.scrollIntoView({block:'center'});
          const r=pick.getBoundingClientRect();
          return {x:Math.round(r.left+r.width/2), y:Math.round(r.top+r.height/2), w:Math.round(r.width), h:Math.round(r.height), tag:pick.tagName, text:((pick.innerText||'').replace(/\\s+/g,' ')).trim().slice(0,40)};
        })()`);
        if (!box) return sendJson(res, 404, errObj('not_found', '页面上没找到可点的：' + want));
        await oauthlogin.click(box.x, box.y);
        return sendJson(res, 200, { ok: true, hit: box });
      } else if (o.action === 'typeInto') {
        const want = String(o.text === undefined ? '' : o.text);
        const hint = String(o.hint || '').slice(0, 30);
        const box = await oauthlogin.evaluate(`(()=>{
          const H=${JSON.stringify(hint)};
          const ins=[...document.querySelectorAll('input,textarea')].filter(e=>{
            const r=e.getBoundingClientRect();
            return r.width>0 && r.height>0 && !e.disabled && e.type!=='hidden';
          });
          const pick = (H && (ins.find(e=>(e.placeholder||'').includes(H)) || ins.find(e=>(e.getAttribute('aria-label')||'').includes(H)))) || ins[0];
          if(!pick) return null;
          pick.scrollIntoView({block:'center'});
          pick.focus();
          const r=pick.getBoundingClientRect();
          return {x:Math.round(r.left+r.width/2), y:Math.round(r.top+r.height/2), ph:pick.placeholder||'', tag:pick.tagName};
        })()`);
        if (!box) return sendJson(res, 404, errObj('not_found', '页面上没有可输入的框'));
        await oauthlogin.click(box.x, box.y);
        await new Promise(r => setTimeout(r, 160));
        if (want) await oauthlogin.typeText(want);
        return sendJson(res, 200, { ok: true, hit: box });
      } else if (o.action === 'check') {
        // 这类页面的勾选框是 1x1 隐藏 input + 伪元素画框，物理点击打不中，只能走 DOM click()
        const idx = (o.index === undefined || o.index === null || o.index === '') ? -1 : Number(o.index);
        const chk = await oauthlogin.evaluate(`(()=>{
          const ins=[...document.querySelectorAll('input[type="checkbox"],input[type="radio"]')];
          const out=[];
          if (${Number.isFinite(idx) ? idx : -1} < 0) {
            ins.forEach((el,i)=>{ if(!el.checked){ try{ el.click(); }catch(e){} } out.push({i, checked:!!el.checked, name:el.name||''}); });
          } else {
            const el = ins[${Number.isFinite(idx) ? idx : 0}];
            if (!el) return null;
            try { el.click(); } catch(e) { return [{i:${Number.isFinite(idx) ? idx : 0}, err:String(e.message||e)}]; }
            out.push({i:${Number.isFinite(idx) ? idx : 0}, checked:!!el.checked, name:el.name||''});
          }
          return out;
        })()`);
        return sendJson(res, 200, { ok: true, boxes: chk || [] });
      } else if (o.action === 'key') {
        await oauthlogin.key(String(o.name || 'Enter'));
      } else if (o.action === 'scroll') {
        await oauthlogin.scroll(px, py, Number(o.dy) || 320);
      } else if (o.action === 'goto') {
        await oauthlogin.navigate(String(o.url || ''));
      } else {
        return sendJson(res, 400, errObj('bad_action', 'action 只能是 click / type / key / scroll / goto'));
      }
      return sendJson(res, 200, { ok: true, x: px, y: py, vw: V.w, vh: V.h });
    } catch (e) {
      return sendJson(res, 502, errObj('input_failed', String(e.message || e)));
    }
  }

  if (p === '/admin/api/login/browser/buttons' && req.method === 'GET') {
    try {
      const found = await oauthlogin.evaluate(`(()=>{
        const out=[];
        const seen=new Set();
        document.querySelectorAll('button,a,[role="button"],input[type="submit"],input[type="button"],label,li,td,span,div').forEach(e=>{
          const r=e.getBoundingClientRect();
          if(r.width<8||r.height<8||r.top>innerHeight+400) return;
          const t=((e.innerText||e.value||'').replace(/\\s+/g,' ')).trim();
          if(!t||t.length>26) return;
          if(seen.has(t)) return;
          if([...e.children].some(c=>(((c.innerText||'').replace(/\\s+/g,' ')).trim())===t)) return;
          seen.add(t);
          out.push({text:t, tag:e.tagName, x:Math.round(r.left+r.width/2), y:Math.round(r.top+r.height/2), w:Math.round(r.width), h:Math.round(r.height)});
        });
        const inputs=[];
        document.querySelectorAll('input,textarea').forEach(e=>{
          const r=e.getBoundingClientRect();
          if(r.width<4||r.height<4) return;
          inputs.push({
            type:(e.getAttribute('type')||e.tagName||'text').toLowerCase(),
            placeholder:(e.placeholder||'').slice(0,30),
            name:(e.name||e.id||'').slice(0,30),
            value:String(e.value||'').slice(0,40),
            checked: e.type==='checkbox'||e.type==='radio' ? !!e.checked : undefined,
            x:Math.round(r.left+r.width/2), y:Math.round(r.top+r.height/2), w:Math.round(r.width), h:Math.round(r.height)
          });
        });
        return {out, inputs, title:(document.title||'').slice(0,60)};
      })()`);
      return sendJson(res, 200, {
        ok: true, vw: oauthlogin.viewport.w, vh: oauthlogin.viewport.h,
        title: (found && found.title) || '',
        items: (found && found.out) || [],
        inputs: (found && found.inputs) || []
      });
    } catch (e) {
      return sendJson(res, 502, errObj('buttons_failed', String(e.message || e)));
    }
  }

  if (p === '/admin/api/login/browser/attach' && req.method === 'POST') {
    const raw = await readBody(req);
    let o = {};
    try { o = JSON.parse(raw.toString('utf8') || '{}'); } catch {}
    let t;
    try { t = oauthlogin.take(); }
    catch (e) { return sendJson(res, 400, errObj('not_ready', String(e.message || e))); }
    try {
      const id = 'acc_' + crypto.randomBytes(8).toString('hex');
      const dir = path.join(CFG.dataDir, 'auth');
      fs.mkdirSync(dir, { recursive: true });
      const authFile = path.join(dir, id + '.dat');
      const authObj = {
        schemaVersion: 3,
        provider: 'qwenwork',
        authRealm: 'standard',
        loginMethod: 'browser',
        refreshStrategy: 'oauth_web_identity',
        token: t.token,
        accessToken: t.token,
        refreshToken: t.refreshToken,
        tokenType: t.tokenType || 'Bearer',
        scope: t.scope || '',
        expiresAt: new Date(t.expiresAt || Date.now() + 3600e3).toISOString(),
        obtainedAt: new Date().toISOString(),
        oauthClientId: 'qwenwork-desktop-app',
        identityVersion: 1,
        sub: t.sub || '',
        email: t.email || '',
        endpoints: {
          protocol: 'native-oauth',
          authOrigin: 'https://qwenwork.cn',
          oauthOrigin: 'https://qwenwork.cn',
          apiOrigin: 'https://qwenwork.cn'
        }
      };
      crypt.writeAuthFile(authFile, authObj);
      const acc = accountStore.add({
        label: o.label || t.email || ('网页登录 ' + new Date().toLocaleString('zh-CN')),
        email: t.email || null,
        authFile
      });
      log('account added via oauth', { id: acc.id, email: t.email || '(none)', hasRefresh: !!t.refreshToken });
      // 立刻试一次完整链路（拿 MaaS token），失败也不挡账号落地
      let probe = null;
      try {
        const up = await accounts.getUpstream(accountStore.get(acc.id), true);
        probe = { ok: true, baseUrl: up.baseUrl, expiresAt: new Date(up.upstreamExp).toISOString() };
      } catch (e) {
        probe = { ok: false, error: String(e.message || e) };
      }
      await oauthlogin.cancel().catch(() => {});
      return sendJson(res, 200, { ok: true, account: accountStore.get(acc.id), probe, hasRefresh: !!t.refreshToken });
    } catch (e) {
      log('browser login attach failed', String(e.message || e));
      return sendJson(res, 500, errObj('attach_failed', String(e.message || e)));
    }
  }

  if (p === '/admin/api/login/browser/cancel' && req.method === 'POST') {
    await oauthlogin.cancel().catch(() => {});
    return sendJson(res, 200, { ok: true });
  }

  /* ---- 账号登录通道（网页扫码 / 短信） ---- */
  if (p === '/admin/api/login/qr/create' && req.method === 'POST') {
    try {
      const q = await weblogin.createQr();
      return sendJson(res, 200, { ok: true, ...q });
    } catch (e) {
      log('qr create failed', String(e.message || e));
      return sendJson(res, 502, errObj('qr_create_failed', String(e.message || e)));
    }
  }

  if (p === '/admin/api/login/qr/poll' && req.method === 'POST') {
    const raw = await readBody(req);
    let o = {};
    try { o = JSON.parse(raw.toString('utf8') || '{}'); } catch {}
    if (!o.localId) return sendJson(res, 400, errObj('missing_localId', '需要 localId'));
    try {
      const r = await weblogin.pollQr(String(o.localId));
      return sendJson(res, 200, { ok: true, ...r });
    } catch (e) {
      return sendJson(res, 502, errObj('qr_poll_failed', String(e.message || e)));
    }
  }

  /* 二维码图片代理：只放行 api.qrserver.com，避免前端跨域与 CSP 问题 */
  if (p === '/admin/api/login/qr/img') {
    const data = u.searchParams.get('data') || '';
    if (!data) { res.writeHead(400); return res.end('missing data'); }
    try {
      const target = 'https://api.qrserver.com/v1/create-qr-code/?size=232x232&margin=1&ecc=M&data=' + encodeURIComponent(data);
      const r = await fetch(target, { headers: { 'User-Agent': 'qwenwork-gateway' } });
      if (!r.ok) { res.writeHead(502); return res.end('qr service ' + r.status); }
      const buf = Buffer.from(await r.arrayBuffer());
      res.writeHead(200, { 'Content-Type': r.headers.get('content-type') || 'image/png', 'Content-Length': buf.length, 'Cache-Control': 'no-store' });
      return res.end(buf);
    } catch (e) {
      res.writeHead(502); return res.end('qr proxy failed: ' + String(e.message || e));
    }
  }

  if (p === '/admin/api/login/sms/send' && req.method === 'POST') {
    const raw = await readBody(req);
    let o = {};
    try { o = JSON.parse(raw.toString('utf8') || '{}'); } catch {}
    const phone = String(o.phone || '').trim();
    if (!/^1\d{10}$/.test(phone)) return sendJson(res, 400, errObj('bad_phone', '手机号要 11 位、以 1 开头'));
    try {
      const r = await weblogin.sendSms(o.localId ? String(o.localId) : '', phone, o.captchaToken || '');
      return sendJson(res, 200, { ok: true, ...r });
    } catch (e) {
      const st = Number(e.status) || 502;
      return sendJson(res, st >= 400 && st < 600 ? st : 502, errObj('sms_send_failed', String(e.message || e)));
    }
  }

  if (p === '/admin/api/login/sms/verify' && req.method === 'POST') {
    const raw = await readBody(req);
    let o = {};
    try { o = JSON.parse(raw.toString('utf8') || '{}'); } catch {}
    if (!o.localId) return sendJson(res, 400, errObj('missing_localId', '需要 localId'));
    const code = String(o.code || '').trim();
    if (!/^\d{4,8}$/.test(code)) return sendJson(res, 400, errObj('bad_code', '验证码是 4~8 位数字'));
    try {
      const r = await weblogin.verifySms(String(o.localId), String(o.phone || ''), code);
      return sendJson(res, 200, { ok: true, ...r });
    } catch (e) {
      const st = Number(e.status) || 502;
      return sendJson(res, st >= 400 && st < 600 ? st : 502, errObj('sms_verify_failed', String(e.message || e)));
    }
  }

  /* ---- 账号 ---- */
  if (p === '/admin/api/accounts' && req.method === 'GET') {
    return sendJson(res, 200, {
      ok: true,
      accounts: accountStore.list().map(a => {
        let hostExp = null, email = a.email;
        let readable = true, readError = null;
        try {
          const h = accounts.readHost(a);
          hostExp = h.exp ? new Date(h.exp).toISOString() : null;
          email = email || h.email || null;
        } catch (e) { readable = false; readError = String(e.message || e); }
        return {
          id: a.id, label: a.label, email, authFile: a.authFile, enabled: a.enabled,
          status: a.status, readable, readError,
          hostExpiresAt: hostExp,
          hostRemainingHours: hostExp ? Math.round((Date.parse(hostExp) - Date.now()) / 36e5 * 10) / 10 : null,
          lastOkAt: a.lastOkAt, lastFailAt: a.lastFailAt, lastError: a.lastError,
          failCount: a.failCount || 0, cooldownUntil: a.cooldownUntil || 0,
          usage: a.usage || {}, createdAt: a.createdAt
        };
      })
    });
  }

  if (p === '/admin/api/accounts' && req.method === 'POST') {
    const raw = await readBody(req);
    let o = {};
    try { o = JSON.parse(raw.toString('utf8') || '{}'); } catch { return sendJson(res, 400, errObj('invalid_json', 'bad json')); }
    if (!o.authFile) return sendJson(res, 400, errObj('missing_authFile', '需要 authFile 路径（auth-v2.dat 的绝对路径）'));
    const abs = path.resolve(String(o.authFile));
    if (!fs.existsSync(abs)) return sendJson(res, 400, errObj('not_found', '文件不存在: ' + abs));
    let email = null;
    try { email = accounts.readHost({ authFile: abs }).email; } catch (e) {
      return sendJson(res, 400, errObj('decrypt_failed', '解不开这个 auth 文件: ' + String(e.message || e)));
    }
    const acc = accountStore.add({ label: o.label || path.basename(path.dirname(abs)), email, authFile: abs });
    log('account added', { id: acc.id, label: acc.label, email });
    return sendJson(res, 200, { ok: true, account: acc });
  }

  const acMatch = p.match(/^\/admin\/api\/accounts\/([^/]+)$/);
  if (acMatch) {
    const id = decodeURIComponent(acMatch[1]);
    if (req.method === 'PATCH' || req.method === 'PUT') {
      const raw = await readBody(req);
      let o = {};
      try { o = JSON.parse(raw.toString('utf8') || '{}'); } catch { return sendJson(res, 400, errObj('invalid_json', 'bad json')); }
      const patch = {};
      if (o.label !== undefined) patch.label = String(o.label);
      if (o.enabled !== undefined) patch.enabled = !!o.enabled;
      if (o.authFile !== undefined) patch.authFile = path.resolve(String(o.authFile));
      const a = accountStore.update(id, patch);
      return a ? sendJson(res, 200, { ok: true, account: a }) : sendJson(res, 404, errObj('not_found', 'no such account'));
    }
    if (req.method === 'DELETE') {
      const ok = accountStore.remove(id);
      return sendJson(res, ok ? 200 : 404, { ok });
    }
  }

  const acAction = p.match(/^\/admin\/api\/accounts\/([^/]+)\/(refresh|test|reset)$/);
  if (acAction && req.method === 'POST') {
    const id = decodeURIComponent(acAction[1]);
    const action = acAction[2];
    const acc = accountStore.get(id);
    if (!acc) return sendJson(res, 404, errObj('not_found', 'no such account'));

    if (action === 'reset') {
      accountStore.update(id, { status: 'unknown', failCount: 0, cooldownUntil: 0, lastError: null, tokenCache: null });
      return sendJson(res, 200, { ok: true, reset: true });
    }

    try {
      if (action === 'refresh') {
        const next = await accounts.refreshHost(acc, 'panel');
        const peek = jwtPeek(next.token);
        return sendJson(res, 200, { ok: true, hostExpiresAt: peek.exp ? new Date(peek.exp).toISOString() : next.expiresAt });
      }
      // test：走一遍完整 mint
      const up = await accounts.getUpstream(acc, true);
      return sendJson(res, 200, { ok: true, baseUrl: up.baseUrl, upstreamExpiresAt: new Date(up.upstreamExp).toISOString() });
    } catch (e) {
      return sendJson(res, 500, errObj('action_failed', String(e.message || e)));
    }
  }

  /* ---- API Key ---- */
  if (p === '/admin/api/keys' && req.method === 'GET') {
    return sendJson(res, 200, { ok: true, keys: keys.list(), stats: keys.statsGlobal() });
  }
  if (p === '/admin/api/keys' && req.method === 'POST') {
    const raw = await readBody(req);
    let o = {};
    try { o = JSON.parse(raw.toString('utf8') || '{}'); } catch {}
    const k = keys.create(o.name);
    log('api key created', { id: k.id, name: k.name });
    return sendJson(res, 200, { ok: true, key: k });
  }
  const keyMatch = p.match(/^\/admin\/api\/keys\/([^/]+)$/);
  if (keyMatch) {
    const id = decodeURIComponent(keyMatch[1]);
    if (req.method === 'PATCH' || req.method === 'PUT') {
      const raw = await readBody(req);
      let o = {};
      try { o = JSON.parse(raw.toString('utf8') || '{}'); } catch {}
      const r = o.name !== undefined ? keys.rename(id, String(o.name)) : null;
      return r ? sendJson(res, 200, { ok: true, key: r }) : sendJson(res, 404, errObj('not_found', 'no such key'));
    }
    if (req.method === 'DELETE') {
      return sendJson(res, 200, { ok: keys.remove(id) });
    }
  }
  const keyRevoke = p.match(/^\/admin\/api\/keys\/([^/]+)\/revoke$/);
  if (keyRevoke && req.method === 'POST') {
    const r = keys.revoke(decodeURIComponent(keyRevoke[1]));
    return r ? sendJson(res, 200, { ok: true, key: r }) : sendJson(res, 404, errObj('not_found', 'no such key'));
  }

  /* ---- 模型 ---- */
  if (p === '/admin/api/models' && req.method === 'GET') {
    const list = await models.get();
    return sendJson(res, 200, { ok: true, models: list.map(m => ({ id: m.id, owner: m.owner, note: m.note })) });
  }
  if (p === '/admin/api/models/refresh' && req.method === 'POST') {
    models.invalidate();
    const list = await models.get();
    return sendJson(res, 200, { ok: true, count: list.length });
  }

  /* ---- 请求日志（分页 / 过滤 / 搜索） ---- */
  if (p === '/admin/api/requests') {
    const all = reqlog.recent(800);           // 最新在前
    const q = String(u.searchParams.get('q') || '').trim().toLowerCase();
    const st = String(u.searchParams.get('status') || 'all');   // all | ok | err
    const pageSize = Math.min(200, Math.max(10, Number(u.searchParams.get('pageSize') || 50)));
    const page = Math.max(1, Number(u.searchParams.get('page') || 1));

    let list = all;
    if (st === 'ok') list = list.filter(r => r.status >= 200 && r.status < 400 && !r.error);
    else if (st === 'err') list = list.filter(r => !(r.status >= 200 && r.status < 400 && !r.error));
    if (q) {
      list = list.filter(r => {
        const hay = [r.model, r.accountLabel, String(r.status), r.path].filter(Boolean).join(' ').toLowerCase();
        return hay.includes(q);
      });
    }

    const total = list.length;
    const pages = Math.max(1, Math.ceil(total / pageSize));
    const cur = Math.min(page, pages);
    const slice = list.slice((cur - 1) * pageSize, cur * pageSize);

    return sendJson(res, 200, {
      ok: true,
      requests: slice,
      total, page: cur, pageSize, pages,
      all: all.length
    });
  }
  if (p === '/admin/api/stats') {
    const mins = Math.min(1440, Number(u.searchParams.get('minutes') || 60));
    return sendJson(res, 200, {
      ok: true,
      windows: {
        m5: reqlog.windowStats(5 * 60 * 1000),
        h1: reqlog.windowStats(3600 * 1000),
        h24: reqlog.windowStats(24 * 3600 * 1000)
      },
      series: reqlog.series(mins),
      byModel: reqlog.byModel(),
      byAccount: reqlog.byAccount()
    });
  }

  /* ---- 配置 ---- */
  if (p === '/admin/api/config' && req.method === 'GET') {
    return sendJson(res, 200, {
      ok: true,
      config: {
        listen: CFG.listen, ipv6: CFG.ipv6, port: CFG.port,
        requireClientKey: CFG.requireClientKey,
        defaultModel: CFG.defaultModel, autoRefresh: CFG.autoRefresh,
        retryOn429: CFG.retryOn429, failoverAttempts: CFG.failoverAttempts,
        modelCacheHours: CFG.modelCacheHours,
        appDir: CFG.appDir, dataDir: CFG.dataDir,
        masterKey: CFG.apiKey.slice(0, 12) + '...' + CFG.apiKey.slice(-4)
      }
    });
  }
  if (p === '/admin/api/config' && req.method === 'POST') {
    const raw = await readBody(req);
    let o = {};
    try { o = JSON.parse(raw.toString('utf8') || '{}'); } catch { return sendJson(res, 400, errObj('invalid_json', 'bad json')); }
    const patchable = ['requireClientKey', 'defaultModel', 'autoRefresh', 'retryOn429', 'failoverAttempts', 'modelCacheHours'];
    const onDisk = JSON.parse(stripBom(fs.readFileSync(CFG_PATH, 'utf8')));
    const changed = [];
    for (const k of patchable) {
      if (o[k] !== undefined && o[k] !== CFG[k]) { onDisk[k] = o[k]; CFG[k] = o[k]; changed.push(k); }
    }
    if (changed.length) { writeCfg(onDisk); log('config updated', { changed }); }
    return sendJson(res, 200, { ok: true, changed, restartRequired: changed.some(k => ['listen', 'port'].includes(k)) });
  }

  /* ---- master api key 展示 ---- */
  if (p === '/admin/api/masterkey') {
    return sendJson(res, 200, { ok: true, apiKey: CFG.apiKey });
  }

  return sendJson(res, 404, errObj('not_found', 'unknown admin path: ' + p));
}
/* ---------------- 主路由 ---------------- */

const server = http.createServer(async (req, res) => {
  const t0 = Date.now();
  const u = new URL(req.url, 'http://local');
  const p = u.pathname.replace(/\/+$/, '') || '/';

  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Headers', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET,POST,PATCH,PUT,DELETE,OPTIONS');
  if (req.method === 'OPTIONS') { res.writeHead(204); return res.end(); }

  try {
    /* ---- 面板与管理 API ---- */
    if (p === '/admin' || p.startsWith('/admin/')) {
      if (p.startsWith('/admin/api/')) return await adminApi(req, res, p, u);
      return serveStatic(req, res, p.slice('/admin'.length) || '/');
    }
    if (p === '/ui' || p.startsWith('/ui/')) {
      return serveStatic(req, res, p.slice(3) || '/');
    }
    /* 面板静态资源（/style.css /app.js /favicon.ico …）—— 只放行白名单扩展，避免吃掉 API 路径 */
    if (/^\/[^/]+\.(css|js|mjs|svg|png|ico|webp|woff2|map)$/i.test(p) && fs.existsSync(path.join(PUBLIC_DIR, p.slice(1)))) {
      return serveStatic(req, res, p);
    }

    /* ---- 健康检查 ---- */
    if (p === '/healthz' || p === '/') {
      const accs = accountStore.list();
      const enabled = accs.filter(a => a.enabled);
      const okAcc = enabled.filter(a => a.status === 'ok' || a.status === 'expiring');
      let modelCount = 0;
      try { modelCount = (await models.get()).length; } catch {}
      const w = reqlog.windowStats(3600 * 1000);
      return sendJson(res, okAcc.length ? 200 : 503, {
        status: okAcc.length ? 'ok' : 'degraded',
        endpoint: 'http://' + CFG.listen + ':' + CFG.port + '/v1',
        models: modelCount,
        accounts: { total: accs.length, enabled: enabled.length, usable: okAcc.length },
        last_hour: { requests: w.count, success_rate: w.successRate, tokens: w.totalTokens },
        panel: '/admin',
        uptime_sec: Math.round(process.uptime())
      });
    }

    /* ---- 余额 ---- */
    if (p === '/v1/balance' || p === '/v1/dashboard/billing/subscription' || p === '/dashboard/billing/subscription') {
      try {
        /* /api/v1/adapter/user/balance 吃的是宿主 token，不是 MaaS token */
        const out = await accounts.withFailover(async ({ acc }) => {
          const host = accounts.readHost(acc);
          return fetch(CFG.gateway.replace(/\/+$/, '') + '/api/v1/adapter/user/balance', {
            headers: { Authorization: 'Bearer ' + host.token, Accept: 'application/json', ...CFG.upstream }
          });
        }, { maxAttempts: 3 });
        const j = await out.r.json();
        const bal = (j && j.data && j.data.balance) ?? null;
        if (p === '/v1/balance') {
          return sendJson(res, 200, {
            object: 'balance',
            balance: bal, credit: bal,
            currency: 'credit', unit: '积分',
            freeze_credit: (j && j.data && j.data.freeze_credit) ?? 0,
            account: out.acc.label,
            admission: j && j.data && j.data.admission
          });
        }
        return sendJson(res, 200, {
          object: 'billing_subscription',
          currency: 'credit', unit: '积分',
          hard_limit_usd: bal, soft_limit_usd: bal, system_hard_limit_usd: bal,
          hard_limit: bal, soft_limit: bal,
          freeze_credit: (j && j.data && j.data.freeze_credit) ?? 0,
          access_until: Math.floor(Date.now() / 1000) + 86400 * 30,
          has_payment_method: true
        });
      } catch (e) {
        return sendJson(res, 503, errObj('balance_unavailable', String(e && e.message || e)));
      }
    }

    /* ---- 模型列表 ---- */
    const modelList = await models.get();

    if (p === '/v1/models' || p === '/models') {
      const auth = clientKeyOk(req);
      if (!auth.ok) return sendJson(res, 401, errObj('invalid_api_key', 'Incorrect API key provided.'));
      return sendJson(res, 200, { object: 'list', data: modelList.map(models.toOpenAI) });
    }

    const mm = p.match(/^\/v1\/models\/(.+)$/);
    if (mm && !p.includes('/count_tokens')) {
      const found = modelList.find(x => x.id === decodeURIComponent(mm[1]));
      if (!found) return sendJson(res, 404, errObj('model_not_found', 'The model does not exist.'));
      return sendJson(res, 200, models.toOpenAI(found));
    }

    if (p === '/v1/embeddings' || p === '/embeddings') {
      return sendJson(res, 404, errObj('not_supported', 'this gateway does not provide embeddings'));
    }

    if (p === '/v1/messages/count_tokens') {
      if (req.method !== 'POST') return sendJson(res, 405, errObj('method_not_allowed', 'POST only.'));
      const raw0 = await readBody(req);
      let o0 = {};
      try { o0 = raw0.length ? JSON.parse(raw0.toString('utf8')) : {}; } catch { return sendJson(res, 400, errObj('invalid_json', 'request body is not valid JSON')); }
      return sendJson(res, 200, { input_tokens: countRequestTokens(o0) });
    }

    const POST_ROUTES = ['/v1/chat/completions', '/chat/completions', '/v1/completions', '/v1/responses', '/v1/messages'];
    if (!POST_ROUTES.includes(p)) return sendJson(res, 404, errObj('not_found', 'Unknown path: ' + p));
    if (req.method !== 'POST') return sendJson(res, 405, errObj('method_not_allowed', 'POST only.'));

    const auth = clientKeyOk(req);
    if (!auth.ok) return sendJson(res, 401, errObj('invalid_api_key', 'Incorrect API key provided.'));

    const raw = await readBody(req);
    let obj = {};
    try { obj = raw.length ? JSON.parse(raw.toString('utf8')) : {}; } catch { return sendJson(res, 400, errObj('invalid_json', 'request body is not valid JSON')); }

    if (p !== '/v1/messages') {
      models.normalizeModel(obj, modelList);
      models.applyReasoningPolicy(obj);
    }

    const wantStream = !!obj.stream;
    const bodyBuf = Buffer.from(JSON.stringify(obj), 'utf8');
    const estPrompt = countRequestTokens(obj);
    const upstreamPath = p === '/chat/completions' ? '/v1/chat/completions' : p;
    const reqId = 'req_' + crypto.randomBytes(6).toString('hex');

    let out;
    try {
      out = await accounts.withFailover(async ({ acc, token, baseUrl }) => {
        const call = withRetry429(
          () => callUpstream({ baseUrl, token }, upstreamPath, bodyBuf, { stream: wantStream }),
          Math.max(0, Number(CFG.retryOn429) || 0)
        );
        const r = await call();
        return r;
      }, { maxAttempts: Math.max(1, Number(CFG.failoverAttempts) || 3) });
    } catch (e) {
      const entry = reqlog.push({
        id: reqId, path: p, model: obj.model, status: 502, ms: Date.now() - t0,
        promptTokens: estPrompt, completionTokens: 0, totalTokens: estPrompt,
        accountId: null, accountLabel: null, keyId: auth.keyId, keyName: auth.keyName,
        error: String(e.message || e), attempts: e.attempts || []
      });
      broadcast('request', entry);
      if (auth.keyId && auth.keyId !== 'master') keys.recordUsage(auth.keyId, { promptTokens: estPrompt, totalTokens: estPrompt, error: true });
      log('all accounts failed', { path: p, msg: String(e.message || e), attempts: e.attempts });
      return sendJson(res, 502, errObj('upstream_unavailable', '所有账号都失败了: ' + String(e.message || e)));
    }

    const { r, acc, attempts } = out;
    const ct = r.headers.get('content-type') || 'application/json';

    if (!r.ok) {
      const t = await r.text().catch(() => '');
      const entry = reqlog.push({
        id: reqId, path: p, model: obj.model, status: r.status, ms: Date.now() - t0,
        promptTokens: estPrompt, completionTokens: 0, totalTokens: estPrompt,
        accountId: acc.id, accountLabel: acc.label, keyId: auth.keyId, keyName: auth.keyName,
        error: t.slice(0, 300), attempts
      });
      broadcast('request', entry);
      if (auth.keyId && auth.keyId !== 'master') keys.recordUsage(auth.keyId, { promptTokens: estPrompt, totalTokens: estPrompt, error: true });
      accountStore.recordUsage(acc.id, { promptTokens: estPrompt, totalTokens: estPrompt, error: true });
      log('upstream error', { path: p, status: r.status, ms: Date.now() - t0, account: acc.label });
      res.writeHead(r.status, { 'Content-Type': 'application/json; charset=utf-8' });
      return res.end(t || JSON.stringify(errObj('upstream_error', 'upstream returned ' + r.status)));
    }

    /* ---- 流式 ---- */
    if (wantStream || ct.includes('text/event-stream')) {
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-transform',
        Connection: 'keep-alive',
        'X-Accel-Buffering': 'no'
      });
      const reader = r.body.getReader();
      let bytes = 0;
      const decoder = new TextDecoder();
      let tail = '';
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          bytes += value.length;
          res.write(value);
          if (tail.length < 200000) tail += decoder.decode(value, { stream: true });
        }
      } catch (e) {
        log('stream broken', { msg: String(e.message || e), bytes });
      } finally {
        try { res.end(); } catch {}
      }
      const usage = extractUsageFromSSE(tail);
      const prompt = usage.saw ? usage.prompt : estPrompt;
      const completion = usage.saw ? usage.completion : Math.max(0, Math.round(bytes / 12));
      const entry = reqlog.push({
        id: reqId, path: p, model: obj.model, status: r.status, ms: Date.now() - t0,
        promptTokens: prompt, completionTokens: completion, totalTokens: prompt + completion,
        bytes, stream: true, accountId: acc.id, accountLabel: acc.label,
        keyId: auth.keyId, keyName: auth.keyName, attempts, usageSource: usage.saw ? 'upstream' : 'estimate'
      });
      broadcast('request', entry);
      if (auth.keyId && auth.keyId !== 'master') keys.recordUsage(auth.keyId, { promptTokens: prompt, completionTokens: completion, totalTokens: prompt + completion });
      accountStore.recordUsage(acc.id, { promptTokens: prompt, completionTokens: completion, totalTokens: prompt + completion });
      log('stream done', { path: p, model: obj.model, ms: Date.now() - t0, bytes, account: acc.label, tokens: prompt + completion });
      return;
    }

    /* ---- 普通 JSON ---- */
    const buf = Buffer.from(await r.arrayBuffer());
    let usage = { prompt: estPrompt, completion: 0, total: estPrompt };
    let usageSource = 'estimate';
    try {
      const j = JSON.parse(buf.toString('utf8'));
      const s = sumUsage(j.usage);
      if (s.total || s.prompt || s.completion) {
        usage = { prompt: s.prompt || estPrompt, completion: s.completion, total: s.total || (s.prompt + s.completion) };
        usageSource = 'upstream';
      }
    } catch {}

    res.writeHead(200, { 'Content-Type': ct, 'Content-Length': buf.length, 'Cache-Control': 'no-store' });
    res.end(buf);

    const entry = reqlog.push({
      id: reqId, path: p, model: obj.model, status: r.status, ms: Date.now() - t0,
      promptTokens: usage.prompt, completionTokens: usage.completion, totalTokens: usage.total,
      bytes: buf.length, accountId: acc.id, accountLabel: acc.label,
      keyId: auth.keyId, keyName: auth.keyName, attempts, usageSource
    });
    broadcast('request', entry);
    if (auth.keyId && auth.keyId !== 'master') keys.recordUsage(auth.keyId, { promptTokens: usage.prompt, completionTokens: usage.completion, totalTokens: usage.total });
    accountStore.recordUsage(acc.id, { promptTokens: usage.prompt, completionTokens: usage.completion, totalTokens: usage.total });
    log('json done', { path: p, model: obj.model, ms: Date.now() - t0, bytes: buf.length, account: acc.label, tokens: usage.total });
  } catch (e) {
    log('internal error', { path: p, msg: String(e && e.message || e) });
    if (!res.headersSent) sendJson(res, 500, errObj('internal_error', String(e && e.message || e)));
    else { try { res.end(); } catch {} }
  }
});

/* ---------------- 监听 ---------------- */

const BIND = (() => {
  const raw = String(CFG.listen || '0.0.0.0').trim();
  if (raw === '0.0.0.0' || raw === '*' || raw === '::' || raw === '[::]') {
    return CFG.ipv6 === false ? '0.0.0.0' : '::';
  }
  return raw;
})();

function lanIPv4() {
  const out = [];
  for (const list of Object.values(os.networkInterfaces())) {
    for (const a of list || []) if (!a.internal && a.family === 'IPv4') out.push(a.address);
  }
  return out;
}
function lanIPv6() {
  const out = [];
  for (const list of Object.values(os.networkInterfaces())) {
    for (const a of list || []) if (!a.internal && a.family === 'IPv6' && !/^fe80/i.test(a.address)) out.push(a.address);
  }
  return out;
}

const onListening = () => {
  const show = BIND === '::' ? '0.0.0.0' : BIND;
  const base = 'http://' + show + ':' + CFG.port;
  log('gateway started', {
    listen: show + ':' + CFG.port, bindHost: BIND, dualStack: BIND === '::',
    accounts: accountStore.list().length, keys: keys.list().filter(k => !k.revoked).length
  });
  console.log('');
  console.log('  bind      : ' + BIND + ':' + CFG.port + (BIND === '::' ? '  (IPv4 + IPv6 双栈)' : '  (单栈)'));
  console.log('  openai    : ' + base + '/v1');
  console.log('  panel     : ' + base + '/admin');
  for (const ip of lanIPv4()) console.log('    - LAN    http://' + ip + ':' + CFG.port + '/admin');
  for (const ip of lanIPv6()) console.log('    - IPv6   http://[' + ip + ']:' + CFG.port + '/admin');
  console.log('  api_key   : ' + CFG.apiKey);
  console.log('  panel_pw  : ' + CFG.adminPassword);
  console.log('');
};

const firstServer = server.listen(CFG.port, BIND, onListening);
firstServer.on('error', (e) => {
  if (BIND === '::' && (e.code === 'EAFNOSUPPORT' || e.code === 'EADDRNOTAVAIL' || e.code === 'EPROTONOSUPPORT')) {
    console.log('[warn] IPv6 bind failed (' + e.code + '), fallback to 0.0.0.0');
    log('ipv6 bind failed, fallback to ipv4', { code: e.code });
    const s2 = server.listen(CFG.port, '0.0.0.0', onListening);
    s2.on('error', (e2) => { console.error('[fatal] listen failed: ' + e2.message); process.exit(1); });
    return;
  }
  console.error('[fatal] listen failed: ' + e.message);
  process.exit(1);
});

process.on('SIGINT', () => { try { reqlog.flush(); } catch {} log('SIGINT, bye'); process.exit(0); });
process.on('SIGTERM', () => { try { reqlog.flush(); } catch {} log('SIGTERM, bye'); process.exit(0); });