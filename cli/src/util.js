import net from 'node:net';

export const VERSION = '0.3.0';
export const DEFAULT_SERVER = 'wss://yunti.shiorko.dpdns.org/ws';
export const DEFAULT_STUN = ['stun:stun.cloudflare.com:3478'];

const pad = (n) => String(n).padStart(2, '0');

export function clock() {
  const d = new Date();
  return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

export function log(...args) {
  console.log(`[${clock()}]`, ...args);
}

export function warn(...args) {
  console.warn(`[${clock()}] !`, ...args);
}

export function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

export function dbg(...args) {
  if (process.env.YUNTI_DEBUG) console.error('[dbg]', ...args);
}

export function normalizeServer(input) {
  let s = String(input || DEFAULT_SERVER).trim();
  if (s.startsWith('http://')) s = 'ws://' + s.slice(7);
  if (s.startsWith('https://')) s = 'wss://' + s.slice(8);
  if (!/^wss?:\/\//.test(s)) throw new Error('--server 需要是 ws:// 或 wss:// 地址');
  const u = new URL(s);
  if (u.pathname === '/' || u.pathname === '') u.pathname = '/ws';
  return u.toString();
}

export function normalizeHost(h) {
  return String(h).trim().replace(/^\[/, '').replace(/\]$/, '').replace(/\.$/, '').toLowerCase();
}

export function fmtTarget(host, port) {
  return net.isIPv6(host) ? `[${host}]:${port}` : `${host}:${port}`;
}

/** 解析 host:port 或 [v6]:port */
export function parseTarget(s) {
  if (typeof s !== 'string') throw new Error('目标地址应为 host:port');
  const t = s.trim();
  let host, portStr;
  if (t.startsWith('[')) {
    const i = t.indexOf(']');
    if (i < 0 || t[i + 1] !== ':') throw new Error(`目标地址无效：${s}`);
    host = t.slice(1, i);
    portStr = t.slice(i + 2);
  } else {
    const i = t.lastIndexOf(':');
    if (i <= 0) throw new Error(`目标地址无效：${s}（格式 host:port）`);
    host = t.slice(0, i);
    portStr = t.slice(i + 1);
  }
  const port = Number(portStr);
  if (!/^\d+$/.test(portStr) || !Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`端口无效：${s}`);
  }
  if (!host) throw new Error(`主机为空：${s}`);
  return { host: normalizeHost(host), port };
}

/** 'loopback' | 'private' | 'public' | 'name' */
export function classifyIp(addr) {
  const a = normalizeHost(addr);
  if (!net.isIP(a)) return 'name';
  if (net.isIPv4(a)) {
    const p = a.split('.').map(Number);
    if (p[0] === 127) return 'loopback';
    if (p[0] === 10) return 'private';
    if (p[0] === 172 && p[1] >= 16 && p[1] <= 31) return 'private';
    if (p[0] === 192 && p[1] === 168) return 'private';
    if (p[0] === 169 && p[1] === 254) return 'private';
    if (p[0] === 100 && p[1] >= 64 && p[1] <= 127) return 'private'; // CGNAT
    return 'public';
  }
  if (a === '::1' || a === '0:0:0:0:0:0:0:1') return 'loopback';
  const mapped = a.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/i);
  if (mapped) return classifyIp(mapped[1]);
  const first = parseInt(a.split(':')[0] || '0', 16);
  if ((first & 0xfe00) === 0xfc00) return 'private'; // fc00::/7
  if ((first & 0xffc0) === 0xfe80) return 'private'; // fe80::/10
  return 'public';
}

export function sToMs(v) {
  return v ? `${Math.round(v)}ms` : '';
}

export function describeError(e) {
  if (!e) return '未知错误';
  if (typeof e === 'string') return e;
  return e.message || e.code || String(e);
}
