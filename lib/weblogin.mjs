/* weblogin.mjs —— 网页端扫码 / 短信登录通道
 *
 * 上游（实测）：
 *   POST /auth/qr-login/transactions                        -> {code,data:{transaction_id,qr_url,status,expires_at,poll_after_ms}}
 *   POST /auth/qr-login/transactions/<id>/poll              -> {code,data:{status,poll_after_ms,redirect_to?,masked_phone?}}
 *   POST /user/phone/send-code                              -> body {transactionId,phoneNumber,captchaToken,nativeRiskParameters}
 *   POST /auth/qr-login/transactions/<id>/phone/complete    -> body {country_code,phone_number,code,agreement_accepted}
 *   POST /auth/qr-login/v1/transactions/<id>/phone/remaining-time
 *
 * poll 的 data.status 取值：pending | authorizing | processing | need_verify_phone | completed | denied | failed
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

export function makeWebLogin({ cfg, log, dataDir }) {
  const ORIGIN = String(cfg.webOrigin || 'https://qwenwork.cn').replace(/\/+$/, '');
  const jarDir = path.join(dataDir, 'weblogin');
  try { fs.mkdirSync(jarDir, { recursive: true }); } catch {}

  /* ---------------- cookie jar ---------------- */
  const sessions = new Map();      // txId -> { createdAt, cookies:Map, tx, phone, status }
  const TTL = 15 * 60 * 1000;

  function sweep() {
    const now = Date.now();
    for (const [k, v] of sessions) if (now - v.createdAt > TTL) sessions.delete(k);
  }
  const timer = setInterval(sweep, 60 * 1000);
  if (timer.unref) timer.unref();

  function jar(id) {
    let s = sessions.get(id);
    if (!s) { s = { createdAt: Date.now(), cookies: new Map(), tx: null, phone: null, status: 'new' }; sessions.set(id, s); }
    return s;
  }
  function absorb(id, res) {
    const s = jar(id);
    let list = [];
    try { list = typeof res.headers.getSetCookie === 'function' ? res.headers.getSetCookie() : []; } catch {}
    for (const line of list) {
      const first = String(line).split(';')[0];
      const eq = first.indexOf('=');
      if (eq <= 0) continue;
      s.cookies.set(first.slice(0, eq).trim(), first.slice(eq + 1).trim());
    }
  }
  function cookieHeader(id) {
    const s = sessions.get(id);
    if (!s || !s.cookies.size) return '';
    return [...s.cookies].map(([k, v]) => k + '=' + v).join('; ');
  }

  function baseHeaders(id, extra = {}) {
    const h = {
      Accept: 'application/json, text/plain, */*',
      'Content-Type': 'application/json',
      'User-Agent': UA,
      Origin: ORIGIN,
      Referer: ORIGIN + '/signin',
      'Accept-Language': 'zh-CN,zh;q=0.9',
      ...extra
    };
    const ck = cookieHeader(id);
    if (ck) h.Cookie = ck;
    return h;
  }

  async function call(id, url, body) {
    const res = await fetch(url, { method: 'POST', headers: baseHeaders(id), body: JSON.stringify(body || {}) });
    absorb(id, res);
    const txt = await res.text();
    let json = null;
    try { json = txt ? JSON.parse(txt) : null; } catch { /* 非 JSON 原样带出 */ }
    return { status: res.status, ok: res.ok, json, txt };
  }

  /* ---------------- 二维码 ---------------- */

  async function createQr() {
    const id = crypto.randomBytes(16).toString('hex');
    const s = jar(id);
    const r = await call(id, ORIGIN + '/auth/qr-login/transactions', { return_to: '/app' });
    if (!r.ok) {
      sessions.delete(id);
      throw Object.assign(new Error('上游创建二维码失败 HTTP ' + r.status + ' ' + r.txt.slice(0, 200)), { status: r.status });
    }
    const d = (r.json && r.json.data) || r.json || {};
    if (!d.transaction_id) {
      sessions.delete(id);
      throw new Error('上游没有返回 transaction_id：' + r.txt.slice(0, 200));
    }
    s.tx = d;
    s.status = d.status || 'pending';
    log('weblogin qr created', { tx: d.transaction_id, expires: d.expires_at });
    return {
      localId: id,
      transactionId: d.transaction_id,
      qrUrl: d.qr_url || (ORIGIN + '/auth/qr-login/transactions/' + encodeURIComponent(d.transaction_id) + '/scan'),
      status: d.status || 'pending',
      expiresAt: d.expires_at || null,
      pollAfterMs: Number(d.poll_after_ms) || 2000
    };
  }

  async function pollQr(localId) {
    const s = sessions.get(localId);
    if (!s || !s.tx) throw new Error('这个二维码会话已失效，请重新生成');
    const tid = s.tx.transaction_id;
    const r = await call(localId, ORIGIN + '/auth/qr-login/transactions/' + encodeURIComponent(tid) + '/poll', {});
    if (!r.ok) throw Object.assign(new Error('轮询失败 HTTP ' + r.status + ' ' + r.txt.slice(0, 160)), { status: r.status });
    const d = (r.json && r.json.data) || r.json || {};
    s.status = d.status || s.status;
    if (d.masked_phone) s.phone = d.masked_phone;
    const out = {
      status: d.status || 'pending',
      pollAfterMs: Number(d.poll_after_ms) || 2000,
      expiresAt: d.expires_at || null,
      redirectTo: d.redirect_to || null,
      maskedPhone: d.masked_phone || null,
      transactionId: tid
    };
    if (out.status === 'completed') {
      const saved = saveCookieAccount(localId, tid, d);
      out.account = saved;
    }
    if (out.status === 'denied' || out.status === 'failed') sessions.delete(localId);
    return out;
  }

  /* ---------------- 短信 ---------------- */

  async function sendSms(localId, phone, captchaToken) {
    let s = localId ? sessions.get(localId) : null;
    if (!s || !s.tx) {
      const q = await createQr();
      localId = q.localId;
      s = sessions.get(localId);
      log('weblogin sms: lazily created transaction', { tx: q.transactionId });
    }
    const tid = s.tx.transaction_id;
    const r = await call(localId, ORIGIN + '/user/phone/send-code', {
      transactionId: tid,
      phoneNumber: String(phone || '').trim(),
      captchaToken: captchaToken || '',
      nativeRiskParameters: ''
    });
    if (!r.ok) {
      throw Object.assign(new Error('发送验证码失败 HTTP ' + r.status + ' ' + (r.txt || '').slice(0, 240)), { status: r.status, raw: r.txt });
    }
    log('weblogin sms sent', { tx: tid, phone: String(phone).replace(/^(\d{3})\d+(\d{4})$/, '$1****$2') });
    return { localId, transactionId: tid, ok: true, expiresAt: s.tx.expires_at || null };
  }

  async function verifySms(localId, phone, code) {
    const s = sessions.get(localId);
    if (!s || !s.tx) throw new Error('这个登录会话已失效，请重新获取验证码');
    const tid = s.tx.transaction_id;
    const r = await call(localId, ORIGIN + '/auth/qr-login/transactions/' + encodeURIComponent(tid) + '/phone/complete', {
      country_code: '86',
      phone_number: String(phone || '').trim(),
      code: String(code || '').trim(),
      agreement_accepted: true
    });
    if (!r.ok) {
      throw Object.assign(new Error('验证码校验失败 HTTP ' + r.status + ' ' + (r.txt || '').slice(0, 240)), { status: r.status, raw: r.txt });
    }
    s.status = 'completed';
    const d = (r.json && r.json.data) || r.json || {};
    const saved = saveCookieAccount(localId, tid, d);
    return { ok: true, profileRequired: d.profile_required === true, account: saved };
  }

  /* ---------------- 落盘：cookie 账号 ---------------- */

  function saveCookieAccount(localId, tid, data) {
    const s = sessions.get(localId);
    const cookies = s ? [...s.cookies].map(([k, v]) => ({ name: k, value: v })) : [];
    const id = 'wlc_' + crypto.randomBytes(6).toString('hex');
    const file = path.join(jarDir, id + '.json');
    const payload = {
      kind: 'web-cookie',
      origin: ORIGIN,
      transactionId: tid,
      savedAt: new Date().toISOString(),
      cookies,
      raw: data || null
    };
    try { fs.writeFileSync(file, JSON.stringify(payload, null, 2), 'utf8'); } catch (e) { log('weblogin save failed', String(e.message || e)); }
    log('weblogin cookie saved', { file, cookieCount: cookies.length });
    return { id, file, cookieCount: cookies.length };
  }

  return {
    createQr, pollQr, sendSms, verifySms,
    /* 供别的模块探测：某个本地会话手上有哪些 cookie 名 */
    cookieNames(localId) { const s = sessions.get(localId); return s ? [...s.cookies.keys()] : []; }
  };
}
