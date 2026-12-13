/* oauthlogin.mjs —— 标准 OAuth2 授权码（PKCE）登录
 *
 * 为什么走这条路：
 *   桌面端原生登录用的就是 qwenwork.cn 的 OAuth2（Ory Hydra），
 *   /.well-known/openid-configuration 实测 200：
 *     authorization_endpoint = https://qwenwork.cn/oauth2/auth
 *     token_endpoint         = https://qwenwork.cn/auth/oauth/token
 *   桌面端 main.js 里 getRedirectUri() 返回 "qwenwork-cn://"（自定义 scheme），
 *   所以浏览器授权完会跳到 qwenwork-cn://?code=...&state=...
 *   我们自己用 headless Chrome 打开授权页，用户在画面上扫码 / 输验证码 / SSO，
 *   授权完我抓 URI 里的 code，再去 token 端点换 access_token + refresh_token。
 *   refresh_token 就是账号池要的那把钥匙（accounts.mjs 的 refreshHost 只认它）。
 *
 * 好处：扫 码 / 验证码 / SSO 三种登录全在 qwenwork 自己的页面里完成，
 *       我不用各写一套，也不用复现阿里 UMID 指纹。
 */
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';

const DEFAULT_AUTH_ORIGIN = 'https://qwenwork.cn';
const DEFAULT_CLIENT_ID = 'qwenwork-desktop-app';

/* 虚拟视口（CSS 像素）。截图按 deviceScaleFactor=2 出，即 960x1440 像素。
 * 面板上的点击坐标一律换算成这个空间再喂给 Input.dispatchMouseEvent。 */
const VIEW = { w: 480, h: 720, dsf: 2 };

class CDP {
  constructor(wsUrl) {
    this.wsUrl = wsUrl;
    this.id = 0;
    this.pending = new Map();
    this.listeners = new Set();
    this.ws = null;
  }
  async connect() {
    if (this.ws && this.ws.readyState === 1) return;
    const ws = new WebSocket(this.wsUrl);
    this.ws = ws;
    await new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new Error('CDP connect timeout')), 8000);
      ws.addEventListener('open', () => { clearTimeout(t); resolve(); }, { once: true });
      ws.addEventListener('error', () => { clearTimeout(t); reject(new Error('CDP connect error')); }, { once: true });
    });
    ws.addEventListener('message', ev => {
      let msg;
      try { msg = JSON.parse(typeof ev.data === 'string' ? ev.data : Buffer.from(ev.data).toString('utf8')); } catch { return; }
      if (msg.id && this.pending.has(msg.id)) {
        const { resolve, reject } = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        if (msg.error) reject(new Error(msg.error.message || 'cdp error')); else resolve(msg.result);
        return;
      }
      for (const fn of this.listeners) { try { fn(msg); } catch {} }
    });
    ws.addEventListener('close', () => { this.ws = null; });
  }
  send(method, params = {}, timeoutMs = 15000) {
    const id = ++this.id;
    return new Promise((resolve, reject) => {
      const t = setTimeout(() => { this.pending.delete(id); reject(new Error('CDP timeout: ' + method)); }, timeoutMs);
      this.pending.set(id, {
        resolve: v => { clearTimeout(t); resolve(v); },
        reject: e => { clearTimeout(t); reject(e); }
      });
      try { this.ws.send(JSON.stringify({ id, method, params })); }
      catch (e) { clearTimeout(t); this.pending.delete(id); reject(e); }
    });
  }
  on(fn) { this.listeners.add(fn); return () => this.listeners.delete(fn); }
  close() { try { this.ws && this.ws.close(); } catch {} this.ws = null; }
}

const sleep = ms => new Promise(r => setTimeout(r, ms));

function b64url(buf) {
  return Buffer.from(buf).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function pkce() {
  const verifier = b64url(crypto.randomBytes(32));
  const challenge = b64url(crypto.createHash('sha256').update(verifier).digest());
  return { verifier, challenge };
}

async function httpJson(url, timeoutMs = 3000) {
  const ac = new AbortController();
  const t = setTimeout(() => ac.abort(), timeoutMs);
  try {
    const r = await fetch(url, { signal: ac.signal });
    if (!r.ok) throw new Error('HTTP ' + r.status);
    return await r.json();
  } finally { clearTimeout(t); }
}

function jwtPeek(tok) {
  try {
    const p = String(tok || '').split('.');
    if (p.length < 2) return {};
    return JSON.parse(Buffer.from(p[1].replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8'));
  } catch { return {}; }
}

export function makeOAuthLogin({
  cfg, log, chromium,
  profileDir,
  port = 9334,
  authOrigin = DEFAULT_AUTH_ORIGIN,
  clientId = DEFAULT_CLIENT_ID,
  scope = 'openid offline_access',
  resource = ''
} = {}) {
  let proc = null;
  let page = null;         // CDP page session
  let targetId = null;
  let headless = true;
  let busy = false;
  let loopServer = null;
  let loopPort = 0;

  /** 当前这一轮授权会话 */
  let sess = null;         // { id, verifier, challenge, state, startedAt, phase, code, tokens, error, url, hint, lastShotAt, shot }
  /** ⚠️ code 只能用一次：抓到就存，重复抓到不同 code 忽略 */
  let consumed = new Set();

  function args(hl) {
    const a = [
      '--remote-debugging-port=' + port,
      '--user-data-dir=' + profileDir,
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-features=Translate,MediaRouter',
      '--lang=zh-CN',
      '--window-size=520,760',
      '--window-position=80,80'
    ];
    if (hl) a.push('--headless=new', '--disable-gpu', '--hide-scrollbars', '--mute-audio');
    else a.push('--start-maximized');
    a.push('about:blank');
    return a;
  }

  async function portAlive() {
    try { const v = await httpJson('http://127.0.0.1:' + port + '/json/version', 1200); return !!v.webSocketDebuggerUrl; }
    catch { return false; }
  }

  async function ensure(useHeadless = true) {
    if (await portAlive()) {
      if (headless !== useHeadless) await kill();
      else return;
    }
    if (!chromium) throw new Error('没找到 Chrome 可执行文件');
    try { fs.mkdirSync(profileDir, { recursive: true }); } catch {}
    headless = useHeadless;
    log('oauthlogin launching chrome', { headless: useHeadless, port });
    proc = spawn(chromium, args(useHeadless), { detached: false, stdio: 'ignore', windowsHide: useHeadless });
    proc.on('exit', () => { proc = null; page = null; targetId = null; });
    const deadline = Date.now() + 20000;
    while (Date.now() < deadline) {
      if (await portAlive()) return;
      await sleep(250);
    }
    throw new Error('Chrome 起不来（CDP 端口 ' + port + ' 没开）');
  }

  async function kill() {
    try { page && page.close(); } catch {}
    page = null; targetId = null;
    try {
      const v = await httpJson('http://127.0.0.1:' + port + '/json/version', 1000);
      if (v.webSocketDebuggerUrl) {
        const b = new CDP(v.webSocketDebuggerUrl);
        await b.connect();
        await b.send('Browser.close', {}, 3000).catch(() => {});
        b.close();
      }
    } catch {}
    await sleep(400);
    try { if (proc && !proc.killed) proc.kill(); } catch {}
    proc = null;
    await sleep(300);
  }

  async function newPage(url) {
    if (page) { try { page.close(); } catch {} page = null; }
    const v = await httpJson('http://127.0.0.1:' + port + '/json/version');
    const b = new CDP(v.webSocketDebuggerUrl);
    await b.connect();
    const { targetId: tid } = await b.send('Target.createTarget', { url: 'about:blank' });
    b.close();
    targetId = tid;
    for (let i = 0; i < 40; i++) {
      const list = await httpJson('http://127.0.0.1:' + port + '/json/list');
      const t = list.find(x => x.id === tid);
      if (t && t.webSocketDebuggerUrl) {
        page = new CDP(t.webSocketDebuggerUrl);
        await page.connect();
        await page.send('Page.enable');
        await page.send('Runtime.enable');
        await page.send('Network.enable');
        await page.send('Emulation.setDeviceMetricsOverride', { width: VIEW.w, height: VIEW.h, deviceScaleFactor: VIEW.dsf, mobile: false });
        wireCodeSniffer();
        await page.send('Page.navigate', { url });
        return tid;
      }
      await sleep(200);
    }
    throw new Error('CDP 页面 ws 拿不到');
  }

  /* ---------- 抓 code ---------- */

  function closeLoop() {
    const s = loopServer;
    loopServer = null;
    if (s) setTimeout(() => { try { s.close(); } catch {} }, 150);
  }

  function handleCallback(u) {
    if (!sess) return;
    const code = u.searchParams.get('code') || '';
    const st = u.searchParams.get('state') || '';
    const err = u.searchParams.get('error') || '';
    if (err) {
      sess.phase = 'error';
      sess.error = err + (u.searchParams.get('error_description') ? ' — ' + u.searchParams.get('error_description') : '');
      log('oauthlogin callback error', { err: sess.error });
      closeLoop();
      return;
    }
    if (!code) { sess.phase = 'error'; sess.error = '回调里没有 code'; closeLoop(); return; }
    if (sess.state && st && st !== sess.state) { sess.phase = 'error'; sess.error = 'state 不匹配（可能是别人发起的登录）'; closeLoop(); return; }
    if (consumed.has(code)) return;
    consumed.add(code);
    sess.code = code;
    sess.phase = 'code';
    closeLoop();
    log('oauthlogin got code', { len: code.length, via: 'loopback' });
    exchange().catch(e => { sess.phase = 'error'; sess.error = String(e && e.message || e); });
  }

  function startLoopback() {
    return new Promise((resolve, reject) => {
      const srv = http.createServer((req, res) => {
        let u;
        try { u = new URL(req.url, 'http://127.0.0.1'); } catch { res.writeHead(400); res.end(); return; }
        if (!u.pathname.startsWith('/oauth/callback')) {
          res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
          res.end('not found');
          return;
        }
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
        res.end('<!doctype html><meta charset="utf-8"><title>授权成功</title>' +
          '<body style="margin:0;display:flex;align-items:center;justify-content:center;height:100vh;background:#f7f8fa;' +
          'font:16px/1.7 -apple-system,\'Segoe UI\',\'Microsoft YaHei\',sans-serif;color:#1f2329">' +
          '<div style="text-align:center"><div style="font-size:44px">✅</div>' +
          '<h2 style="margin:12px 0 6px;font-size:20px">授权成功</h2>' +
          '<p style="margin:0;color:#8a919f;font-size:14px">这个窗口可以关掉了，网关正在换票并写账号</p></div>' +
          '</body>');
        handleCallback(u);
      });
      srv.on('error', reject);
      srv.listen(0, '127.0.0.1', () => { loopPort = srv.address().port; loopServer = srv; resolve(loopPort); });
    });
  }

  function grabFromUrl(u) {
    if (!sess || !sess.redirectUri || !u) return;
    if (!u.startsWith(sess.redirectUri)) return;
    let q = '';
    const qi = u.indexOf('?');
    if (qi >= 0) q = u.slice(qi + 1);
    try { handleCallback(new URL('http://x/?' + q)); } catch {}
  }

  function wireCodeSniffer() {
    page.on(msg => {
      if (!sess) return;
      const m = msg.method;
      if (m === 'Network.requestWillBeSent') {
        const u = msg.params && msg.params.request && msg.params.request.url;
        if (u) grabFromUrl(u);
      } else if (m === 'Page.frameRequestedNavigation') {
        const u = msg.params && msg.params.url;
        if (u) grabFromUrl(u);
      } else if (m === 'Page.frameStartedLoading') {
        // 无 url
      } else if (m === 'Network.loadingFailed') {
        const u = ''; // url 在 request 事件里已抓
      }
    });
  }

  async function exchange() {
    if (!sess || !sess.code) return;
    sess.phase = 'exchanging';
    const body = new URLSearchParams();
    body.set('grant_type', 'authorization_code');
    body.set('code', sess.code);
    body.set('redirect_uri', sess.redirectUri);
    body.set('client_id', clientId);
    body.set('code_verifier', sess.verifier);
    let url = authOrigin.replace(/\/+$/, '') + '/auth/oauth/token';
    let r, txt;
    try {
      r = await fetch(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
          Accept: 'application/json',
          'User-Agent': 'QwenWorkCN/2.4.7 (Windows NT 10.0; Win64; x64)'
        },
        body: body.toString()
      });
      txt = await r.text();
    } catch (e) {
      sess.phase = 'error';
      sess.error = 'token 请求失败：' + String(e && e.message || e);
      return;
    }
    if (!r.ok) {
      sess.phase = 'error';
      sess.error = 'token ' + r.status + ' ' + txt.slice(0, 300);
      log('oauthlogin token failed', { status: r.status, body: txt.slice(0, 300) });
      // 换端点名再试一次（部分部署是 /oauth2/token）
      if (r.status === 404) {
        try {
          const r2 = await fetch(authOrigin.replace(/\/+$/, '') + '/oauth2/token', {
            method: 'POST',
            headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
            body: body.toString()
          });
          const t2 = await r2.text();
          if (r2.ok) { txt = t2; r = r2; }
        } catch {}
      }
      if (!r.ok) return;
    }
    let j;
    try { j = JSON.parse(txt); } catch {
      sess.phase = 'error'; sess.error = 'token 响应不是 JSON：' + txt.slice(0, 200); return;
    }
    const access = j.access_token || j.accessToken || '';
    const refresh = j.refresh_token || j.refreshToken || '';
    if (!access) {
      sess.phase = 'error';
      sess.error = 'token 响应里没有 access_token：' + txt.slice(0, 200);
      return;
    }
    const peek = jwtPeek(access);
    const ttl = Number(j.expires_in || 0) || 0;
    const expiresAt = ttl ? Date.now() + ttl * 1000 : (peek.exp ? peek.exp * 1000 : Date.now() + 3600 * 1000);
    sess.tokens = {
      token: access,
      refreshToken: refresh,
      expiresAt,
      tokenType: j.token_type || 'Bearer',
      scope: j.scope || scope,
      idToken: j.id_token || '',
      email: peek.email || peek.preferred_username || '',
      sub: peek.sub || ''
    };
    sess.phase = 'done';
    log('oauthlogin tokens ready', { hasRefresh: !!refresh, email: sess.tokens.email || '(none)' });
  }

  /* ---------- 对外 ---------- */

  async function start({ useHeadless = true } = {}) {
    if (busy) throw new Error('登录窗口正在忙，稍等再来');
    busy = true;
    try {
      const { verifier, challenge } = pkce();
      const state = b64url(crypto.randomBytes(16));
      // 先关掉上一轮可能残留的回环端口
      closeLoop();
      const port = await startLoopback();
      sess = {
        id: 'oa_' + crypto.randomBytes(6).toString('hex'),
        verifier, challenge, state,
        redirectUri: `http://127.0.0.1:${port}/oauth/callback`,
        startedAt: Date.now(),
        phase: 'opening', code: '', tokens: null, error: '', url: '', hint: '', shot: null, shotAt: 0
      };
      consumed = new Set();
      await ensure(useHeadless);
      await newPage(buildAuthUrl(challenge, state));
      sess.phase = 'await_user';
      log('oauthlogin started', { id: sess.id, redirect: sess.redirectUri, client: clientId });
      return { ok: true, id: sess.id, url: buildAuthUrl(challenge, state, false) };
    } catch (e) {
      closeLoop();
      throw e;
    } finally { busy = false; }
  }

  function buildAuthUrl(challenge, state, withSecrets = true) {
    const u = new URL(authOrigin.replace(/\/+$/, '') + '/oauth2/auth');
    u.searchParams.set('response_type', 'code');
    u.searchParams.set('client_id', clientId);
    u.searchParams.set('redirect_uri', sess ? sess.redirectUri : '');
    u.searchParams.set('state', state);
    u.searchParams.set('code_challenge', challenge);
    u.searchParams.set('code_challenge_method', 'S256');
    if (scope) u.searchParams.set('scope', scope);
    if (resource) u.searchParams.set('resource', resource);
    return u.toString();
  }

  async function shot() {
    if (!page) return null;
    try {
      const r = await page.send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false }, 12000);
      if (sess) { sess.shot = r.data; sess.shotAt = Date.now(); }
      return r.data;
    } catch { return null; }
  }

  async function evaluate(expr, timeoutMs = 8000) {
    if (!page) throw new Error('浏览器没启动');
    const r = await page.send('Runtime.evaluate', { expression: expr, awaitPromise: true, returnByValue: true, timeout: timeoutMs }, timeoutMs + 3000);
    if (r && r.exceptionDetails) throw new Error('page js: ' + JSON.stringify(r.exceptionDetails).slice(0, 200));
    return r && r.result ? r.result.value : undefined;
  }

  /** 模拟点击（坐标按 Emulation 设定的 CSS 像素空间 VIEW.w x VIEW.h） */
  async function click(x, y, opts = {}) {
    if (!page) throw new Error('浏览器没启动');
    const px = Math.max(0, Math.min(VIEW.w - 1, Number(x) || 0));
    const py = Math.max(0, Math.min(VIEW.h - 1, Number(y) || 0));
    const clickCount = Math.min(3, Math.max(1, Number(opts.clickCount) || 1));
    // 先移一下鼠标，很多页面靠 mouseover 才亮出可点区域
    try { await page.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: px, y: py, button: 'none', buttons: 0 }); } catch {}
    await sleep(20);
    for (const type of ['mousePressed', 'mouseReleased']) {
      await page.send('Input.dispatchMouseEvent', { type, x: px, y: py, button: 'left', clickCount, buttons: type === 'mousePressed' ? 1 : 0 });
      await sleep(40);
    }
    if (clickCount > 1) await click(px, py, { clickCount: 1 });
  }

  /** 点一下再输入（输入框必须先拿到焦点，insertText 才是往它里面塞） */
  async function clickType(x, y, text) {
    await click(x, y);
    await sleep(140);
    const s = String(text === undefined || text === null ? '' : text);
    if (s) await typeText(s);
  }

  /** 滚轮（页面比 720 高时用） */
  async function scroll(x, y, deltaY) {
    if (!page) throw new Error('浏览器没启动');
    const px = Math.max(0, Math.min(VIEW.w - 1, Number(x) || VIEW.w / 2));
    const py = Math.max(0, Math.min(VIEW.h - 1, Number(y) || VIEW.h / 2));
    await page.send('Input.dispatchMouseEvent', { type: 'mouseWheel', x: px, y: py, deltaX: 0, deltaY: Number(deltaY) || 320, buttons: 0 });
  }

  /** 往当前焦点输入文本（中文用 insertText） */
  async function typeText(text) {
    if (!page) throw new Error('浏览器没启动');
    await page.send('Input.insertText', { text: String(text) });
  }

  async function key(name) {
    if (!page) throw new Error('浏览器没启动');
    const map = {
      Enter: { windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13, key: 'Enter', code: 'Enter', text: '\r' },
      Backspace: { windowsVirtualKeyCode: 8, nativeVirtualKeyCode: 8, key: 'Backspace', code: 'Backspace' },
      Tab: { windowsVirtualKeyCode: 9, nativeVirtualKeyCode: 9, key: 'Tab', code: 'Tab' },
      Escape: { windowsVirtualKeyCode: 27, nativeVirtualKeyCode: 27, key: 'Escape', code: 'Escape' },
      Delete: { windowsVirtualKeyCode: 46, nativeVirtualKeyCode: 46, key: 'Delete', code: 'Delete' },
      Space: { windowsVirtualKeyCode: 32, nativeVirtualKeyCode: 32, key: ' ', code: 'Space', text: ' ' },
      ArrowDown: { windowsVirtualKeyCode: 40, nativeVirtualKeyCode: 40, key: 'ArrowDown', code: 'ArrowDown' },
      ArrowUp: { windowsVirtualKeyCode: 38, nativeVirtualKeyCode: 38, key: 'ArrowUp', code: 'ArrowUp' },
      ArrowLeft: { windowsVirtualKeyCode: 37, nativeVirtualKeyCode: 37, key: 'ArrowLeft', code: 'ArrowLeft' },
      ArrowRight: { windowsVirtualKeyCode: 39, nativeVirtualKeyCode: 39, key: 'ArrowRight', code: 'ArrowRight' }
    };
    const d = map[name] || { key: name, code: name };
    await page.send('Input.dispatchKeyEvent', { type: 'keyDown', ...d });
    await page.send('Input.dispatchKeyEvent', { type: 'keyUp', ...d });
  }

  async function navigate(url) {
    if (!page) throw new Error('浏览器没启动');
    await page.send('Page.navigate', { url });
  }

  async function status(withShot = false) {
    if (!sess) return { phase: 'idle', alive: false };
    let url = '';
    let body = '';
    if (page) {
      try { url = String(await evaluate('location.href')); } catch {}
      try { body = String(await evaluate('document.body ? document.body.innerText.slice(0,400) : ""')); } catch {}
    }
    if (url) sess.url = url;
    if (body) sess.hint = body.replace(/\s+/g, ' ').slice(0, 180);
    // 兜底：如果页面地址自己变成 qwenwork-cn:// 也能抓到（有些环境 requestWillBeSent 不发）
    if (url) grabFromUrl(url);
    const out = {
      phase: sess.phase,
      id: sess.id,
      elapsedMs: Date.now() - sess.startedAt,
      url: sess.url,
      hint: sess.hint,
      error: sess.error,
      alive: !!page,
      vw: VIEW.w, vh: VIEW.h, dsf: VIEW.dsf,
      hasCode: !!sess.code,
      tokens: sess.tokens ? { hasRefresh: !!sess.tokens.refreshToken, email: sess.tokens.email, expiresAt: sess.tokens.expiresAt } : null
    };
    if (withShot) {
      const b64 = await shot();
      if (b64) out.image = b64;
    }
    return out;
  }

  /** 取走凭据（取走后会话作废，防止重复加账号） */
  function take() {
    if (!sess || sess.phase !== 'done' || !sess.tokens) throw new Error('还没拿到凭据（当前阶段：' + (sess ? sess.phase : 'idle') + '）');
    const t = sess.tokens;
    sess.phase = 'taken';
    return t;
  }

  async function cancel() {
    if (sess) sess.phase = 'cancelled';
    closeLoop();
    await kill();
    sess = null;
  }

  async function stop() {
    closeLoop();
    await kill();
    sess = null;
  }

  return {
    start, status, shot, evaluate, click, clickType, scroll, typeText, key, navigate,
    take, cancel, stop, kill,
    viewport: VIEW,
    get session() { return sess; },
    buildAuthUrl
  };
}
