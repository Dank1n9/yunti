import dns from 'node:dns';
import { normalizeHost, classifyIp, fmtTarget } from './util.js';

function parsePattern(p) {
  const s = String(p).trim();
  let host, portStr;
  if (s.startsWith('[')) {
    const i = s.indexOf(']');
    if (i < 0 || s[i + 1] !== ':') throw new Error(`--allow 格式应为 host:port 或 host:*：${p}`);
    host = s.slice(1, i);
    portStr = s.slice(i + 2);
  } else {
    const i = s.lastIndexOf(':');
    if (i <= 0) throw new Error(`--allow 格式应为 host:port 或 host:*：${p}`);
    host = s.slice(0, i);
    portStr = s.slice(i + 1);
  }
  const h = normalizeHost(host);
  const port = portStr === '*' ? '*' : Number(portStr);
  if (port !== '*' && (!Number.isInteger(port) || port < 1 || port > 65535)) {
    throw new Error(`--allow 端口无效：${p}`);
  }
  if (!h) throw new Error(`--allow 主机为空：${p}`);
  return { host: h, port };
}

function matchHost(patternHost, host) {
  if (patternHost === '*') return true;
  if (patternHost.startsWith('*.')) return host.endsWith(patternHost.slice(1));
  return patternHost === host;
}

/**
 * agent 侧的目标访问策略。
 * 默认只放行本机（localhost / 127.0.0.0/8 / ::1）；
 * allowLan 额外放行私网地址（以及解析后全部是私网的域名）；
 * allowAny 全放行；allow 列表是 host:port / host:* / *.domain:port 的额外放行。
 */
export function createPolicy({ allowLan = false, allowAny = false, allow = [] } = {}) {
  const extra = allow.map(parsePattern);
  return {
    describe() {
      if (allowAny) return '任意目标（--allow-any）';
      const parts = ['仅本机'];
      if (allowLan) parts.push('局域网');
      if (extra.length) parts.push('自定义 ' + extra.map((e) => `${e.host}:${e.port}`).join(' '));
      return parts.join(' + ');
    },
    async check(host, port) {
      const h = normalizeHost(host);
      if (!Number.isInteger(port) || port < 1 || port > 65535) {
        return { ok: false, reason: '端口无效' };
      }
      for (const e of extra) {
        if (matchHost(e.host, h) && (e.port === '*' || e.port === port)) return { ok: true };
      }
      if (allowAny) return { ok: true };

      const cls = classifyIp(h);
      if (h === 'localhost' || cls === 'loopback') return { ok: true };

      if (allowLan) {
        if (cls === 'private') return { ok: true };
        if (cls === 'name') {
          try {
            const res = await dns.promises.lookup(h, { all: true, verbatim: true });
            if (
              res.length &&
              res.every((r) => {
                const c = classifyIp(r.address);
                return c === 'loopback' || c === 'private';
              })
            ) {
              return { ok: true };
            }
          } catch {}
        }
      }

      return {
        ok: false,
        reason: `不允许访问 ${fmtTarget(h, port)}（默认仅本机；可用 --allow-lan / --allow-any / --allow host:port 放行）`,
      };
    },
  };
}
