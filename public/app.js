/* QwenWork Gateway · 控制面板（分页版 · 浅色默认） */

const $ = (s, r = document) => r.querySelector(s);
const $$ = (s, r = document) => [...r.querySelectorAll(s)];

const PAGE_TITLES = {
  overview: '概览',
  logs: '请求日志',
  accounts: '账号池',
  keys: 'API Key',
  models: '模型',
  connect: '接入方式',
  settings: '设置'
};

const state = {
  me: null,
  accounts: [],
  keys: [],
  models: [],
  recent: [],
  series: [],
  windows: {},
  es: null,
  page: 'overview',
  log: { page: 1, pageSize: 50, q: '', status: 'all', total: 0, pages: 1, pendingNew: 0 },
  searchTimer: null
};

/* ---------------- 工具 ---------------- */

function fmtNum(n) {
  if (n == null || isNaN(n)) return '—';
  n = Number(n);
  if (n >= 1e9) return (n / 1e9).toFixed(2) + 'B';
  if (n >= 1e6) return (n / 1e6).toFixed(2) + 'M';
  if (n >= 1e4) return (n / 1e3).toFixed(1) + 'k';
  if (n % 1 !== 0) return n.toFixed(2);
  return String(n);
}
function fmtMs(ms) {
  if (ms == null) return '—';
  if (ms < 1000) return Math.round(ms) + 'ms';
  return (ms / 1000).toFixed(2) + 's';
}
function fmtClock(ts) {
  const d = new Date(ts);
  const p = n => String(n).padStart(2, '0');
  return p(d.getMonth() + 1) + '-' + p(d.getDate()) + ' ' + p(d.getHours()) + ':' + p(d.getMinutes()) + ':' + p(d.getSeconds());
}
function fmtHms(ts) {
  const d = new Date(ts);
  const p = n => String(n).padStart(2, '0');
  return p(d.getHours()) + ':' + p(d.getMinutes()) + ':' + p(d.getSeconds());
}
function fmtAgo(ts) {
  if (!ts) return '—';
  const s = Math.round((Date.now() - ts) / 1000);
  if (s < 60) return s + 's 前';
  if (s < 3600) return Math.round(s / 60) + 'm 前';
  if (s < 86400) return Math.round(s / 3600) + 'h 前';
  return Math.round(s / 86400) + 'd 前';
}
function fmtLeft(ms) {
  if (ms == null) return '—';
  if (ms <= 0) return '已过期';
  const h = ms / 3600000;
  if (h < 1) return Math.round(ms / 60000) + ' 分钟';
  if (h < 48) return (Math.round(h * 10) / 10) + ' 小时';
  return Math.round(h / 24) + ' 天';
}
function esc(s) {
  return String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}
function toast(msg, isErr) {
  const t = $('#toast');
  t.textContent = msg;
  t.className = 'on' + (isErr ? ' err' : '');
  clearTimeout(t._tm);
  t._tm = setTimeout(() => { t.className = ''; }, 2800);
}
async function copy(text) {
  try { await navigator.clipboard.writeText(text); return true; }
  catch {
    const ta = document.createElement('textarea');
    ta.value = text; ta.style.position = 'fixed'; ta.style.opacity = '0';
    document.body.appendChild(ta); ta.select();
    try { document.execCommand('copy'); } catch {}
    ta.remove(); return true;
  }
}

async function api(path, opts = {}) {
  const r = await fetch('/admin/api' + path, {
    credentials: 'same-origin',
    headers: { 'Content-Type': 'application/json' },
    ...opts,
    body: opts.body ? JSON.stringify(opts.body) : undefined
  });
  if (r.status === 401) { showLogin(); throw new Error('未登录'); }
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error((j.error && j.error.message) || ('HTTP ' + r.status));
  return j;
}

/* ---------------- 主题 ---------------- */

function currentTheme() { return document.documentElement.getAttribute('data-theme') || 'light'; }
function setTheme(t, animate) {
  const html = document.documentElement;
  if (animate !== false) {
    html.classList.add('theme-anim');
    clearTimeout(setTheme._t);
    setTheme._t = setTimeout(() => html.classList.remove('theme-anim'), 460);
  }
  html.setAttribute('data-theme', t);
  try { localStorage.setItem('qw-theme', t); } catch {}
  const b = $('#btnTheme');
  if (b) { b.classList.remove('spin'); void b.offsetWidth; b.classList.add('spin'); }
}
$('#btnTheme').addEventListener('click', () => {
  setTheme(currentTheme() === 'light' ? 'dark' : 'light');
});

/* ---------------- 登录 ---------------- */

function showLogin() {
  $('#login').style.display = 'flex';
  $('#app').classList.remove('on');
  setTimeout(() => $('#pwInput').focus(), 60);
}
function showApp() {
  $('#login').style.display = 'none';
  $('#app').classList.add('on');
}

$('#loginForm').addEventListener('submit', async e => {
  e.preventDefault();
  const msg = $('#loginMsg');
  msg.textContent = '';
  try {
    const r = await fetch('/admin/api/login', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      credentials: 'same-origin', body: JSON.stringify({ password: $('#pwInput').value })
    });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) { msg.textContent = (j.error && j.error.message) || '登录失败'; return; }
    $('#pwInput').value = '';
    await boot();
  } catch (err) { msg.textContent = String(err.message || err); }
});

$('#btnLogout').addEventListener('click', async () => {
  try { await fetch('/admin/api/logout', { method: 'POST', credentials: 'same-origin' }); } catch {}
  if (state.es) { state.es.close(); state.es = null; }
  location.hash = '';
  showLogin();
});

/* ---------------- 路由 ---------------- */

function go(page, opts) {
  if (!PAGE_TITLES[page]) page = 'overview';
  state.page = page;
  $$('.nav').forEach(n => n.classList.toggle('active', n.dataset.page === page));
  $$('.view').forEach(v => v.hidden = (v.id !== 'view-' + page));
  $('#pageTitle').textContent = PAGE_TITLES[page];
  $('#pageCrumb').textContent = '';
  closeSidebar();
  if (location.hash !== '#/' + page) history.replaceState(null, '', '#/' + page);
  if (page === 'logs' && !(opts && opts.keep)) loadLogs();
  if (page === 'settings') loadSettings();
  if (page === 'connect') renderConnect();
}

$$('.nav').forEach(n => n.addEventListener('click', () => go(n.dataset.page)));
document.addEventListener('click', e => {
  const g = e.target.closest('[data-goto]');
  if (g) go(g.dataset.goto);
});
window.addEventListener('hashchange', () => {
  const p = (location.hash || '').replace(/^#\/?/, '') || 'overview';
  if (p.indexOf('pw=') !== 0) go(p);
});

/* 移动端侧边栏抽屉 */
function openSidebar() { $('#sidebar').classList.add('open'); $('#sideMask').classList.add('on'); }
function closeSidebar() { $('#sidebar').classList.remove('open'); $('#sideMask').classList.remove('on'); }
$('#btnMenu').addEventListener('click', openSidebar);
$('#sideMask').addEventListener('click', closeSidebar);

/* ---------------- 启动 ---------------- */

async function boot() {
  try { state.me = await api('/me'); } catch { return; }
  showApp();

  const base = location.origin + '/v1';
  $('#baseUrl').textContent = base;
  $('#hostOnly').textContent = location.origin;
  $('#topStatus').innerHTML = '';

  await Promise.all([loadOverview(), loadAccounts(), loadKeys(), loadModels()]);
  try { const mk = await api('/masterkey'); $('#masterKey').textContent = mk.apiKey; masterKeyLoaded = true; } catch {}
  const hash = (location.hash || '').replace(/^#\/?/, '');
  go(PAGE_TITLES[hash] ? hash : 'overview');
  connectStream();
}

/* ---------------- 概览 ---------------- */

function setHero(d) {
  const h1 = (d.windows && d.windows.h1) || {};
  const m5 = (d.windows && d.windows.m5) || {};
  const big = $('#bigNum');
  big.dataset.v = String(h1.count || 0);
  big.textContent = fmtNum(h1.count || 0);
  $('#mRate').innerHTML = h1.successRate == null ? '—' : (h1.successRate + '<small>%</small>');
  const tk = $('#mTokens');
  tk.dataset.v = String(h1.totalTokens || 0);
  tk.innerHTML = fmtNum(h1.totalTokens || 0);
  $('#mLat').textContent = h1.p95 == null ? '—' : fmtMs(h1.p95);
  const acc = d.accounts || {};
  $('#mAcc').innerHTML = (acc.ok || 0) + '<small>/ ' + (acc.total || 0) + '</small>';

  if (d.balance != null) {
    const n = Number(d.balance);
    $('#mCredit').textContent = n >= 1000 ? (n / 1000).toFixed(2) + 'k' : n.toFixed(2);
    $('#mCredit').title = '冻结 ' + Number(d.freezeCredit || 0).toFixed(2) + ' 积分';
  }

  const up = d.uptimeSec || 0;
  let upTxt;
  if (up < 60) upTxt = '刚刚启动';
  else if (up < 3600) upTxt = '运行 ' + Math.round(up / 60) + ' 分钟';
  else if (up < 86400) upTxt = '运行 ' + Math.round(up / 3600) + ' 小时';
  else upTxt = '运行 ' + Math.round(up / 86400) + ' 天';
  $('#headMeta').textContent = upTxt;
  $('#bigDelta').textContent = m5.count ? '近 5 分钟 ' + m5.count + ' 次' : '';
}

function renderChart(series) {
  const el = $('#chart');
  if (!series || !series.length) { el.className = 'bars is-empty'; el.innerHTML = ''; return; }
  const totalCount = series.reduce((s, b) => s + b.count, 0);
  if (!totalCount) { el.className = 'bars is-empty'; el.innerHTML = ''; $('#chartPeak').textContent = ''; return; }
  el.className = 'bars';
  const max = Math.max(1, ...series.map(b => b.count));
  const last = series.length - 1;
  el.innerHTML = series.map((b, i) => {
    const h = Math.max(3, Math.round(b.count / max * 88));
    const cls = 'bar' + (i === last ? ' today' : '') + (b.err > 0 && !b.ok ? ' has-err' : '');
    return '<div class="' + cls + '" style="height:' + h + 'px" title="' + fmtClock(b.ts) + ' · ' + b.count + ' 次 · ' + fmtNum(b.tokens) + ' tok"></div>';
  }).join('');
  $('#chartPeak').textContent = '峰值 ' + max + ' /min';
}

function rowHtml(r) {
  const ok = r.status >= 200 && r.status < 400 && !r.error;
  const stTag = ok ? '<span class="tag ok">' + r.status + '</span>' : '<span class="tag err">' + (r.status || 'ERR') + '</span>';
  const tk = (r.promptTokens || 0) + (r.completionTokens || 0);
  return '<div class="row">' +
    '<div class="ic"><span class="dot ' + (ok ? 'ok' : 'err') + '"></span></div>' +
    '<div class="body">' +
      '<div class="line1">' + esc(r.model || '(none)') + stTag + (r.stream ? '<span class="tag">stream</span>' : '') + '</div>' +
      '<div class="line2"><span class="mono">' + fmtHms(r.t) + '</span><span class="sep">·</span>' + esc(r.accountLabel || '—') + '</div>' +
    '</div>' +
    '<div class="right">' +
      '<span class="num">' + fmtNum(tk) + '</span><span class="num2">tok</span>' +
      '<span class="num2">' + fmtMs(r.ms) + '</span>' +
    '</div>' +
  '</div>';
}

function renderRecent(rows) {
  const el = $('#recentRows');
  if (!rows || !rows.length) { el.innerHTML = '<div class="empty">暂无请求</div>'; $('#recentCnt').textContent = ''; return; }
  $('#recentCnt').textContent = '最近 ' + Math.min(rows.length, 12) + ' 条';
  el.innerHTML = rows.slice(0, 12).map(rowHtml).join('');
}

async function loadOverview() {
  const d = await api('/overview');
  state.windows = d.windows; state.series = d.series; state.recent = d.recent;
  state.accounts = (d.accounts && d.accounts.list) || state.accounts;
  setHero(d);
  renderChart(d.series);
  renderRecent(d.recent);
  renderAccounts(state.accounts);
  $('#navModelCnt').textContent = '';
}

/* ---------------- 请求日志（分页） ---------------- */

function renderLogTable(rows) {
  const el = $('#logBody');
  if (!rows || !rows.length) {
    el.innerHTML = '<tr><td colspan="7" style="text-align:center;color:var(--ink-3);padding:30px">没有符合条件的请求</td></tr>';
    return;
  }
  el.innerHTML = rows.map(r => {
    const ok = r.status >= 200 && r.status < 400 && !r.error;
    const tk = (r.promptTokens || 0) + (r.completionTokens || 0);
    return '<tr title="' + esc(r.error || (r.model + ' · ' + r.path)) + '">' +
      '<td class="mono">' + fmtHms(r.t) + '</td>' +
      '<td><span class="' + (ok ? 'st2' : 'st4') + '">' + (r.status || 'ERR') + '</span></td>' +
      '<td>' + esc(r.model || '(none)') + (r.stream ? ' <span style="color:var(--ink-3)">·s</span>' : '') + '</td>' +
      '<td style="color:var(--ink-2)">' + esc(r.accountLabel || '—') + '</td>' +
      '<td class="num">' + fmtNum(tk) + '</td>' +
      '<td class="num">' + fmtMs(r.ms) + '</td>' +
      '<td class="num" style="color:var(--ink-3)">' + esc(String(r.keyName || (r.keyId === 'master' ? 'master' : ''))) + '</td>' +
    '</tr>';
  }).join('');
}

async function loadLogs() {
  const q = new URLSearchParams({ page: state.log.page, pageSize: state.log.pageSize, q: state.log.q, status: state.log.status });
  const d = await api('/requests?' + q);
  state.log.total = d.total; state.log.pages = d.pages; state.log.page = d.page;
  state.log.pendingNew = 0;
  renderLogTable(d.requests);
  $('#logRange').textContent = d.total ? ('第 ' + ((d.page - 1) * d.pageSize + 1) + '–' + Math.min(d.total, d.page * d.pageSize) + ' 条 / 共 ' + d.total) : '共 0 条';
  $('#logPage').textContent = d.page + ' / ' + d.pages;
  $('#logMeta').textContent = '环形缓冲 ' + d.all + ' 条';
  $('#navLogCnt').textContent = '';
  $('#logPrev').disabled = d.page <= 1;
  $('#logNext').disabled = d.page >= d.pages;
}

$('#logSearch').addEventListener('input', e => {
  clearTimeout(state.searchTimer);
  state.searchTimer = setTimeout(() => { state.log.q = e.target.value.trim(); state.log.page = 1; loadLogs(); }, 300);
});
$('#logStatusSeg').addEventListener('click', e => {
  const b = e.target.closest('[data-st]');
  if (!b) return;
  $$('#logStatusSeg button').forEach(x => x.classList.toggle('on', x === b));
  state.log.status = b.dataset.st; state.log.page = 1; loadLogs();
});
$('#logPageSize').addEventListener('change', e => { state.log.pageSize = Number(e.target.value); state.log.page = 1; loadLogs(); });
$('#logPrev').addEventListener('click', () => { if (state.log.page > 1) { state.log.page--; loadLogs(); } });
$('#logNext').addEventListener('click', () => { if (state.log.page < state.log.pages) { state.log.page++; loadLogs(); } });
$('#logRefresh').addEventListener('click', () => loadLogs());

/* ---------------- 账号 ---------------- */

function glyphFor(status, readable) {
  if (readable === false) return '<span class="glyph bad"></span>';
  if (status === 'ok') return '<span class="glyph s3"><i></i><i></i><i></i></span>';
  if (status === 'expiring') return '<span class="glyph s2"><i></i><i></i><i></i></span>';
  if (status === 'unknown') return '<span class="glyph s1"><i></i><i></i><i></i></span>';
  return '<span class="glyph bad"></span>';
}
function statusText(status, readable) {
  if (readable === false) return '凭据读取失败';
  if (status === 'ok') return '正常';
  if (status === 'expiring') return '即将过期';
  if (status === 'expired') return '已过期';
  if (status === 'invalid') return '凭据失效';
  return '未检测';
}

function renderAccounts(list) {
  state.accounts = list || [];
  const el = $('#accRows');
  const ok = list.filter(a => a.status === 'ok' && a.enabled).length;
  $('#navAccCnt').textContent = list.length;
  $('#accMeta').textContent = ok + ' / ' + list.length + ' 可用';
  if (!list.length) { el.innerHTML = '<div class="empty">还没有账号，点「添加账号」把一个 auth-v2.dat 挂上来</div>'; return; }
  el.innerHTML = list.map(a => {
    const left = a.hostRemainingMinutes == null ? null : a.hostRemainingMinutes * 60000;
    const u = a.usage || {};
    const req = u.requests || 0, err = u.errors || 0;
    const rate = req ? Math.round((req - err) / req * 100) : null;
    const cooling = (a.cooldownUntil || 0) > Date.now();
    const sub = [statusText(a.status, a.readable)];
    if (left != null) sub.push('token 还剩 ' + fmtLeft(left));
    sub.push(req + ' 次');
    if (rate != null) sub.push('成功率 ' + rate + '%');
    if (cooling) sub.push('冷却中');
    const tags = (!a.enabled ? '<span class="tag">已停用</span>' : '') + (a.readable === false ? '<span class="tag err">读取失败</span>' : '');
    return '<div class="row">' +
      '<div class="ic">' + glyphFor(a.status, a.readable) + '</div>' +
      '<div class="body">' +
        '<div class="line1">' + esc(a.label) + tags + '</div>' +
        '<div class="line2">' + esc(sub.join(' · ')) + (a.email ? '<span class="sep">·</span><span class="mono">' + esc(a.email) + '</span>' : '') + '</div>' +
      '</div>' +
      '<div class="right">' +
        '<span class="num">' + fmtNum(u.totalTokens || 0) + '</span><span class="num2">tok</span>' +
        '<div class="acts">' +
          '<button class="btn ghost sm" data-act="refresh" data-id="' + esc(a.id) + '">续期</button>' +
          '<button class="btn ghost sm" data-act="test" data-id="' + esc(a.id) + '">测试</button>' +
          '<button class="btn ghost sm" data-act="toggle" data-id="' + esc(a.id) + '">' + (a.enabled ? '停用' : '启用') + '</button>' +
          '<button class="btn ghost sm danger" data-act="del" data-id="' + esc(a.id) + '">删除</button>' +
        '</div>' +
      '</div>' +
    '</div>';
  }).join('');
}

$('#accRows').addEventListener('click', async e => {
  const b = e.target.closest('[data-act]');
  if (!b) return;
  const id = b.dataset.id, act = b.dataset.act;
  const acc = state.accounts.find(a => a.id === id);
  b.disabled = true;
  try {
    if (act === 'refresh') { const r = await api('/accounts/' + id + '/refresh', { method: 'POST' }); toast('续期成功 · 有效至 ' + new Date(r.hostExpiresAt).toLocaleString('zh-CN')); }
    else if (act === 'test') { const r = await api('/accounts/' + id + '/test', { method: 'POST' }); toast('连通正常 · ' + r.baseUrl); }
    else if (act === 'toggle') { await api('/accounts/' + id, { method: 'PATCH', body: { enabled: !acc.enabled } }); toast(acc.enabled ? '已停用' : '已启用'); }
    else if (act === 'del') { if (!confirm('删除账号「' + acc.label + '」？auth-v2.dat 文件本身不会被删。')) return; await api('/accounts/' + id, { method: 'DELETE' }); toast('已删除'); }
    await loadOverview();
  } catch (err) { toast(String(err.message || err), true); }
  finally { b.disabled = false; }
});

async function loadAccounts() {
  const d = await api('/accounts');
  renderAccounts(d.accounts);
}

$('#btnAddAcc').addEventListener('click', () => {
  openModal('添加账号', '把一个已登录 QwenWork 客户端的 auth-v2.dat 挂进账号池。多份凭据 = 多号轮换，失败自动切换。',
    '<div class="fg"><label>auth-v2.dat 绝对路径</label><div class="field"><input id="fPath" placeholder="C:\\Users\\你\\AppData\\Roaming\\QwenWorkCN\\auth-v2.dat"></div><div class="hint">默认目录：%APPDATA%\\QwenWorkCN\\auth-v2.dat</div></div>' +
    '<div class="fg"><label>备注名（可空）</label><div class="field"><input id="fLabel" placeholder="账号 A"></div></div>',
    async () => {
      const authFile = $('#fPath').value.trim(), label = $('#fLabel').value.trim();
      if (!authFile) throw new Error('路径不能为空');
      await api('/accounts', { method: 'POST', body: { authFile, label } });
      toast('账号已添加');
      await loadAccounts(); await loadOverview();
    });
});

/* ---------------- 账号登录窗口（真浏览器跑 qwenwork 授权页）---------------- */

let lwTimer = null, lwDone = false, lwBusy = false;

function lwPhaseText(p) {
  return ({
    opening: '正在打开浏览器…',
    await_user: '等待你在画面里完成登录',
    code: '已拿到授权码，正在换票…',
    exchanging: '正在换取 token…',
    attaching: '正在写入账号池…',
    done: '授权成功',
    error: '出错了',
    cancelled: '已取消',
    taken: '已完成'
  })[p] || '准备中';
}

function lwSet(phase, tip) {
  const t = $('#lwPhase'); if (t) t.textContent = lwPhaseText(phase);
  const box = $('#lwState');
  if (box) box.className = 'lw-state' + (phase === 'error' ? ' err' : '') + (phase === 'done' || phase === 'taken' ? ' ok' : '');
  if (tip !== undefined) { const el = $('#lwTip'); if (el) el.textContent = tip || ''; }
}

function lwShot(b64) {
  const host = $('#lwShot');
  if (!host) return;
  const url = 'data:image/png;base64,' + b64;
  // 预加载完再换 src，避免 1.3 秒一次的白闪
  const pre = new Image();
  pre.onload = () => {
    const w = host.querySelector('#lwWait'); if (w) w.remove();
    let img = host.querySelector('img');
    if (!img) {
      img = document.createElement('img');
      img.alt = '登录画面';
      img.className = 'lw-img';
      img.draggable = false;
      host.appendChild(img);
    }
    img.src = url;
  };
  pre.src = url;
}

function lwStop() { if (lwTimer) { clearTimeout(lwTimer); lwTimer = null; } }

async function lwLoop() {
  lwTimer = null;
  if (lwDone) return;
  let s;
  try {
    s = await api('/login/browser/state?shot=1');
  } catch (e) {
    lwSet('error', String(e.message || e));
    lwDone = true;
    return;
  }
  if (s.image) lwShot(s.image);
  lwSet(s.phase, s.phase === 'error' ? (s.error || '') : '');
  if (s.alive && (lwBtnTick++ % 3) === 0) lwSyncButtons();
  if (s.phase === 'done' && !lwBusy) {
    lwBusy = true;
    lwSet('attaching');
    try {
      const r = await api('/login/browser/attach', { method: 'POST', body: { label: '' } });
      lwSet('done', '已加入账号池：' + (r.account && r.account.label ? r.account.label : '') +
        (r.hasRefresh ? '' : '（注意：这次没拿到 refreshToken）'));
      if (r.probe && r.probe.ok === false) lwSet('done', '账号已加入，但换票失败：' + r.probe.error);
      toast('账号已加入池');
      await loadAccounts(); await loadOverview();
    } catch (e) {
      lwSet('error', '写入失败：' + String(e.message || e));
    }
    lwDone = true;
    lwStop();
    return;
  }
  if (s.phase === 'error' || s.phase === 'cancelled') { lwDone = true; lwStop(); return; }
  lwTimer = setTimeout(lwLoop, 1300);
}

async function openLoginWin() {
  lwDone = false; lwBusy = false; lwStop();
  const mask = $('#lwMask');
  if (!mask) return;
  mask.classList.add('on');
  $('#lwShot').innerHTML = '<div class="lw-wait" id="lwWait">正在打开浏览器…</div>';
  $('#lwTip').textContent = '';
  const _p = $('#lwPos'); if (_p) _p.textContent = '点画面任意位置 = 在画面里点一下';
  const _i = $('#lwInput'); if (_i) _i.value = '';
  lwSet('opening');
  try {
    await api('/login/browser/start', { method: 'POST', body: { headless: true } });
  } catch (e) {
    lwSet('error', String(e.message || e));
    lwDone = true;
    return;
  }
  lwLoop();
}

$('#btnLoginWeb').addEventListener('click', openLoginWin);
$('#lwClose').addEventListener('click', async () => {
  lwDone = true; lwStop();
  $('#lwMask').classList.remove('on');
  try { await api('/login/browser/cancel', { method: 'POST' }); } catch {}
});
$('#lwMask').addEventListener('click', e => { if (e.target.id === 'lwMask') $('#lwClose').click(); });

/* ---- 登录画面交互：点哪打哪 ---- */

async function lwInput(body) {
  try { return await api('/login/browser/input', { method: 'POST', body }); }
  catch (e) { const t = $('#lwTip'); if (t) t.textContent = '操作失败：' + String(e.message || e); return null; }
}

function lwPokeRel(ev) {
  const host = $('#lwShot');
  const img = host && host.querySelector('img');
  if (!img) return null;
  const r = img.getBoundingClientRect();
  if (!r.width || !r.height) return null;
  const rx = Math.min(1, Math.max(0, (ev.clientX - r.left) / r.width));
  const ry = Math.min(1, Math.max(0, (ev.clientY - r.top) / r.height));
  return { rx, ry, gx: ev.clientX, gy: ev.clientY };
}

/* 操作完立刻重拍一张，别等 1.3 秒轮询 */
async function lwRepaint(delay = 260) {
  await new Promise(r => setTimeout(r, delay));
  if (lwTimer) { clearTimeout(lwTimer); lwTimer = null; }
  if (!lwDone) lwLoop();
}

$('#lwShot').addEventListener('click', async ev => {
  const rel = lwPokeRel(ev);
  if (!rel) return;
  const pos = $('#lwPos');
  if (pos) pos.textContent = '点击 ' + (rel.rx * 100).toFixed(1) + '% / ' + (rel.ry * 100).toFixed(1) + '% …';
  const r = await lwInput({ action: 'click', rx: rel.rx, ry: rel.ry });
  if (pos) pos.textContent = r ? ('最后一次点击：画面坐标 ' + r.x + ',' + r.y + '（视口 ' + r.vw + '×' + r.vh + '）') : '点击失败';
  lwRepaint(240);
});

$('#lwShot').addEventListener('keydown', ev => {
  const k = ev.key === 'Enter' ? 'Enter' : ev.key === 'Backspace' ? 'Backspace' : ev.key === 'Escape' ? 'Escape' : null;
  if (!k) return;
  ev.preventDefault();
  lwInput({ action: 'key', name: k });
  lwRepaint(240);
});

async function lwSendTyped() {
  const el = $('#lwInput');
  const t = el ? el.value : '';
  if (!t) { const tip = $('#lwTip'); if (tip) tip.textContent = '输入栏是空的：先在画面里点一下输入框，再在这里打字'; return; }
  await lwInput({ action: 'type', text: t });
  if (el) el.value = '';
  const tip = $('#lwTip'); if (tip) tip.textContent = '已打进画面：' + t;
  lwRepaint(240);
}

$('#lwSend').addEventListener('click', lwSendTyped);
$('#lwInput').addEventListener('keydown', ev => {
  if (ev.key !== 'Enter') return;
  ev.preventDefault();
  lwSendTyped();
});
$('#lwEnter').addEventListener('click', async () => { await lwInput({ action: 'key', name: 'Enter' }); lwRepaint(240); });
$('#lwDel').addEventListener('click', async () => { await lwInput({ action: 'key', name: 'Backspace' }); lwRepaint(240); });
$('#lwRefresh').addEventListener('click', async () => {
  try { const s = await api('/login/browser/state?shot=1'); if (s.image) lwShot(s.image); } catch {}
});

/* 快捷按钮：按文字点页面上的元素（不用猜坐标） */
document.querySelectorAll('.lw-quick [data-clicktext]').forEach(btn => {
  btn.addEventListener('click', async () => {
    const want = btn.dataset.clicktext;
    const tip = $('#lwTip');
    const r = await lwInput({ action: 'clickText', text: want });
    if (r && r.hit) { if (tip) tip.textContent = '已点：' + (r.hit.text || want) + '（' + r.hit.tag + '）'; }
    else if (tip) tip.textContent = '画面上没找到「' + want + '」，可能已经在这一页了';
    lwRepaint(320);
  });
});

/* 勾选框：这类页面的框是隐藏 input，物理点打不中，走后端 DOM click() */
$('#lwAgree').addEventListener('click', async () => {
  const tip = $('#lwTip');
  try {
    const r = await lwInput({ action: 'check' });
    if (!r || !r.boxes || !r.boxes.length) { if (tip) tip.textContent = '页面上没有勾选框'; return; }
    const ok = r.boxes.filter(b => b.checked).length;
    if (tip) tip.textContent = '已勾选 ' + ok + '/' + r.boxes.length + ' 个';
  } catch (e) { if (tip) tip.textContent = '勾选失败：' + String(e.message || e); }
  lwRepaint(320);
});

/* 画面上能点的东西，做成小标签——点标签 = 点画面 */
let lwBtnTick = 0;
async function lwSyncButtons() {
  let b;
  try { b = await api('/login/browser/buttons'); } catch { return; }
  const host = $('#lwQuick');
  if (!host) return;
  const skip = /^(中文（简体）|English|取消|关闭)$/;
  const items = (b.items || []).filter(x => x.text && !skip.test(x.text) && x.text.length >= 2).slice(0, 14);
  const boxes = (b.inputs || []).filter(x => x.type === 'checkbox' || x.type === 'radio');
  host.innerHTML = '';
  for (const it of items) {
    const c = document.createElement('button');
    c.className = 'chip';
    c.textContent = it.text;
    c.title = it.tag + ' @' + it.x + ',' + it.y;
    c.addEventListener('click', async () => {
      await lwInput({ action: 'clickText', text: it.text });
      const tip = $('#lwTip'); if (tip) tip.textContent = '已点：' + it.text;
      lwRepaint(320);
    });
    host.appendChild(c);
  }
  boxes.forEach((it, bi) => {
    const c = document.createElement('button');
    c.className = 'chip' + (it.checked ? ' on' : '');
    c.textContent = (it.checked ? '☑ ' : '☐ ') + (it.name || it.placeholder || '勾选框' + (bi + 1));
    c.addEventListener('click', async () => {
      await lwInput({ action: 'check', index: bi });
      lwRepaint(320);
    });
    host.appendChild(c);
  });
  if (!items.length && !boxes.length) host.innerHTML = '<span class="lw-none">（这一页没有可点的元素）</span>';
}

/* ---------------- API Key ---------------- */

function renderKeys(list) {
  state.keys = list || [];
  const el = $('#keyRows');
  $('#navKeyCnt').textContent = list.length;
  $('#keyCnt').textContent = list.length + ' 个';
  $('#keyMeta').textContent = list.length + ' 个';
  if (!list.length) { el.innerHTML = '<div class="empty">还没有 Key，点「新建 Key」生成一个</div>'; return; }
  el.innerHTML = list.map(k => {
    const u = k.usage || {};
    const sub = [u.requests ? u.requests + ' 次请求' : '未使用'];
    if (u.errors) sub.push(u.errors + ' 次失败');
    if (k.lastUsedAt) sub.push('最后 ' + fmtAgo(k.lastUsedAt));
    const masked = k.key.slice(0, 11) + '…' + k.key.slice(-4);
    return '<div class="row">' +
      '<div class="ic">' + (k.revoked ? '×' : 'K') + '</div>' +
      '<div class="body">' +
        '<div class="line1">' + esc(k.name) + (k.revoked ? '<span class="tag err">已吊销</span>' : '') + '</div>' +
        '<div class="line2"><span class="mono">' + esc(masked) + '</span><span class="sep">·</span>' + esc(sub.join(' · ')) + '</div>' +
      '</div>' +
      '<div class="right">' +
        '<span class="num">' + fmtNum(u.totalTokens || 0) + '</span><span class="num2">tok</span>' +
        '<div class="acts">' +
          '<button class="btn ghost sm" data-act="copy" data-id="' + esc(k.id) + '">复制</button>' +
          '<button class="btn ghost sm" data-act="rename" data-id="' + esc(k.id) + '">改名</button>' +
          (k.revoked ? '' : '<button class="btn ghost sm" data-act="revoke" data-id="' + esc(k.id) + '">吊销</button>') +
          '<button class="btn ghost sm danger" data-act="del" data-id="' + esc(k.id) + '">删除</button>' +
        '</div>' +
      '</div>' +
    '</div>';
  }).join('');
}

$('#keyRows').addEventListener('click', async e => {
  const b = e.target.closest('[data-act]');
  if (!b) return;
  const id = b.dataset.id, act = b.dataset.act;
  const k = state.keys.find(x => x.id === id);
  try {
    if (act === 'copy') { await copy(k.key); toast('已复制 Key'); }
    else if (act === 'rename') {
      openModal('修改 Key 备注名', '只改显示名，Key 本身不变，调用方无需改配置。',
        '<div class="fg"><label>备注名</label><div class="field"><input id="fKeyName" value="' + esc(k.name) + '" maxlength="60"></div></div>',
        async () => {
          const nm = $('#fKeyName').value.trim();
          if (!nm) throw new Error('名字不能为空');
          if (nm === k.name) return;
          await api('/keys/' + id, { method: 'PATCH', body: { name: nm } });
          toast('已改名');
          await loadKeys();
        }, '保存');
    }
    else if (act === 'revoke') { if (!confirm('吊销 Key「' + k.name + '」？吊销后无法恢复。')) return; await api('/keys/' + id + '/revoke', { method: 'POST' }); toast('已吊销'); await loadKeys(); }
    else if (act === 'del') { if (!confirm('彻底删除 Key「' + k.name + '」？')) return; await api('/keys/' + id, { method: 'DELETE' }); toast('已删除'); await loadKeys(); }
  } catch (err) { toast(String(err.message || err), true); }
});

let masterKeyLoaded = false;
async function loadKeys() {
  const d = await api('/keys');
  renderKeys(d.keys);
  if (!masterKeyLoaded) {
    try {
      const mk = await api('/masterkey');
      $('#masterKey').textContent = mk.apiKey;
      masterKeyLoaded = true;
    } catch {}
  }
}

$('#btnAddKey').addEventListener('click', () => {
  openModal('新建 API Key', '每个 Key 独立记账，可随时吊销。客户端把 Bearer 换成这个 Key 即可调用。',
    '<div class="fg"><label>名称</label><div class="field"><input id="fName" placeholder="用来区分的名字，比如 笔记本 / 服务器"></div></div>',
    async () => {
      const r = await api('/keys', { method: 'POST', body: { name: $('#fName').value.trim() } });
      await loadKeys();
      await copy(r.key.key);
      openModal('Key 已生成', '这串 Key 已复制到剪贴板。关掉后可在列表里点「复制」重新拿到。',
        '<div style="margin-bottom:6px"><span class="keyval" style="white-space:normal;word-break:break-all">' + esc(r.key.key) + '</span></div>',
        null, '知道了');
    });
});

$('#btnCopyMaster').addEventListener('click', async () => {
  const d = await api('/masterkey');
  await copy(d.apiKey); toast('Master Key 已复制');
});

/* ---------------- 模型 ---------------- */

function renderModels(list) {
  state.models = list || [];
  const el = $('#modelRows');
  $('#navModelCnt').textContent = list.length;
  $('#modelMeta').textContent = list.length + ' 个';
  if (!list.length) { el.innerHTML = '<div class="empty">暂无模型</div>'; return; }
  el.innerHTML = list.map(m =>
    '<div class="row">' +
      '<div class="ic" style="font-family:var(--mono);font-size:10px">M</div>' +
      '<div class="body">' +
        '<div class="line1"><span class="mono">' + esc(m.id) + '</span></div>' +
        '<div class="line2">' + esc(m.note || m.owner || '') + '</div>' +
      '</div>' +
      '<div class="right"><div class="acts"><button class="btn ghost sm" data-mcopy="' + esc(m.id) + '">复制 ID</button></div></div>' +
    '</div>'
  ).join('');
}

$('#modelRows').addEventListener('click', async e => {
  const b = e.target.closest('[data-mcopy]');
  if (!b) return;
  await copy(b.dataset.mcopy); toast('已复制 ' + b.dataset.mcopy);
});

async function loadModels() {
  const d = await api('/models');
  renderModels(d.models);
}

$('#btnRefreshModels').addEventListener('click', async e => {
  e.target.disabled = true;
  try { const r = await api('/models/refresh', { method: 'POST' }); await loadModels(); toast('已刷新 · ' + r.count + ' 个模型'); }
  catch (err) { toast(String(err.message || err), true); }
  finally { e.target.disabled = false; }
});

/* ---------------- 接入方式 ---------------- */

const ENDPOINTS = [
  ['POST', '/v1/chat/completions', 'OpenAI Chat Completions，主力端点'],
  ['POST', '/v1/completions', '旧版补全，内部转成 chat'],
  ['POST', '/v1/responses', 'OpenAI Responses API'],
  ['POST', '/v1/messages', 'Anthropic Messages 协议'],
  ['POST', '/v1/messages/count_tokens', '本地估算输入 token'],
  ['GET', '/v1/models', '模型列表'],
  ['GET', '/v1/balance', '剩余积分（credit）'],
  ['GET', '/healthz', '健康检查，无需鉴权']
];

let curlReady = false;
async function renderConnect() {
  if (curlReady) return;
  let mk = '';
  try { mk = (await api('/masterkey')).apiKey; } catch {}
  const base = location.origin + '/v1';
  $('#curlBox').textContent =
    'curl ' + base + '/chat/completions \\\n' +
    '  -H "Content-Type: application/json" \\\n' +
    '  -H "Authorization: Bearer ' + (mk || '<MASTER_KEY>') + '" \\\n' +
    '  -d \'{"model":"flash","messages":[{"role":"user","content":"hello"}]}\'';
  $('#epRows').innerHTML = ENDPOINTS.map(([m, p, d]) =>
    '<div class="row" style="min-height:44px">' +
      '<div class="ic mono" style="width:44px;font-size:10px">' + m + '</div>' +
      '<div class="body"><div class="line1"><span class="mono">' + p + '</span></div>' +
      '<div class="line2">' + esc(d) + '</div></div>' +
      '<div class="right"><div class="acts"><button class="btn ghost sm" data-ecopy="' + p + '">复制</button></div></div>' +
    '</div>'
  ).join('');
  curlReady = true;
}

$('#epRows').addEventListener('click', async e => {
  const b = e.target.closest('[data-ecopy]');
  if (!b) return;
  await copy(location.origin + b.dataset.ecopy); toast('已复制 URL');
});

$('#btnCopyBase').addEventListener('click', async () => { await copy(location.origin + '/v1'); toast('Base URL 已复制'); });
$('#btnCopyCurl').addEventListener('click', async () => { await copy($('#curlBox').textContent); toast('cURL 已复制'); });

/* ---------------- 设置 ---------------- */

let setReady = false;
async function loadSettings() {
  const c = await api('/config');
  const cfg = c.config;
  $('#setMeta').textContent = '端口 ' + cfg.port;
  const rows = [
    ['监听地址', cfg.listen + ':' + cfg.port + (cfg.ipv6 ? ' (双栈)' : '')],
    ['默认模型', cfg.defaultModel],
    ['需要客户端 Key', cfg.requireClientKey ? '是' : '否'],
    ['自动续期', cfg.autoRefresh ? '开' : '关'],
    ['429 重试', cfg.retryOn429 + ' 次'],
    ['失败切换上限', cfg.failoverAttempts + ' 个账号'],
    ['模型缓存', cfg.modelCacheHours + ' 小时'],
    ['Master Key（脱敏）', cfg.masterKey],
    ['应用目录', cfg.appDir],
    ['数据目录', cfg.dataDir]
  ];
  $('#setKv').innerHTML = rows.map(([k, v]) => '<div>' + esc(k) + '</div><div class="mono" style="word-break:break-all">' + esc(v) + '</div>').join('');
  $('#cfgPaths').innerHTML =
    'config.json &nbsp; <span style="color:var(--ink-3)">' + esc(cfg.dataDir) + '\\config.json</span><br>' +
    'auth-v2.dat &nbsp; <span style="color:var(--ink-3)">' + esc(cfg.appDir) + '\\auth-v2.dat</span><br>' +
    '请求日志 &nbsp; <span style="color:var(--ink-3)">' + esc(cfg.dataDir) + '\\requests.jsonl</span>';
  setReady = true;
}

/* ---------------- SSE ---------------- */

function setLive(on, txt) {
  $('#liveDot').className = 'dot ' + (on ? 'ok live' : 'idle');
  $('#liveTxt').textContent = txt || (on ? '实时连接' : '未连接');
}

function connectStream() {
  if (state.es) { state.es.close(); state.es = null; }
  const es = new EventSource('/admin/api/stream');
  state.es = es;
  es.addEventListener('snapshot', e => { try { applySnapshot(JSON.parse(e.data)); } catch {} });
  es.addEventListener('request', e => { try { onLiveRequest(JSON.parse(e.data)); } catch {} });
  es.onopen = () => setLive(true, '实时连接');
  es.onerror = () => { setLive(false, '重连中…'); if (es.readyState === EventSource.CLOSED) setTimeout(connectStream, 3000); };
}

function applySnapshot(s) {
  if (s.windows || s.balance != null || s.accounts) {
    const h1 = (s.windows && s.windows.h1) || {};
    const big = $('#bigNum'); big.dataset.v = String(h1.count || 0); big.textContent = fmtNum(h1.count || 0);
    $('#mRate').innerHTML = h1.successRate == null ? '—' : (h1.successRate + '<small>%</small>');
    const tk = $('#mTokens'); tk.dataset.v = String(h1.totalTokens || 0); tk.innerHTML = fmtNum(h1.totalTokens || 0);
    $('#mLat').textContent = h1.p95 == null ? '—' : fmtMs(h1.p95);
    if (s.balance != null) { const n = Number(s.balance); $('#mCredit').textContent = n >= 1000 ? (n / 1000).toFixed(2) + 'k' : n.toFixed(2); }
    if (Array.isArray(s.accounts)) { const ok = s.accounts.filter(a => a.status === 'ok').length; $('#mAcc').innerHTML = ok + '<small>/ ' + s.accounts.length + '</small>'; }
  }
  if (s.series) renderChart(s.series);
  if (s.recent && s.recent.length) { state.recent = s.recent; renderRecent(s.recent); }
}

function onLiveRequest(r) {
  // 概览页：即时累加 + 插入最近
  if (state.page === 'overview') {
    const ok = r.status >= 200 && r.status < 400 && !r.error;
    if (ok) {
      const cur = parseInt($('#bigNum').dataset.v || '0', 10) + 1;
      $('#bigNum').dataset.v = String(cur); $('#bigNum').textContent = fmtNum(cur);
    }
    const add = (r.promptTokens || 0) + (r.completionTokens || 0);
    if (add) { const t = parseInt($('#mTokens').dataset.v || '0', 10) + add; $('#mTokens').dataset.v = String(t); $('#mTokens').innerHTML = fmtNum(t); }
    state.recent.unshift(r);
    if (state.recent.length > 60) state.recent.length = 60;
    renderRecent(state.recent);
  }
  // 日志页第一页且无搜索：即时前插
  if (state.page === 'logs') {
    if (state.log.page === 1 && !state.log.q && state.log.status === 'all') {
      const tb = $('#logBody');
      if (tb && tb.rows.length && tb.rows[0].cells.length === 7) {
        const tr = document.createElement('tr');
        const ok = r.status >= 200 && r.status < 400 && !r.error;
        const tk = (r.promptTokens || 0) + (r.completionTokens || 0);
        tr.title = esc(r.error || (r.model + ' · ' + r.path));
        tr.innerHTML = '<td class="mono">' + fmtHms(r.t) + '</td><td><span class="' + (ok ? 'st2' : 'st4') + '">' + (r.status || 'ERR') + '</span></td><td>' + esc(r.model || '(none)') + (r.stream ? ' <span style="color:var(--ink-3)">·s</span>' : '') + '</td><td style="color:var(--ink-2)">' + esc(r.accountLabel || '—') + '</td><td class="num">' + fmtNum(tk) + '</td><td class="num">' + fmtMs(r.ms) + '</td><td class="num" style="color:var(--ink-3)">' + esc(String(r.keyName || (r.keyId === 'master' ? 'master' : ''))) + '</td>';
        tb.insertBefore(tr, tb.firstChild);
      }
    } else {
      state.log.pendingNew++;
      $('#navLogCnt').textContent = '+' + state.log.pendingNew;
    }
  }
}

/* 30s 兜底轮询 */
setInterval(async () => {
  if (!state.me || document.hidden) return;
  try { await loadOverview(); } catch {}
}, 30000);

/* ---------------- 弹窗 ---------------- */

let modalSubmit = null;
function openModal(title, sub, bodyHtml, onSubmit, okText) {
  const m = $('#modal');
  modalSubmit = onSubmit;
  m.innerHTML =
    '<h3>' + esc(title) + '</h3>' +
    (sub ? '<div class="sub">' + esc(sub) + '</div>' : '') +
    bodyHtml +
    '<div class="foot"><button class="btn ghost" data-mclose="1">关闭</button>' +
    (onSubmit ? '<button class="btn primary" data-mok="1">' + esc(okText || '确定') + '</button>' : '') + '</div>';
  $('#mask').classList.add('on');
  setTimeout(() => { const i = m.querySelector('input'); if (i) i.focus(); }, 60);
}
function closeModal() { $('#mask').classList.remove('on'); modalSubmit = null; }

$('#mask').addEventListener('click', e => {
  if (e.target.id === 'mask') return closeModal();
  if (e.target.closest('[data-mclose]')) return closeModal();
  const ok = e.target.closest('[data-mok]');
  if (ok && modalSubmit) {
    ok.disabled = true;
    Promise.resolve(modalSubmit()).then(closeModal).catch(e => toast(String(e.message || e), true)).finally(() => { ok.disabled = false; });
  }
});
document.addEventListener('keydown', e => {
  if (e.key === 'Escape') closeModal();
  if (e.key === 'Enter' && $('#mask').classList.contains('on') && modalSubmit && e.target.tagName === 'INPUT') {
    e.preventDefault();
    const ok = $('#modal').querySelector('[data-mok]');
    if (ok) ok.click();
  }
});

/* ---------------- 初始化 ---------------- */

async function tryHashLogin() {
  const m = /pw=([^&]+)/.exec(location.hash || '');
  if (!m) return false;
  const pw = decodeURIComponent(m[1]);
  history.replaceState(null, '', location.pathname);
  try {
    const r = await fetch('/admin/api/login', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      credentials: 'same-origin', body: JSON.stringify({ password: pw })
    });
    return r.ok;
  } catch { return false; }
}

(async function init() {
  try { const r = await fetch('/admin/api/me', { credentials: 'same-origin' }); if (r.ok) { await boot(); return; } } catch {}
  if (await tryHashLogin()) { await boot(); return; }
  showLogin();
})();
