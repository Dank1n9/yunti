// 本机身份（设备指纹 + 密钥）与申请相关接口
// 身份文件：~/.yunti/identity.json（可用 YUNTI_HOME 覆盖目录）
import os from 'node:os';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { VERSION, normalizeServer } from './util.js';

const FP_RE = /^fp1_[0-9a-f]{32}$/;
const SECRET_RE = /^[0-9a-f]{64}$/;

export function yuntiHome() {
  return process.env.YUNTI_HOME ? path.resolve(process.env.YUNTI_HOME) : path.join(os.homedir(), '.yunti');
}

export function identityPath() {
  return path.join(yuntiHome(), 'identity.json');
}

export function loadIdentity() {
  try {
    const id = JSON.parse(fs.readFileSync(identityPath(), 'utf8'));
    if (id && FP_RE.test(id.fingerprint) && SECRET_RE.test(id.secret)) return id;
  } catch {}
  return null;
}

function macList() {
  const out = [];
  const ifs = os.networkInterfaces();
  for (const name of Object.keys(ifs)) {
    for (const x of ifs[name] || []) {
      if (!x.internal && x.mac && x.mac !== '00:00:00:00:00:00') out.push(String(x.mac).toLowerCase());
    }
  }
  return [...new Set(out)].sort().join(',');
}

export function deviceInfo() {
  const cpus = os.cpus();
  return {
    hostname: os.hostname(),
    platform: process.platform,
    release: os.release(),
    arch: process.arch,
    cpu: (cpus[0] && cpus[0].model ? cpus[0].model : '').trim().slice(0, 80),
    cli: VERSION,
  };
}

/**
 * 生成新的设备身份：
 *   fingerprint = fp1_ + sha256(随机 deviceId + 主机名 + 平台 + 网卡 MAC) 的前 32 位十六进制
 *   secret      = 64 位十六进制随机密钥（服务端只存它的 sha256）
 * 指纹和密钥都只保存在本机身份文件里；删掉文件等于换了一台“设备”。
 */
export function createIdentity() {
  const secret = crypto.randomBytes(32).toString('hex');
  const deviceId = crypto.randomBytes(16).toString('hex');
  const info = deviceInfo();
  const fingerprint =
    'fp1_' +
    crypto
      .createHash('sha256')
      .update(['yunti-device-v1', deviceId, info.hostname, info.platform, info.arch, macList()].join('|'))
      .digest('hex')
      .slice(0, 32);
  const identity = { fingerprint, secret, deviceId, createdAt: Date.now() };
  fs.mkdirSync(yuntiHome(), { recursive: true });
  const file = identityPath();
  fs.writeFileSync(file, JSON.stringify(identity, null, 2), { mode: 0o600 });
  try { fs.chmodSync(file, 0o600); } catch {}
  return identity;
}

export function ensureIdentity() {
  return loadIdentity() || createIdentity();
}

export function authOf(identity) {
  return { fingerprint: identity.fingerprint, secret: identity.secret };
}

/** 把 ws(s) 地址换算成 http(s) 根地址（/api/* 在这下面） */
export function httpBase(server) {
  const u = new URL(normalizeServer(server));
  return `${u.protocol === 'wss:' ? 'https:' : 'http:'}//${u.host}`;
}

async function postJson(server, apiPath, payload, timeoutMs = 10000) {
  const url = httpBase(server) + apiPath;
  let res = null;
  let lastErr = null;
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      res = await fetch(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(timeoutMs),
      });
      break;
    } catch (e) {
      lastErr = e;
      if (attempt < 3) await new Promise((r) => setTimeout(r, 600 * attempt));
    }
  }
  if (!res) {
    throw new Error(`连不上信令服务（${url}）：${lastErr && lastErr.message ? lastErr.message : lastErr}`);
  }
  let data = null;
  try { data = await res.json(); } catch {}
  if (!data) throw new Error(`服务返回异常（HTTP ${res.status}）`);
  return data;
}

export async function submitApplication(server, { room, note, label, contact }) {
  const id = ensureIdentity();
  return postJson(server, '/api/apply', {
    fingerprint: id.fingerprint,
    secret: id.secret,
    room,
    note,
    label,
    contact,
    device: deviceInfo(),
  });
}

/** 把上次填的联系方式记在本地身份文件里，下次 apply 不填时可以沿用 */
export function rememberContact(contact) {
  try {
    const file = identityPath();
    const id = JSON.parse(fs.readFileSync(file, 'utf8'));
    id.contact = String(contact).slice(0, 120);
    fs.writeFileSync(file, JSON.stringify(id, null, 2), { mode: 0o600 });
  } catch {}
}

export async function fetchApplicationStatus(server) {
  const id = loadIdentity();
  if (!id) {
    return { ok: false, code: 'no_identity', error: '这台设备还没生成身份，先运行 yunti apply --room <房间>' };
  }
  return postJson(server, '/api/status', { fingerprint: id.fingerprint, secret: id.secret });
}
