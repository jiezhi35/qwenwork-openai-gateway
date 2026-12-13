import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';

/* masterkey：优先读文件，Windows 上回落到 DPAPI 解 Electron safeStorage */

export function makeCrypt({ appDir, mkPath }) {
  let mkCache = null;

  function getMasterKey() {
    if (mkCache) return mkCache;
    if (fs.existsSync(mkPath)) {
      const hex = fs.readFileSync(mkPath, 'utf8').trim();
      if (/^[0-9a-f]{64}$/i.test(hex)) { mkCache = Buffer.from(hex, 'hex'); return mkCache; }
    }
    if (process.platform !== 'win32') {
      throw new Error('non-Windows host: write masterkey.hex (64 hex chars) next to the config');
    }
    const lsPath = path.join(appDir, 'Local State');
    const ps = [
      'Add-Type -AssemblyName System.Security',
      "$ls = Get-Content -LiteralPath '" + lsPath + "' -Raw | ConvertFrom-Json",
      '$raw = [Convert]::FromBase64String($ls.os_crypt.encrypted_key)',
      '$blob = New-Object byte[] ($raw.Length-5)',
      '[Array]::Copy($raw,5,$blob,0,$blob.Length)',
      "$mk = [System.Security.Cryptography.ProtectedData]::Unprotect($blob,$null,'CurrentUser')",
      "([BitConverter]::ToString($mk) -replace '-','').ToLower()"
    ].join('; ');
    const out = execFileSync('powershell', ['-NoProfile', '-Command', ps], { encoding: 'utf8', windowsHide: true }).trim();
    if (!/^[0-9a-f]{64}$/i.test(out)) throw new Error('master key extract failed');
    fs.writeFileSync(mkPath, out, 'utf8');
    mkCache = Buffer.from(out, 'hex');
    return mkCache;
  }

  /* v10 容器：3 字节魔数 "v10" | 12 字节 nonce | 密文 | 16 字节 GCM tag */
  function decryptAuth(buf) {
    if (buf.length < 3 + 12 + 16) throw new Error('auth file is too short');
    const d = crypto.createDecipheriv('aes-256-gcm', getMasterKey(), buf.subarray(3, 15));
    d.setAuthTag(buf.subarray(buf.length - 16));
    const txt = Buffer.concat([d.update(buf.subarray(15, buf.length - 16)), d.final()]).toString('utf8');
    return JSON.parse(txt);
  }

  function encryptAuth(obj) {
    const nonce = crypto.randomBytes(12);
    const c = crypto.createCipheriv('aes-256-gcm', getMasterKey(), nonce);
    const body = Buffer.concat([c.update(Buffer.from(JSON.stringify(obj), 'utf8')), c.final()]);
    return Buffer.concat([Buffer.from('v10', 'ascii'), nonce, body, c.getAuthTag()]);
  }

  function readAuthFile(p) {
    return decryptAuth(fs.readFileSync(p));
  }

  function writeAuthFile(p, obj) {
    const tmp = p + '.tmp-' + process.pid + '-' + crypto.randomBytes(3).toString('hex');
    fs.writeFileSync(tmp, encryptAuth(obj));
    fs.renameSync(tmp, p);
  }

  return { getMasterKey, decryptAuth, encryptAuth, readAuthFile, writeAuthFile };
}

/* 从 JWT 里抠 exp / aud，不需要验签 */
export function jwtPeek(token) {
  try {
    const pl = JSON.parse(Buffer.from(String(token).split('.')[1], 'base64url').toString('utf8'));
    return { exp: pl.exp ? pl.exp * 1000 : 0, aud: pl.aud, sub: pl.sub, email: pl.email || pl.preferred_username };
  } catch { return { exp: 0, aud: null, sub: null, email: null }; }
}
