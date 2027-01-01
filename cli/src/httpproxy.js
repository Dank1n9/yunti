import net from 'node:net';
import { SocketReader, attachClientSocket } from './bridge.js';
import { PROTO } from './mux.js';
import { log, parseTarget, describeError } from './util.js';

/**
 * 极简 HTTP 代理：
 *  - CONNECT host:port  → 任意 TCP 隧道
 *  - GET http://...     → 普通 http 请求（Connection: close，一次一条）
 */
export function startHttpProxy(connector, { host = '127.0.0.1', port }) {
  const server = net.createServer({ allowHalfOpen: true }, (socket) => {
    socket.on('error', () => {});
    handle(connector, socket).catch(() => {
      try { socket.destroy(); } catch {}
    });
  });
  server.on('error', (e) => {
    console.error(`HTTP 代理监听失败：${describeError(e)}`);
    process.exitCode = 1;
  });
  server.listen(port, host, () => log(`HTTP 代理已监听 ${host}:${port}`));
  return server;
}

async function handle(connector, socket) {
  const reader = new SocketReader(socket);
  let head;
  try {
    head = await reader.readUntil(Buffer.from('\r\n\r\n'));
  } catch {
    try { socket.end('HTTP/1.1 431 Request Header Fields Too Large\r\nConnection: close\r\n\r\n'); } catch {}
    try { socket.destroy(); } catch {}
    return;
  }
  if (!head) return socket.destroy();

  const lines = head.toString('latin1').split('\r\n');
  const first = lines.shift() || '';
  const m = first.match(/^(\S+)\s+(\S+)\s+HTTP\/1\.[01]$/i);
  if (!m) {
    socket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n');
    return;
  }
  const method = m[1].toUpperCase();
  const reqTarget = m[2];
  const headers = lines.filter(Boolean);

  if (method === 'CONNECT') {
    let host, port;
    try {
      ({ host, port } = parseTarget(reqTarget));
    } catch {
      socket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n');
      return;
    }
    const target = net.isIPv6(host) ? `[${host}]:${port}` : `${host}:${port}`;
    let stream;
    try {
      stream = await connector.openStream({ proto: PROTO.TCP, target });
    } catch (e) {
      socket.end('HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\n\r\n');
      return;
    }
    socket.write('HTTP/1.1 200 Connection Established\r\nProxy-Agent: yunti\r\n\r\n');
    log(`[http] CONNECT ${target}（${stream.link.kind}）`);
    await attachClientSocket(stream, socket, reader);
    return;
  }

  let u;
  try {
    u = new URL(reqTarget);
  } catch {
    socket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n');
    return;
  }
  if (u.protocol !== 'http:') {
    socket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n');
    return;
  }

  const host = u.hostname.replace(/^\[|\]$/g, '');
  const port = Number(u.port || 80);
  const target = net.isIPv6(host) ? `[${host}]:${port}` : `${host}:${port}`;
  const originPath = (u.pathname || '/') + (u.search || '');
  const keep = headers.filter((h) => {
    const i = h.indexOf(':');
    const name = (i > 0 ? h.slice(0, i) : h).toLowerCase();
    return name !== 'proxy-connection' && name !== 'connection' && name !== 'keep-alive';
  });
  const outHead = `${method} ${originPath} HTTP/1.1\r\n${keep.join('\r\n')}\r\nConnection: close\r\n\r\n`;

  let stream;
  try {
    stream = await connector.openStream({ proto: PROTO.TCP, target });
  } catch (e) {
    socket.end('HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\n\r\n');
    return;
  }
  log(`[http] ${method} ${target}（${stream.link.kind}）`);
  try { await stream.sendData(Buffer.from(outHead, 'latin1')); } catch {}
  await attachClientSocket(stream, socket, reader);
}
