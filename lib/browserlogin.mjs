/* browserlogin.mjs —— 用真 Chrome（CDP）代跑网页登录，绕开 UMID 风控
 *
 * 为什么不用 node fetch 直接打：
 *   POST /auth/qr-login/transactions 需要阿里 UMID 生成的 bx-ua / bx-umidtoken / bx-et，
 *   Node 侧无法复现（服务端返回 {"code":"bad-request","msg":"invalid QR login request"}）。
 *   所以改由真浏览器执行页面脚本、由浏览器自己发请求。
 *
 * 用法：
 *   const bl = makeBrowserLogin({ cfg, log, chromium, profileDir });
 *   await bl.ensure();                 // 拉起 chrome（headless or 有头）
 *   const s = await bl.openQr();       // 打开 signin、切到扫码 tab、截图
 *   const p = await bl.state();        // 当前状态 + 最新截图
 *   const c = await bl.cookies();      // 已登录则导出 cookie
 */
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';

const SIGNIN = 'https://qwenwork.cn/signin';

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
      ws.addEventListener('error', e => { clearTimeout(t); reject(new Error('CDP connect error')); }, { once: true });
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

async function httpJson(url, timeoutMs = 3000) {
  const ac = new AbortController();
  const t = setTimeout(() => ac.abort(), timeoutMs);
  try {
    const r = await fetch(url, { signal: ac.signal });
    if (!r.ok) throw new Error('HTTP ' + r.status);
    return await r.json();
  } finally { clearTimeout(t); }
}

const sleep = ms => new Promise(r => setTimeout(r, ms));

export function makeBrowserLogin({ cfg, log, chromium, profileDir, port = 9333 }) {
  let proc = null;
  let page = null;          // CDP (page)
  let targetId = null;
  let headless = true;
  let lastShot = { at: 0, b64: null };
  let lastState = { phase: 'idle', url: '', hint: '' };
  let busy = false;

  function args(hl) {
    const a = [
      '--remote-debugging-port=' + port,
      '--user-data-dir=' + profileDir,
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-features=Translate,MediaRouter',
      '--lang=zh-CN',
      '--window-size=520,760',
      '--window-position=60,60'
    ];
    if (hl) a.push('--headless=new', '--disable-gpu', '--hide-scrollbars', '--mute-audio');
    else a.push('--new-window', '--start-maximized');
    a.push('about:blank');
    return a;
  }

  async function portAlive() {
    try { const v = await httpJson('http://127.0.0.1:' + port + '/json/version', 1200); return !!v.webSocketDebuggerUrl; }
    catch { return false; }
  }

  async function ensure(useHeadless = true) {
    if (await portAlive()) {
      if (headless !== useHeadless) { await kill(); }
      else return;
    }
    if (!chromium) throw new Error('没找到 Chrome 可执行文件');
    try { fs.mkdirSync(profileDir, { recursive: true }); } catch {}
    headless = useHeadless;
    log('browserlogin launching chrome', { headless: useHeadless, port });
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
      const bws = v.webSocketDebuggerUrl;
      if (bws) {
        const b = new CDP(bws);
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
    // 找到这个 target 的 ws
    for (let i = 0; i < 40; i++) {
      const list = await httpJson('http://127.0.0.1:' + port + '/json/list');
      const t = list.find(x => x.id === tid);
      if (t && t.webSocketDebuggerUrl) {
        page = new CDP(t.webSocketDebuggerUrl);
        await page.connect();
        await page.send('Page.enable');
        await page.send('Runtime.enable');
        await page.send('Network.enable');
        await page.send('Emulation.setDeviceMetricsOverride', { width: 480, height: 720, deviceScaleFactor: 2, mobile: false });
        await page.send('Page.navigate', { url });
        return tid;
      }
      await sleep(200);
    }
    throw new Error('CDP 页面 ws 拿不到');
  }

  async function evalJs(expr, timeoutMs = 8000) {
    const r = await page.send('Runtime.evaluate', {
      expression: expr, awaitPromise: true, returnByValue: true, timeout: timeoutMs
    }, timeoutMs + 3000);
    if (r && r.exceptionDetails) throw new Error('page js error: ' + JSON.stringify(r.exceptionDetails).slice(0, 200));
    return r && r.result ? r.result.value : undefined;
  }

  async function shot(maxWidth = 460) {
    const r = await page.send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false }, 12000);
    lastShot = { at: Date.now(), b64: r.data };
    return r.data;
  }

  /* ---------- 打开扫码页 ---------- */

  async function openQr() {
    if (busy) throw new Error('登录窗口正在忙，稍等再来');
    busy = true;
    try {
      await ensure(true);
      await newPage(SIGNIN);
      // 等 React 渲染
      for (let i = 0; i < 60; i++) {
        await sleep(300);
        try {
          const ready = await evalJs(`!!document.querySelector('input[type=tel], canvas, section')`);
          if (ready) break;
        } catch {}
      }
      await sleep(800);
      // 切到「扫码登录」tab
      const switched = await evalJs(`(() => {
        const txt = s => (s || '').replace(/\\s+/g, '');
        const all = [...document.querySelectorAll('button,div[role=tab],a,span')];
        const hit = all.find(el => txt(el.textContent) === '扫码登录') || all.find(el => txt(el.textContent).includes('扫码登录') && el.children.length <= 3);
        if (hit) { hit.click(); return 'clicked:' + txt(hit.textContent).slice(0,8); }
        return 'no-tab';
      })()`);
      log('browserlogin switched', { switched });
      await sleep(1500);
      const b64 = await shot();
      lastState = { phase: 'qr', url: SIGNIN, hint: String(switched) };
      return { ok: true, image: b64, note: String(switched) };
    } finally { busy = false; }
  }

  /* ---------- 有头模式：短信登录 ---------- */

  async function openHuman(reason) {
    if (busy) throw new Error('登录窗口正在忙');
    busy = true;
    try {
      await ensure(false);
      await newPage(SIGNIN);
      for (let i = 0; i < 40; i++) { await sleep(250); try { if (await evalJs(`!!document.querySelector('input[type=tel]')`)) break; } catch {} }
      lastState = { phase: 'human', url: SIGNIN, hint: reason || '短信/滑块请在弹窗里完成' };
      return { ok: true, headless: false };
    } finally { busy = false; }
  }

  /* ---------- 状态 ---------- */

  async function state() {
    if (!page) return { ...lastState, alive: false };
    let url = '', text = '';
    try {
      url = String(await evalJs('location.href'));
      text = String(await evalJs('document.body ? document.body.innerText.slice(0,600) : ""'));
    } catch { return { ...lastState, alive: false }; }
    let phase = lastState.phase;
    if (/\/app(\/|$|\?)/.test(url) && !/signin/.test(url)) phase = 'logged_in';
    else if (/signin/.test(url)) phase = 'qr';
    const cookies = await cookiesQuiet();
    const names = cookies.map(c => c.name);
    const authed = names.some(n => /^(qwenwork_session|_tb_token_|cookie2|sgcookie|csg|munb|login_|aliyun_|QwenWork)/i.test(n));
    lastState = { phase: authed && phase !== 'qr' ? 'logged_in' : phase, url, hint: text.replace(/\n+/g, ' ').slice(0, 160) };
    return { ...lastState, alive: true, cookies: names };
  }

  async function cookiesQuiet() {
    try {
      const r = await page.send('Network.getAllCookies', {}, 6000);
      return (r && r.cookies) || [];
    } catch { return []; }
  }

  async function cookies() {
    if (!page) throw new Error('浏览器没启动');
    const list = await cookiesQuiet();
    const forDomain = list.filter(c => /qwenwork|mulerun|aliyun|taobao|alibaba/i.test(c.domain || ''));
    return { all: list.length, keep: forDomain };
  }

  async function screenshot() {
    if (!page) throw new Error('浏览器没启动');
    return await shot();
  }

  async function stop() { await kill(); lastState = { phase: 'idle', url: '', hint: '' }; }

  return { ensure, openQr, openHuman, state, cookies, screenshot, stop, kill };
}
