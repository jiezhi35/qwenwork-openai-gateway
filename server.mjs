import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import https from 'node:https';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import os from 'node:os';

const DIR = path.dirname(fileURLToPath(import.meta.url));
const LOGDIR = path.join(DIR, 'logs');
fs.mkdirSync(LOGDIR, { recursive: true });
const CFG_PATH = path.join(DIR, 'config.json');
const MK_PATH = path.join(DIR, 'masterkey.hex');
const MODELS_CACHE = path.join(DIR, 'models.cache.json');

function defaultAppDir() {
  if (process.platform === 'win32') return path.join(process.env.APPDATA || path.join(process.env.USERPROFILE || '', 'AppData', 'Roaming'), 'QwenWorkCN');
  if (process.platform === 'darwin') return path.join(process.env.HOME || '', 'Library', 'Application Support', 'QwenWorkCN');
  return path.join(process.env.HOME || '', '.config', 'QwenWorkCN');
}

const DEFAULTS = {
  listen: '0.0.0.0',
  port: 18200,
  apiKey: '',
  requireClientKey: true,
  gateway: 'https://gateway.qwenwork.cn',
  mintPath: '/api/desktop-sessions',
  baseUrlFallback: 'https://api9.qwenwork.cn',
  defaultModel: 'flash',
  mapUnknownModelToDefault: true,
  modelCacheHours: 6,
  autoNoThinkBelow: 256,
  defaultReasoningEffort: null,
  retryOn429: 2,
  autoRefresh: true,
  oauthTokenPaths: ['/auth/oauth/token', '/oauth2/token'],
  modelAliases: {
    'gpt-4o': 'pro',
    'gpt-4o-mini': 'flash',
    'gpt-4.1': 'pro',
    'gpt-4.1-mini': 'flash',
    'o1': 'pro',
    'o3': 'pro',
    'o4-mini': 'flash',
    'claude-3-5-sonnet': 'qwen4-max',
    'claude-sonnet-4': 'qwen4-max',
    'claude-3-5-haiku': 'flash',
    'gemini-2.5-pro': 'qwen3.8-max-preview',
    'gemini-2.5-flash': 'qwen3.8-flash',
    'deepseek-chat': 'deepseek-flash',
    'deepseek-reasoner': 'deepseek-v4-pro',
    'glm-4': 'glm-5.3',
    'kimi': 'kimi-k3.1-pro'
  },
  appDir: defaultAppDir(),
  upstream: {
    'x-mm-client-request-source': 'qwenwork_desktop',
    'x-mm-device-type': 'windows',
    'User-Agent': 'QwenWorkCN/2.4.7'
  }
};

function stripBom(s) { return s.charCodeAt(0) === 0xFEFF ? s.slice(1) : s; }

function loadCfg() {
  let raw = {};
  if (fs.existsSync(CFG_PATH)) raw = JSON.parse(stripBom(fs.readFileSync(CFG_PATH, 'utf8')));
  const cfg = { ...DEFAULTS, ...raw, upstream: { ...DEFAULTS.upstream, ...(raw.upstream || {}) } };
  if (!cfg.apiKey) {
    cfg.apiKey = 'sk-qwenwork-' + crypto.randomBytes(16).toString('hex');
    fs.writeFileSync(CFG_PATH, JSON.stringify(cfg, null, 2), 'utf8');
  }
  return cfg;
}
const CFG = loadCfg();

function log(...a) {
  const line = '[' + new Date().toISOString() + '] ' + a.map(x => (typeof x === 'string' ? x : JSON.stringify(x))).join(' ');
  console.log(line);
  try { fs.appendFileSync(path.join(LOGDIR, 'proxy.log'), line + '\n'); } catch {}
}

/* ---------------- 宿主凭据（读写 + 自动续期） ---------------- */

const AUTH_PATH = () => path.join(CFG.appDir, 'auth-v2.dat');
const AUTH_LOCK = path.join(DIR, 'auth-refresh.lock');
const REFRESH_MARGIN_MS = 30 * 60 * 1000;   // 剩不到 30 分钟就主动续期

let mkCache = null;
function getMasterKey() {
  if (mkCache) return mkCache;
  if (fs.existsSync(MK_PATH)) {
    const hex = fs.readFileSync(MK_PATH, 'utf8').trim();
    if (/^[0-9a-f]{64}$/i.test(hex)) { mkCache = Buffer.from(hex, 'hex'); return mkCache; }
  }
  if (process.platform !== 'win32') throw new Error('non-Windows host: write masterkey.hex (64 hex chars) next to this file');
  const lsPath = path.join(CFG.appDir, 'Local State');
  const ps = [
    "Add-Type -AssemblyName System.Security",
    "$ls = Get-Content -LiteralPath '" + lsPath + "' -Raw | ConvertFrom-Json",
    "$raw = [Convert]::FromBase64String($ls.os_crypt.encrypted_key)",
    "$blob = New-Object byte[] ($raw.Length-5)",
    "[Array]::Copy($raw,5,$blob,0,$blob.Length)",
    "$mk = [System.Security.Cryptography.ProtectedData]::Unprotect($blob,$null,'CurrentUser')",
    "([BitConverter]::ToString($mk) -replace '-','').ToLower()"
  ].join('; ');
  const out = execFileSync('powershell', ['-NoProfile', '-Command', ps], { encoding: 'utf8', windowsHide: true }).trim();
  if (!/^[0-9a-f]{64}$/i.test(out)) throw new Error('master key extract failed');
  fs.writeFileSync(MK_PATH, out, 'utf8');
  mkCache = Buffer.from(out, 'hex');
  return mkCache;
}

/* v10 容器：3 字节魔数 "v10" | 12 字节 nonce | 密文 | 16 字节 GCM tag */

function decryptAuth(buf) {
  if (buf.length < 3 + 12 + 16) throw new Error('auth-v2.dat is too short');
  const key = getMasterKey();
  const d = crypto.createDecipheriv('aes-256-gcm', key, buf.subarray(3, 15));
  d.setAuthTag(buf.subarray(buf.length - 16));
  const txt = Buffer.concat([d.update(buf.subarray(15, buf.length - 16)), d.final()]).toString('utf8');
  return JSON.parse(txt);
}

function encryptAuth(obj) {
  const key = getMasterKey();
  const nonce = crypto.randomBytes(12);
  const c = crypto.createCipheriv('aes-256-gcm', key, nonce);
  const body = Buffer.concat([c.update(Buffer.from(JSON.stringify(obj), 'utf8')), c.final()]);
  return Buffer.concat([Buffer.from('v10', 'ascii'), nonce, body, c.getAuthTag()]);
}

function writeAuth(obj) {
  const p = AUTH_PATH();
  const tmp = p + '.tmp-' + process.pid;
  fs.writeFileSync(tmp, encryptAuth(obj));
  fs.renameSync(tmp, p);
}

function readHostAuth() {
  const p = AUTH_PATH();
  const raw = decryptAuth(fs.readFileSync(p));
  const token = raw.token || raw.accessToken || '';
  if (!token) throw new Error('no token in ' + path.basename(p));
  let exp = 0;
  try { exp = Date.parse(raw.expiresAt) || (JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString('utf8')).exp * 1000) || 0; } catch {}
  return { token, exp, raw };
}

/* ---- 用 refreshToken 换新 access_token，并把轮换后的 refreshToken 写回文件 ---- */

let refreshInflight = null;

async function refreshHostToken(reason) {
  if (refreshInflight) return refreshInflight;
  refreshInflight = (async () => {
    const p = AUTH_PATH();
    const j = decryptAuth(fs.readFileSync(p));
    let rt = j.refreshToken;
    const cid = j.oauthClientId || 'qwenwork-desktop-app';
    const origin = ((j.endpoints && (j.endpoints.oauthOrigin || j.endpoints.authOrigin)) || 'https://qwenwork.cn').replace(/\/+$/, '');
    if (!rt) throw new Error('auth-v2.dat has no refreshToken — sign in with the desktop client once');

    if (fs.existsSync(AUTH_LOCK)) {
      const age = Date.now() - fs.statSync(AUTH_LOCK).mtimeMs;
      if (age < 60000) throw new Error('another refresh is in flight (' + Math.round(age / 1000) + 's ago)');
    }
    try { fs.writeFileSync(AUTH_LOCK, String(process.pid), 'utf8'); } catch {}

    const paths = Array.isArray(CFG.oauthTokenPaths) && CFG.oauthTokenPaths.length ? CFG.oauthTokenPaths : ['/auth/oauth/token', '/oauth2/token'];
    const tried = [];
    // Ory 的 refresh_token 单次轮换：只要上游给了新票就必须落盘，
    // 否则这张票就在服务端被消耗掉而我们手里还是旧的 → 永久 invalid_grant。
    let salvaged = null;
    const salvage = (newRt) => {
      if (!newRt || newRt === j.refreshToken) return;
      salvaged = newRt;
      try { writeAuth({ ...j, refreshToken: newRt }); log('refreshToken salvaged', { len: newRt.length }); }
      catch (e) { log('salvage write failed', String(e.message || e)); }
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
        } catch (e) {
          tried.push({ path: tp, err: String(e.message || e) });
          continue;
        }
        if (!r.ok) { tried.push({ path: tp, status: r.status, body: txt.slice(0, 120) }); continue; }

        let t;
        try { t = JSON.parse(txt); } catch { tried.push({ path: tp, err: 'not JSON' }); continue; }
        if (!t.access_token) { tried.push({ path: tp, err: 'no access_token' }); continue; }

        // 验票：这个 token 必须真的能 mint，否则是 aud 不对的废票
        let aud = null;
        let expIso = j.expiresAt;
        try {
          const pl = JSON.parse(Buffer.from(t.access_token.split('.')[1], 'base64url').toString('utf8'));
          aud = pl.aud;
          if (pl.exp) expIso = new Date(pl.exp * 1000).toISOString();
        } catch {}
        if (!expIso && t.expires_in) expIso = new Date(Date.now() + t.expires_in * 1000).toISOString();

        const next = { ...j, token: t.access_token, refreshToken: t.refresh_token || rt, expiresAt: expIso };

        const probe = await mintOnce({ token: next.token });
        if (!probe.ok) {
          tried.push({ path: tp, status: probe.status, err: 'token rejected by mint (aud=' + JSON.stringify(aud) + ')', body: probe.txt.slice(0, 100) });
          // 上游已经轮换了 refreshToken：先把新票保下来，再用它试下一个端点
          if (t.refresh_token && t.refresh_token !== rt) { rt = t.refresh_token; salvage(t.refresh_token); }
          continue;
        }

        writeAuth(next);
        log('oauth refresh ok', { reason, path: tp, aud, exp: expIso, rotated: !!t.refresh_token });
        return next;
      }
      throw new Error('all refresh endpoints failed: ' + JSON.stringify(tried) + (salvaged ? ' [new refreshToken salvaged to disk]' : ''));
    } finally {
      try { fs.unlinkSync(AUTH_LOCK); } catch {}
    }
  })().finally(() => { refreshInflight = null; });
  return refreshInflight;
}

/* ---- 确保 host token 新鲜（快过期就主动续） ---- */

async function ensureHostAuth(force) {
  let host = readHostAuth();
  if (force) { await refreshHostToken('forced'); return readHostAuth(); }
  const left = host.exp - Date.now();
  if (CFG.autoRefresh !== false && host.exp && left < REFRESH_MARGIN_MS) {
    log('host token near expiry, refreshing', { leftMin: Math.round(left / 60000) });
    try { await refreshHostToken('preemptive'); return readHostAuth(); }
    catch (e) { log('preemptive refresh failed, use current token', String(e.message || e)); }
  }
  return host;
}

/* ---------------- MaaS 令牌 ---------------- */

const state = { token: '', baseUrl: CFG.baseUrlFallback, exp: 0, inflight: null };

async function mintOnce(host) {
  const url = CFG.gateway.replace(/\/+$/, '') + CFG.mintPath;
  const r = await fetch(url, {
    method: 'POST',
    headers: {
      Authorization: 'Bearer ' + host.token,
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

async function mint(force) {
  const now = Date.now();
  if (!force && state.token && state.exp - now > 5 * 60 * 1000) return state;
  if (state.inflight) return state.inflight;
  state.inflight = (async () => {
    let host = await ensureHostAuth(false);
    let r = await mintOnce(host);

    // 401/403 = host token 失效（过期或被拒）→ 自动续期后重试一次
    if (!r.ok && (r.status === 401 || r.status === 403) && CFG.autoRefresh !== false) {
      log('mint rejected, trying oauth refresh', { status: r.status });
      try {
        await refreshHostToken('mint-' + r.status);
        host = readHostAuth();
        r = await mintOnce(host);
        log('mint retried after refresh', { status: r.status });
      } catch (e) {
        log('oauth refresh failed', String(e.message || e));
      }
    }

    if (!r.ok) throw new Error('mint HTTP ' + r.status + ' ' + r.txt.slice(0, 300));
    const j = JSON.parse(r.txt);
    const tk = j.access_token || j.accessToken;
    if (!tk) throw new Error('mint response missing access_token');
    state.token = tk;
    state.baseUrl = (j.base_url || j.baseUrl || CFG.baseUrlFallback).replace(/\/+$/, '');
    state.exp = j.expires_at_ms || (Date.now() + (j.ttl_ms || 7200000));
    log('mint ok', { baseUrl: state.baseUrl, exp: new Date(state.exp).toISOString(), tokenLen: tk.length });
    return state;
  })().finally(() => { state.inflight = null; });
  return state.inflight;
}

/* ---------------- 模型目录 ---------------- */

const ALIAS_EXTRA = [
  { id: 'lite', owner: 'qwenwork', note: '内部轻量模型（标题/OCR/判题）', format: 'openai/chat-completions' },
  { id: 'omni', owner: 'qwenwork', note: '多模态 OCR 模型', format: 'openai/chat-completions' }
];
let modelsMemo = { at: 0, list: [] };

async function getModels() {
  const ttl = CFG.modelCacheHours * 3600 * 1000;
  if (modelsMemo.list.length && Date.now() - modelsMemo.at < ttl) return modelsMemo.list;
  if (fs.existsSync(MODELS_CACHE)) {
    try {
      const c = JSON.parse(fs.readFileSync(MODELS_CACHE, 'utf8'));
      if (c.at && Date.now() - c.at < ttl && Array.isArray(c.list) && c.list.length) {
        modelsMemo = c; return c.list;
      }
    } catch {}
  }
  let list = [];
  try {
    let host = await ensureHostAuth(false);
    let r = await fetch(CFG.gateway.replace(/\/+$/, '') + '/api/desktop/chat-modes', {
      headers: { Authorization: 'Bearer ' + host.token, Accept: 'application/json' }
    });
    if (!r.ok && (r.status === 401 || r.status === 403) && CFG.autoRefresh !== false) {
      try {
        await refreshHostToken('chat-modes-' + r.status);
        host = readHostAuth();
        r = await fetch(CFG.gateway.replace(/\/+$/, '') + '/api/desktop/chat-modes', {
          headers: { Authorization: 'Bearer ' + host.token, Accept: 'application/json' }
        });
      } catch (e) { log('chat-modes refresh failed', String(e.message || e)); }
    }
    if (!r.ok) throw new Error('chat-modes HTTP ' + r.status);
    const j = await r.json();
    list = (j.catalog || []).filter(e => e.enable !== false).map(e => ({
      id: e.key,
      owner: 'qwenwork',
      format: e.format,
      name: (e.i18n && e.i18n.display_name && (e.i18n.display_name.zh || e.i18n.display_name.en)) || e.key,
      desc: (e.i18n && e.i18n.description && (e.i18n.description.zh || e.i18n.description.en)) || '',
      ctx: e.max_input_tokens || 0,
      reasoning: !!e.is_reasoning,
      vision: !!e.is_vl,
      frontier: !!e.frontier,
      price_factor: e.price_factor
    }));
  } catch (e) {
    log('chat-modes fetch failed, use cache', String(e.message || e));
    if (fs.existsSync(MODELS_CACHE)) {
      try { list = JSON.parse(fs.readFileSync(MODELS_CACHE, 'utf8')).list || []; } catch {}
    }
  }
  if (!list.length) {
    list = ['flash','pro','qwen4-max','qwen3.8-max-preview','qwen3.8-flash','minimax-m4','step-5','glm-5.4','ling-3.1-flash','deepseek-flash','deepseek-v4-pro','glm-5.3','glm-5.3-flash','kimi-k3.1-pro','minimax-m3.1-flash']
      .map(id => ({ id, owner: 'qwenwork', format: 'openai/chat-completions' }));
  }
  for (const x of ALIAS_EXTRA) if (!list.some(m => m.id === x.id)) list.push(x);
  modelsMemo = { at: Date.now(), list };
  try { fs.writeFileSync(MODELS_CACHE, JSON.stringify(modelsMemo), 'utf8'); } catch {}
  log('models ready', { count: list.length });
  return list;
}

function openAiModelObj(m) {
  return {
    id: m.id,
    object: 'model',
    created: 1767225600,
    owned_by: m.owner || 'qwenwork',
    permission: [],
    root: m.id,
    parent: null,
    context_window: m.ctx || 1000000,
    display_name: m.name || m.id,
    capabilities: { reasoning: !!m.reasoning, vision: !!m.vision, streaming: true },
    meta: { format: m.format, description: m.desc || '' }
  };
}

/* ---------------- HTTP 工具 ---------------- */

function readBody(req, limit = 64 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let n = 0;
    req.on('data', c => { n += c.length; if (n > limit) { reject(new Error('body too large')); req.destroy(); } else chunks.push(c); });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

function sendJson(res, code, obj) {
  const b = Buffer.from(JSON.stringify(obj));
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': b.length, 'Cache-Control': 'no-store' });
  res.end(b);
}

function errObj(code, msg, type) {
  return { error: { message: msg, type: type || 'invalid_request_error', code: code || null } };
}

function clientKeyOk(req) {
  if (!CFG.requireClientKey) return true;
  const h = req.headers['authorization'] || '';
  const x = req.headers['x-api-key'] || '';
  const got = String(h).replace(/^Bearer\s+/i, '').trim() || String(x).trim();
  return got === CFG.apiKey || got === 'sk-local' || got === '';
}

/* ---------------- 上游调用 ---------------- */

function buildUpstreamHeaders(extra) {
  const h = { ...CFG.upstream, ...(extra || {}) };
  h['Authorization'] = 'Bearer ' + state.token;
  return h;
}

async function retryUpstream(pathname, bodyBuf, opts) {
  const max = Math.max(0, Number(CFG.retryOn429) || 0);
  let r = await callUpstream(pathname, bodyBuf, opts);
  for (let i = 0; i < max; i++) {
    if (r.status !== 429 && r.status !== 502 && r.status !== 503 && r.status !== 504) break;
    const wait = 800 * (i + 1) + Math.floor(Math.random() * 400);
    log('upstream ' + r.status + ', retry in ' + wait + 'ms', { path: pathname, attempt: i + 1 });
    await r.text().catch(() => {});
    await new Promise(res => setTimeout(res, wait));
    r = await callUpstream(pathname, bodyBuf, opts);
  }
  return r;
}

async function callUpstream(pathname, bodyBuf, { stream }) {
  const url = state.baseUrl + pathname;
  const headers = buildUpstreamHeaders({
    'Content-Type': 'application/json',
    Accept: stream ? 'text/event-stream' : 'application/json'
  });
  const r = await fetch(url, { method: 'POST', headers, body: bodyBuf });
  return r;
}

const PROVIDER_PREFIX = /^(qwenwork|qwen|qwenworkcn|qw|openai|anthropic|deepseek|glm)\//i;

function normalizeModel(bodyObj, models) {
  const ids = new Set(models.map(m => m.id));
  let model = bodyObj.model;
  if (!model || typeof model !== 'string') model = CFG.defaultModel;
  model = String(model).trim();
  if (PROVIDER_PREFIX.test(model)) model = model.replace(PROVIDER_PREFIX, '');
  if (!ids.has(model)) {
    const aliases = CFG.modelAliases || {};
    const lower = model.toLowerCase();
    if (aliases[model]) model = aliases[model];
    else if (aliases[lower]) model = aliases[lower];
    else if (ids.has(lower)) model = lower;
    else if (/^gpt-|^o[1-9]/.test(lower)) model = aliases['gpt-4o'] || CFG.defaultModel;
    else if (/^claude/.test(lower)) model = aliases['claude-3-5-sonnet'] || CFG.defaultModel;
    else if (/^gemini/.test(lower)) model = aliases['gemini-2.5-flash'] || CFG.defaultModel;
    else if (CFG.mapUnknownModelToDefault) model = CFG.defaultModel;
  }
  bodyObj.model = model;
  for (const k of Object.keys(bodyObj)) if (bodyObj[k] === null || bodyObj[k] === undefined) delete bodyObj[k];
  return bodyObj;
}

function applyReasoningPolicy(obj) {
  const hasEffort = obj.reasoning_effort !== undefined;
  const r = obj.reasoning;
  if (r && typeof r === 'object' && r.effort && !hasEffort) {
    obj.reasoning_effort = r.effort;
    delete obj.reasoning;
  }
  if (obj.thinking && typeof obj.thinking === 'object' && !obj.reasoning_effort) {
    obj.reasoning_effort = obj.thinking.type === 'disabled' ? 'none' : 'high';
    delete obj.thinking;
  }
  if (obj.reasoning_effort === undefined) {
    const cap = obj.max_tokens ?? obj.max_completion_tokens;
    if (CFG.autoNoThinkBelow && typeof cap === 'number' && cap > 0 && cap < CFG.autoNoThinkBelow) {
      obj.reasoning_effort = 'none';
    } else if (CFG.defaultReasoningEffort) {
      obj.reasoning_effort = CFG.defaultReasoningEffort;
    }
  }
  return obj;
}

/* ---------------- 本地 token 估算（上游不提供 count_tokens） ---------------- */

function roughTokens(v) {
  if (v == null) return 0;
  const s = typeof v === 'string' ? v : JSON.stringify(v);
  let cjk = 0, other = 0;
  for (const ch of s) { if (/[\u3400-\u9FFF\u3000-\u30FF\uAC00-\uD7AF\uFF00-\uFFEF]/.test(ch)) cjk++; else other++; }
  return cjk + Math.ceil(other / 4);
}

function countRequestTokens(obj) {
  let n = 0;
  if (typeof obj.system === 'string') n += roughTokens(obj.system);
  else if (Array.isArray(obj.system)) for (const b of obj.system) n += roughTokens(b && b.text);
  for (const m of Array.isArray(obj.messages) ? obj.messages : []) {
    if (typeof m.content === 'string') n += roughTokens(m.content);
    else if (Array.isArray(m.content)) for (const b of m.content) {
      if (typeof b === 'string') n += roughTokens(b);
      else if (b && typeof b.text === 'string') n += roughTokens(b.text);
      else if (b && b.type === 'image') n += 1200;
      else n += roughTokens(b);
    }
    n += 4;
  }
  if (Array.isArray(obj.tools)) n += roughTokens(obj.tools);
  return n;
}

/* ---------------- 路由 ---------------- */

const server = http.createServer(async (req, res) => {
  const t0 = Date.now();
  const u = new URL(req.url, 'http://local');
  const p = u.pathname.replace(/\/+$/, '') || '/';
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Headers', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET,POST,OPTIONS');
  if (req.method === 'OPTIONS') { res.writeHead(204); return res.end(); }

  try {
    if (p === '/healthz' || p === '/') {
      let ok = false, info = {};
      try { const s = await mint(false); ok = !!s.token; info = { base_url: s.baseUrl, expires_at: new Date(s.exp).toISOString() }; }
      catch (e) { info = { error: String(e.message || e) }; }
      let hostInfo = {};
      try {
        const h = readHostAuth();
        const leftMs = h.exp ? h.exp - Date.now() : 0;
        hostInfo = {
          host_expires_at: h.exp ? new Date(h.exp).toISOString() : null,
          host_remaining_hours: h.exp ? Math.round(leftMs / 36e5 * 10) / 10 : null,
          auto_refresh: CFG.autoRefresh !== false
        };
      } catch (e) { hostInfo = { host_error: String(e.message || e) }; }
      return sendJson(res, ok ? 200 : 503, {
        status: ok ? 'ok' : 'degraded',
        endpoint: 'http://' + CFG.listen + ':' + CFG.port + '/v1',
        model_count: (await getModels().catch(() => [])).length,
        ...info,
        ...hostInfo
      });
    }

    if (p === '/admin/refresh') {
      if (req.method !== 'POST') return sendJson(res, 405, errObj('method_not_allowed', 'POST only.'));
      if (!clientKeyOk(req)) return sendJson(res, 401, errObj('invalid_api_key', 'Incorrect API key provided.'));
      try {
        await refreshHostToken('admin');
        const h = readHostAuth();
        state.token = '';
        await mint(false);
        return sendJson(res, 200, {
          ok: true,
          host_expires_at: h.exp ? new Date(h.exp).toISOString() : null,
          upstream_expires_at: new Date(state.exp).toISOString()
        });
      } catch (e) {
        return sendJson(res, 500, errObj('refresh_failed', String(e.message || e)));
      }
    }

    if (p === '/v1/balance' || p === '/v1/dashboard/billing/subscription' || p === '/dashboard/billing/subscription') {
      try {
        const host = await ensureHostAuth(false);
        const r = await fetch(CFG.gateway.replace(/\/+$/, '') + '/api/v1/adapter/user/balance', {
          headers: { Authorization: 'Bearer ' + host.token, Accept: 'application/json' }
        });
        const j = await r.json();
        const bal = (j && j.data && j.data.balance) ?? null;
        if (p === '/v1/balance') return sendJson(res, 200, { object: 'balance', balance: bal, currency: 'CNY', admission: j && j.data && j.data.admission, raw: j });
        return sendJson(res, 200, {
          object: 'billing_subscription',
          hard_limit_usd: bal,
          soft_limit_usd: bal,
          system_hard_limit_usd: bal,
          access_until: Math.floor(Date.now() / 1000) + 86400 * 30,
          has_payment_method: true
        });
      } catch (e) {
        return sendJson(res, 503, errObj('balance_unavailable', String(e && e.message || e)));
      }
    }

    const models = await getModels();

    if (p === '/v1/models' || p === '/models') {
      if (!clientKeyOk(req)) return sendJson(res, 401, errObj('invalid_api_key', 'Incorrect API key provided.'));
      return sendJson(res, 200, { object: 'list', data: models.map(openAiModelObj) });
    }

    const mm = p.match(/^\/v1\/models\/(.+)$/);
    if (mm) {
      const found = models.find(x => x.id === decodeURIComponent(mm[1]));
      if (!found) return sendJson(res, 404, errObj('model_not_found', 'The model does not exist.'));
      return sendJson(res, 200, openAiModelObj(found));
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

    const POST_ROUTES = ['/v1/chat/completions', '/chat/completions', '/v1/completions', '/v1/responses', '/v1/messages', '/v1/messages/count_tokens'];
    if (!POST_ROUTES.includes(p)) return sendJson(res, 404, errObj('not_found', 'Unknown path: ' + p));
    if (req.method !== 'POST') return sendJson(res, 405, errObj('method_not_allowed', 'POST only.'));
    if (!clientKeyOk(req)) return sendJson(res, 401, errObj('invalid_api_key', 'Incorrect API key provided.'));

    const raw = await readBody(req);
    let obj = {};
    try { obj = raw.length ? JSON.parse(raw.toString('utf8')) : {}; } catch { return sendJson(res, 400, errObj('invalid_json', 'request body is not valid JSON')); }

    if (p === '/v1/chat/completions' || p === '/chat/completions' || p === '/v1/completions') {
      normalizeModel(obj, models);
      applyReasoningPolicy(obj);
    }
    const wantStream = !!obj.stream;
    const bodyBuf = Buffer.from(JSON.stringify(obj), 'utf8');

    await mint(false);
    let r = await retryUpstream(p === '/chat/completions' ? '/v1/chat/completions' : p, bodyBuf, { stream: wantStream });

    if (r.status === 401 || r.status === 403) {
      log('upstream auth failed, re-mint and retry', { status: r.status });
      await r.text().catch(() => {});
      await mint(true);
      r = await retryUpstream(p === '/chat/completions' ? '/v1/chat/completions' : p, bodyBuf, { stream: wantStream });
    }

    if (!r.ok) {
      const t = await r.text().catch(() => '');
      log('upstream error', { path: p, status: r.status, ms: Date.now() - t0, body: t.slice(0, 400) });
      res.writeHead(r.status, { 'Content-Type': 'application/json; charset=utf-8' });
      return res.end(t || JSON.stringify(errObj('upstream_error', 'upstream returned ' + r.status)));
    }

    const ct = r.headers.get('content-type') || 'application/json';
    if (wantStream || ct.includes('text/event-stream')) {
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-transform',
        Connection: 'keep-alive',
        'X-Accel-Buffering': 'no'
      });
      const reader = r.body.getReader();
      let bytes = 0;
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          bytes += value.length;
          res.write(value);
        }
      } catch (e) {
        log('stream broken', { msg: String(e.message || e), bytes });
      } finally {
        try { res.end(); } catch {}
      }
      log('stream done', { path: p, model: obj.model, ms: Date.now() - t0, bytes, status: r.status });
      return;
    }

    const buf = Buffer.from(await r.arrayBuffer());
    res.writeHead(200, { 'Content-Type': ct, 'Content-Length': buf.length, 'Cache-Control': 'no-store' });
    res.end(buf);
    log('json done', { path: p, model: obj.model, ms: Date.now() - t0, bytes: buf.length, status: r.status });
  } catch (e) {
    log('internal error', { path: p, msg: String(e && e.message || e) });
    if (!res.headersSent) sendJson(res, 500, errObj('internal_error', String(e && e.message || e)));
    else { try { res.end(); } catch {} }
  }
});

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
  const base = 'http://' + show + ':' + CFG.port + '/v1';
  log('gateway started', { listen: show + ':' + CFG.port, bindHost: BIND, dualStack: BIND === '::', base });
  console.log('');
  console.log('  bind     : ' + BIND + ':' + CFG.port + (BIND === '::' ? '  (IPv4 + IPv6 dual-stack)' : '  (single stack)'));
  console.log('  base_url : ' + base);
  for (const ip of lanIPv4()) console.log('    - LAN    http://' + ip + ':' + CFG.port + '/v1');
  for (const ip of lanIPv6()) console.log('    - IPv6   http://[' + ip + ']:' + CFG.port + '/v1');
  console.log('  api_key  : ' + CFG.apiKey);
  console.log('');
  mint(false).catch(e => log('warmup mint failed', String(e.message || e)));
  getModels().catch(() => {});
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

process.on('SIGINT', () => { log('SIGINT, bye'); process.exit(0); });
process.on('SIGTERM', () => { log('SIGTERM, bye'); process.exit(0); });