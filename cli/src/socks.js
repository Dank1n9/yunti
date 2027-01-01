import net from 'node:net';
import dgram from 'node:dgram';
import { SocketReader, attachClientSocket } from './bridge.js';
import { PROTO } from './mux.js';
import { log, describeError, dbg } from './util.js';

const R = {
  OK: 0,
  GEN: 1,
  NOT_ALLOWED: 2,
  NET_UNREACH: 3,
  HOST_UNREACH: 4,
  REFUSED: 5,
  TTL: 6,
  CMD: 7,
  ATYP: 8,
};

function sendReply(socket, code) {
  try { socket.write(Buffer.from([5, code, 0, 1, 0, 0, 0, 0, 0, 0])); } catch {}
}

function ipv6ToBytes(addr) {
  const [left, right] = addr.split('::');
  const l = left ? left.split(':') : [];
  const r = right !== undefined ? (right ? right.split(':') : []) : null;
  const groups = r === null ? l : [...l, ...Array(Math.max(0, 8 - l.length - r.length)).fill('0'), ...r];
  const out = Buffer.alloc(16);
  for (let i = 0; i < 8; i++) out.writeUInt16BE(parseInt(groups[i] || '0', 16) || 0, i * 2);
  return out;
}

function ipv6FromBytes(b) {
  const groups = [];
  for (let i = 0; i < 16; i += 2) groups.push(b.readUInt16BE(i).toString(16));
  return groups.join(':');
}

function buildUdpHeader(host, port) {
  let atyp, ab;
  if (net.isIPv4(host)) {
    atyp = 1;
    ab = Buffer.from(host.split('.').map(Number));
  } else if (net.isIPv6(host)) {
    atyp = 4;
    ab = ipv6ToBytes(host);
  } else {
    atyp = 3;
    const b = Buffer.from(host, 'utf8');
    ab = Buffer.concat([Buffer.from([b.length]), b]);
  }
  const b = Buffer.allocUnsafe(4 + ab.length + 2);
  b[0] = 0;
  b[1] = 0;
  b[2] = 0;
  b[3] = atyp;
  ab.copy(b, 4);
  b.writeUInt16BE(port, 4 + ab.length);
  return b;
}

function writeUdpReply(socket, address, port) {
  const ipv4 = net.isIPv4(address);
  const ab = ipv4 ? Buffer.from(address.split('.').map(Number)) : ipv6ToBytes(address);
  const b = Buffer.allocUnsafe(4 + ab.length + 2);
  b[0] = 5;
  b[1] = 0;
  b[2] = 0;
  b[3] = ipv4 ? 1 : 4;
  ab.copy(b, 4);
  b.writeUInt16BE(port, 4 + ab.length);
  socket.write(b);
}

function mapErrCode(message = '') {
  if (/不允许|not allowed/i.test(message)) return R.NOT_ALLOWED;
  if (/ECONNREFUSED/i.test(message)) return R.REFUSED;
  if (/ENOTFOUND|EAI_AGAIN/i.test(message)) return R.HOST_UNREACH;
  if (/超时|ETIMEDOUT/i.test(message)) return R.TTL;
  if (/ENETUNREACH/i.test(message)) return R.NET_UNREACH;
  if (/EHOSTUNREACH/i.test(message)) return R.HOST_UNREACH;
  return R.GEN;
}

function isLoopback(addr) {
  return addr === '127.0.0.1' || addr === '::1' || addr === '::ffff:127.0.0.1' || /^127\./.test(addr);
}

export function startSocksServer(connector, { host = '127.0.0.1', port }) {
  const server = net.createServer({ allowHalfOpen: true }, (socket) => {
    socket.on('error', () => {});
    handleSocks(connector, socket).catch(() => {
      try { socket.destroy(); } catch {}
    });
  });
  server.on('error', (e) => {
    console.error(`SOCKS5 监听失败：${describeError(e)}`);
    process.exitCode = 1;
  });
  server.listen(port, host, () => log(`SOCKS5 代理已监听 ${host}:${port}`));
  return server;
}

async function handleSocks(connector, socket) {
  const reader = new SocketReader(socket);

  // 1. 握手：VER NMETHODS METHODS...
  const g = await reader.read(2);
  if (!g || g[0] !== 5) { socket.destroy(); return; }
  const methods = await reader.read(g[1]);
  if (!methods) { socket.destroy(); return; }
  socket.write(Buffer.from([5, 0])); // 无需认证

  // 2. 请求：VER CMD RSV ATYP DST.ADDR DST.PORT
  const h = await reader.read(4);
  if (!h) { socket.destroy(); return; }
  const [, cmd, , atyp] = h;
  if (h[0] !== 5) { socket.destroy(); return; }

  let host;
  if (atyp === 1) {
    const b = await reader.read(4);
    if (!b) return socket.destroy();
    host = [...b].join('.');
  } else if (atyp === 3) {
    const lb = await reader.read(1);
    if (!lb) return socket.destroy();
    const b = await reader.read(lb[0]);
    if (!b) return socket.destroy();
    host = b.toString('utf8');
  } else if (atyp === 4) {
    const b = await reader.read(16);
    if (!b) return socket.destroy();
    host = ipv6FromBytes(b);
  } else {
    sendReply(socket, R.ATYP);
    socket.end();
    return;
  }
  const pb = await reader.read(2);
  if (!pb) return socket.destroy();
  const port = pb.readUInt16BE(0);
  const target = net.isIPv6(host) ? `[${host}]:${port}` : `${host}:${port}`;

  if (cmd === 1) {
    // CONNECT
    let stream;
    try {
      stream = await connector.openStream({ proto: PROTO.TCP, target });
    } catch (e) {
      sendReply(socket, mapErrCode(describeError(e)));
      socket.end();
      return;
    }
    sendReply(socket, R.OK);
    log(`[socks] ${target}（${stream.link.kind}）`);
    await attachClientSocket(stream, socket, reader);
    return;
  }

  if (cmd === 3) {
    // UDP ASSOCIATE
    await handleUdpAssociate(connector, reader, socket, target);
    return;
  }

  sendReply(socket, R.CMD);
  socket.end();
}

async function handleUdpAssociate(connector, reader, socket, _reqTarget) {
  const local = socket.address();
  let bindHost = local.address;
  if (bindHost === '::') bindHost = '::1';
  const family = local.family === 'IPv6' || net.isIPv6(bindHost) ? 'udp6' : 'udp4';

  const udp = dgram.createSocket(family);
  try {
    await new Promise((resolve, reject) => {
      const onErr = (e) => reject(e);
      udp.once('error', onErr);
      udp.bind(0, bindHost, () => {
        udp.removeListener('error', onErr);
        resolve();
      });
    });
  } catch (e) {
    sendReply(socket, R.GEN);
    socket.end();
    return;
  }
  const uaddr = udp.address();
  // 先把握手阶段剩下的（理论上是空）丢掉；控制连接只用来判断什么时候关
  reader.detach();
  writeUdpReply(socket, uaddr.address, uaddr.port);
  log(`[socks] UDP ASSOCIATE，中继端口 ${net.isIPv6(uaddr.address) ? `[${uaddr.address}]` : uaddr.address}:${uaddr.port}`);

  const flows = new Map(); // target → flow
  let closed = false;

  const cleanup = () => {
    if (closed) return;
    closed = true;
    clearInterval(idle);
    try { udp.close(); } catch {}
    for (const f of flows.values()) {
      try { f.stream?.abort(); } catch {}
    }
    flows.clear();
  };

  const idle = setInterval(() => {
    const now = Date.now();
    for (const [k, f] of flows) {
      if (now - f.last > 60000) {
        try { f.stream?.abort(); } catch {}
        flows.delete(k);
      }
    }
  }, 10000);

  socket.once('close', cleanup);
  socket.once('end', cleanup);
  socket.on('error', cleanup);
  udp.on('error', cleanup);

  udp.on('message', (msg, rinfo) => {
    dbg('socks udp msg', msg.length, rinfo.address, rinfo.port);
    if (closed) return;
    if (!isLoopback(rinfo.address)) return;
    // RSV(2) FRAG(1) ATYP DST.ADDR DST.PORT DATA
    if (msg.length < 4 || msg[0] !== 0 || msg[1] !== 0) return;
    if (msg[2] !== 0) return; // 不支持分片
    const a = msg[3];
    let off = 4;
    let host;
    if (a === 1) {
      if (msg.length < off + 6) return;
      host = `${msg[off]}.${msg[off + 1]}.${msg[off + 2]}.${msg[off + 3]}`;
      off += 4;
    } else if (a === 3) {
      if (msg.length < off + 1) return;
      const l = msg[off++];
      if (msg.length < off + l + 2) return;
      host = msg.subarray(off, off + l).toString('utf8');
      off += l;
    } else if (a === 4) {
      if (msg.length < off + 18) return;
      host = ipv6FromBytes(msg.subarray(off, off + 16));
      off += 16;
    } else {
      return;
    }
    const port = msg.readUInt16BE(off);
    off += 2;
    const payload = msg.subarray(off);
    const target = net.isIPv6(host) ? `[${host}]:${port}` : `${host}:${port}`;

    let flow = flows.get(target);
    if (!flow) {
      flow = {
        target, host, port,
        stream: null,
        queue: [],
        last: Date.now(),
        clientAddr: rinfo,
      };
      flows.set(target, flow);
      connector.openStream({ proto: PROTO.UDP, target }).then((stream) => {
        dbg('socks udp flow opened', target, stream.link.kind);
        if (closed) {
          stream.abort();
          return;
        }
        flow.stream = stream;
        stream.on('data', (data) => {
          dbg('socks udp flow data', target, data.length);
          flow.last = Date.now();
          if (closed) return;
          const out = Buffer.concat([buildUdpHeader(flow.host, flow.port), data]);
          try { udp.send(out, flow.clientAddr.port, flow.clientAddr.address); } catch {}
        });
        const endFlow = () => {
          if (flows.get(target) === flow) flows.delete(target);
        };
        stream.on('close', endFlow);
        stream.on('end', endFlow);
        stream.on('abort', endFlow);
        for (const q of flow.queue.splice(0)) stream.sendData(q).catch(() => {});
      }).catch(() => {
        if (flows.get(target) === flow) flows.delete(target);
      });
    }
    flow.last = Date.now();
    flow.clientAddr = rinfo;
    if (flow.stream) {
      flow.stream.sendData(payload).catch((e) => dbg('socks udp send err', e.message));
    } else {
      flow.queue.push(payload);
      if (flow.queue.length > 64) flow.queue.shift();
    }
  });
}
