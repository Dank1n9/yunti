// 端到端冒烟测试：需要先在本机跑起 wrangler dev（默认 ws://127.0.0.1:8787/ws）
//   node test/smoke.mjs
import net from 'node:net';
import dgram from 'node:dgram';
import http from 'node:http';
import crypto from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { sealBroadcast, openBroadcast } from '../cli/src/broadcast.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const cliDir = path.join(root, 'cli');
const SERVER = process.env.YUNTI_TEST_SERVER || 'ws://127.0.0.1:8787/ws';
const ROOM = 'smoke-' + Math.random().toString(36).slice(2, 8);
const TARGET_TCP = 19099;
const TARGET_RAW = 19097;
const TARGET_UDP = 19098;
const BIG_SIZE = 1.5 * 1024 * 1024;
const HTTP_BASE = SERVER.replace(/^ws/, 'http').replace(/\/ws$/, '');
const TEST_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'yunti-smoke-'));

let ADMIN_KEY = process.env.YUNTI_ADMIN_KEY || '';
if (!ADMIN_KEY) {
  try {
    const m = fs.readFileSync(path.join(root, 'worker/.dev.vars'), 'utf8').match(/^ADMIN_KEY=(.*)$/m);
    if (m) ADMIN_KEY = m[1].trim();
  } catch {}
}
if (!ADMIN_KEY) { console.error('找不到 ADMIN_KEY（环境变量 YUNTI_ADMIN_KEY 或 worker/.dev.vars）'); process.exit(1); }

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let failures = 0;

function check(cond, msg) {
  if (!cond) throw new Error(msg);
}

// ───────────── 本机目标服务 ─────────────

const bigBuf = crypto.randomBytes(BIG_SIZE);
const bigHash = crypto.createHash('sha256').update(bigBuf).digest('hex');

const httpServer = http.createServer((req, res) => {
  if (req.url === '/big') {
    res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-length': bigBuf.length });
    res.end(bigBuf);
  } else {
    const body = JSON.stringify({ ok: true, url: req.url, host: req.headers.host, ua: req.headers['user-agent'] || '' });
    res.writeHead(200, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) });
    res.end(body);
  }
});
await new Promise((r) => httpServer.listen(TARGET_TCP, '127.0.0.1', r));

// 读到 EOF 才回话的原始 TCP 服务，用来验证 TCP 半关闭
const rawServer = net.createServer({ allowHalfOpen: true }, (socket) => {
  let total = 0;
  socket.on('data', (c) => { total += c.length; });
  socket.on('end', () => socket.end('EOF-OK:' + total));
  socket.on('error', () => {});
});
await new Promise((r) => rawServer.listen(TARGET_RAW, '127.0.0.1', r));

const udpEcho = dgram.createSocket('udp4');
udpEcho.on('message', (msg, rinfo) => udpEcho.send(msg, rinfo.port, rinfo.address));
await new Promise((r) => udpEcho.bind(TARGET_UDP, '127.0.0.1', r));

// ───────────── 子进程管理 ─────────────

const procs = new Set();
function startProc(name, args, extraEnv = {}) {
  const child = spawn(process.execPath, ['bin/yunti.js', ...args], {
    cwd: cliDir,
    env: { ...process.env, NO_COLOR: '1', YUNTI_HOME: TEST_HOME, ...extraEnv },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.name = name;
  child.buf = '';
  const onData = (d) => {
    const s = d.toString();
    child.buf += s;
    for (const line of s.split(/\r?\n/)) if (line.trim()) console.log(`    │ ${name}: ${line}`);
  };
  child.stdout.on('data', onData);
  child.stderr.on('data', (d) => {
    const s = d.toString();
    if (/NODE_TLS_REJECT_UNAUTHORIZED|trace-warnings/.test(s)) return;
    onData(d);
  });
  procs.add(child);
  return child;
}
function stopProc(child) {
  procs.delete(child);
  try { child.kill(); } catch {}
}
async function waitLog(child, re, timeout = 12000) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeout) {
    if (re.test(child.buf)) return;
    if (child.exitCode !== null) throw new Error(`${child.name} 提前退出（code ${child.exitCode}）`);
    await sleep(40);
  }
  throw new Error(`${child.name} 等日志超时：${re}`);
}
process.on('exit', () => { for (const p of procs) try { p.kill(); } catch {} });

// 同步跑一条 CLI 命令（用于预期很快失败的场景：未授权、被拒绝等）
function runCli(args, extraEnv = {}) {
  const r = spawnSync(process.execPath, ['bin/yunti.js', ...args], {
    cwd: cliDir,
    env: { ...process.env, NO_COLOR: '1', YUNTI_HOME: TEST_HOME, ...extraEnv },
    encoding: 'utf8',
    timeout: 20000,
  });
  return { code: r.status, out: (r.stdout || '') + (r.stderr || '') };
}

async function adminCall(method, apiPath, body, key = ADMIN_KEY) {
  const res = await fetch(HTTP_BASE + apiPath, {
    method,
    headers: { 'content-type': 'application/json', 'x-admin-key': key },
    body: body ? JSON.stringify(body) : undefined,
  });
  let data = null;
  try { data = await res.json(); } catch {}
  return { status: res.status, data };
}

// ───────────── 小工具 ─────────────

class Conn {
  constructor(socket, initial = Buffer.alloc(0)) {
    this.socket = socket;
    this.buf = initial;
    this.ended = false;
    this.waiters = [];
    socket.on('data', (d) => { this.buf = Buffer.concat([this.buf, d]); this._wake(); });
    socket.on('end', () => { this.ended = true; this._wake(); });
    socket.on('close', () => { this.ended = true; this._wake(); });
    socket.on('error', () => { this.ended = true; this._wake(); });
  }
  _wake() { for (const w of this.waiters.splice(0)) w(); }
  async read(n) {
    while (this.buf.length < n) {
      if (this.ended) return null;
      await new Promise((r) => this.waiters.push(r));
    }
    const out = this.buf.subarray(0, n);
    this.buf = this.buf.subarray(n);
    return out;
  }
  async readAll() {
    while (!this.ended) await new Promise((r) => this.waiters.push(r));
    const out = this.buf;
    this.buf = Buffer.alloc(0);
    return out;
  }
  write(b) { this.socket.write(b); }
  close() { try { this.socket.destroy(); } catch {} }
}

async function socksHandshake(port, host, targetPort) {
  const socket = net.connect(port, '127.0.0.1');
  await once(socket, 'connect');
  const c = new Conn(socket);
  c.write(Buffer.from([5, 1, 0]));
  const g = await c.read(2);
  check(g && g[0] === 5 && g[1] === 0, 'SOCKS 握手失败');
  let addr;
  if (net.isIPv4(host)) addr = Buffer.from([1, ...host.split('.').map(Number)]);
  else { const hb = Buffer.from(host); addr = Buffer.concat([Buffer.from([3, hb.length]), hb]); }
  const p = Buffer.alloc(2);
  p.writeUInt16BE(targetPort);
  c.write(Buffer.concat([Buffer.from([5, 1, 0]), addr, p]));
  const rep = await c.read(10);
  check(rep, 'SOCKS 没有回复');
  return { conn: c, reply: rep };
}

async function socksConnect(port, host, targetPort) {
  const { conn, reply } = await socksHandshake(port, host, targetPort);
  if (reply[1] !== 0) {
    conn.close();
    const e = new Error(`SOCKS 拒绝：code ${reply[1]}`);
    e.replyCode = reply[1];
    throw e;
  }
  return conn;
}

async function tcpGet(port, reqText) {
  const socket = net.connect(port, '127.0.0.1');
  await once(socket, 'connect');
  const c = new Conn(socket);
  c.write(Buffer.from(reqText));
  const data = await c.readAll();
  c.close();
  return data.toString('utf8');
}

function parseHttp(body) {
  const i = body.indexOf('\r\n\r\n');
  return { head: body.slice(0, i), body: body.slice(i + 4) };
}

async function httpViaSocks(socksPort, pathName = '/') {
  const c = await socksConnect(socksPort, '127.0.0.1', TARGET_TCP);
  c.write(Buffer.from(`GET ${pathName} HTTP/1.1\r\nHost: 127.0.0.1:${TARGET_TCP}\r\nConnection: close\r\n\r\n`));
  const all = await c.readAll();
  c.close();
  return parseHttp(all.toString('utf8'));
}

async function httpViaProxy(proxyPort, url) {
  const socket = net.connect(proxyPort, '127.0.0.1');
  await once(socket, 'connect');
  const c = new Conn(socket);
  c.write(Buffer.from(`GET ${url} HTTP/1.1\r\nHost: 127.0.0.1:${TARGET_TCP}\r\nProxy-Connection: close\r\n\r\n`));
  const all = await c.readAll();
  c.close();
  return parseHttp(all.toString('utf8'));
}

function socksUdpHeader(host, port) {
  let ab;
  if (net.isIPv4(host)) ab = Buffer.concat([Buffer.from([1]), Buffer.from(host.split('.').map(Number))]);
  else { const hb = Buffer.from(host); ab = Buffer.concat([Buffer.from([3, hb.length]), hb]); }
  const b = Buffer.alloc(3 + ab.length + 2);
  b[0] = 0; b[1] = 0; b[2] = 0;
  ab.copy(b, 3);
  b.writeUInt16BE(port, 3 + ab.length);
  return b;
}

function parseUdpReply(msg) {
  check(msg.length >= 10 && msg[0] === 0 && msg[1] === 0, 'SOCKS UDP 回包头不对');
  const atyp = msg[3];
  let off = 4;
  let host;
  if (atyp === 1) { host = [...msg.subarray(4, 8)].join('.'); off = 8; }
  else if (atyp === 3) { const l = msg[4]; host = msg.subarray(5, 5 + l).toString(); off = 5 + l; }
  else throw new Error('不支持的 UDP 回包 ATYP');
  const port = msg.readUInt16BE(off);
  off += 2;
  return { host, port, data: msg.subarray(off).toString() };
}

async function udpViaSocks(socksPort, payload, host = '127.0.0.1', targetPort = TARGET_UDP) {
  const socket = net.connect(socksPort, '127.0.0.1');
  await once(socket, 'connect');
  const c = new Conn(socket);
  c.write(Buffer.from([5, 1, 0]));
  await c.read(2);
  c.write(Buffer.from([5, 3, 0, 1, 0, 0, 0, 0, 0, 0])); // UDP ASSOCIATE
  const rep = await c.read(10);
  check(rep && rep[1] === 0, 'UDP ASSOCIATE 被拒绝');
  check(rep[3] === 1, 'UDP ASSOCIATE 返回的不是 IPv4');
  const relayHost = `${rep[4]}.${rep[5]}.${rep[6]}.${rep[7]}`;
  const relayPort = rep.readUInt16BE(8);

  const u = dgram.createSocket('udp4');
  await new Promise((r) => u.bind(0, '127.0.0.1', r));
  const got = new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error('SOCKS UDP 等回包超时')), 8000);
    u.once('message', (msg) => { clearTimeout(t); resolve(msg); });
  });
  const pkt = Buffer.concat([socksUdpHeader(host, targetPort), Buffer.from(payload)]);
  await new Promise((resolve, reject) => u.send(pkt, relayPort, relayHost, (e) => (e ? reject(e) : resolve())));
  const msg = await got;
  const parsed = parseUdpReply(msg);
  u.close();
  c.close();
  return parsed.data;
}

// ───────────── 测试 ─────────────

const agentLogs = {
  allowAny: null,
  defaultPol: null,
};

try {
  // 0) 申请 / 授权流程（设备指纹绑定）
  {
    const noId = runCli(['status', '--server', SERVER]);
    check(noId.code !== 0 && /还没申请过/.test(noId.out), `未申请时 status 输出不对：${noId.out}`);
    console.log('  ✔ 授权 · 未申请时 yunti status 给出提示');

    const noContact = runCli(['apply', '--room', ROOM, '--label', 'smoke-agent', '--server', SERVER]);
    check(noContact.code !== 0 && /联系方式/.test(noContact.out), `不填联系方式应该失败：${noContact.out}`);
    console.log('  ✔ 授权 · yunti apply 不填联系方式会失败并提示 --contact');

    const apply = runCli(['apply', '--room', ROOM, '--label', 'smoke-agent', '--contact', 'smoke@example.com', '--note', '冒烟测试用', '--server', SERVER]);
    check(apply.code === 0 && /待审核/.test(apply.out) && /申请编号/.test(apply.out) && /smoke@example\.com/.test(apply.out), `apply 输出不对：${apply.out}`);
    console.log('  ✔ 授权 · yunti apply（带 --contact）提交申请 → 待审核');

    const st1 = runCli(['status', '--server', SERVER]);
    check(st1.code === 0 && /待审核/.test(st1.out), `status 待审核输出不对：${st1.out}`);

    const early = runCli(['agent', '--room', ROOM, '--name', 'nas', '--server', SERVER, '--allow-any']);
    check(early.code !== 0 && /等管理员通过/.test(early.out), `待审核时 agent 应该被拦下：code=${early.code} ${early.out}`);
    console.log('  ✔ 授权 · 待审核时 /ws 被拒（403），CLI 给出人话提示');

    const apiNoContact = await fetch(HTTP_BASE + '/api/apply', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ fingerprint: 'fp1_' + 'b'.repeat(32), secret: 'c'.repeat(64), room: ROOM, label: 'x', note: '', device: {} }),
    }).then((r) => r.json());
    check(apiNoContact.ok === false && /联系方式/.test(apiNoContact.error || ''), '服务端没有拦住缺联系方式的申请');
    console.log('  ✔ 授权 · /api/apply 服务端强制要求联系方式');

    const wrong = await adminCall('GET', '/api/admin/list', null, 'wrong-key');
    check(wrong.status === 401, `管理员口令错误应返回 401，实际 ${wrong.status}`);
    const identity = JSON.parse(fs.readFileSync(path.join(TEST_HOME, 'identity.json'), 'utf8'));
    const list = await adminCall('GET', '/api/admin/list');
    check(list.status === 200 && list.data.ok, '管理面板列表不对');
    check(list.data.encrypted === true, 'Registry 存储应该是加密的（encrypted: true）');
    const app0 = list.data.apps.find((a) => a.fingerprint === identity.fingerprint);
    check(!!app0, '管理列表里找不到刚提交的申请');
    check(/^fp1_[0-9a-f]{32}$/.test(app0.fingerprint), '设备指纹格式不对');
    check(app0.status === 'pending' && app0.requestedRoom === ROOM && app0.label === 'smoke-agent', '申请字段不对');
    check(app0.contact === 'smoke@example.com', '申请记录里没有联系方式');
    check((list.data.stats.pending || 0) >= 1, '统计不对');
    console.log('  ✔ 管理接口 · 无口令 401；有口令能列申请，带指纹/留言/设备信息');

    const dec = await adminCall('POST', '/api/admin/decision', { id: app0.id, status: 'approved' });
    check(dec.status === 200 && dec.data.ok && dec.data.application.status === 'approved', '通过失败');
    check(dec.data.application.rooms.length === 1 && dec.data.application.rooms[0] === ROOM, '通过后默认授权房间应为申请房间');
    globalThis.smokeApp = { id: app0.id, fingerprint: app0.fingerprint };

    const st2 = runCli(['status', '--server', SERVER]);
    check(st2.code === 0 && /已通过/.test(st2.out), `status 已通过输出不对：${st2.out}`);
    console.log('  ✔ 授权 · 管理员通过后 yunti status 显示已通过，默认授权申请时的房间');

    // 后面的冒烟用例会用到好几个房间，先用管理接口把授权改成 *（顺便验证改房间）
    const upAll = await adminCall('POST', '/api/admin/update', { id: app0.id, patch: { rooms: ['*'] } });
    check(upAll.data.ok && upAll.data.application.rooms.includes('*'), '把授权房间改成 * 失败');
    console.log('  ✔ 授权修改 · 面板把授权房间改成 *（全部房间）');
  }

  // 1) 启动 allow-any 的 agent
  const agent = startProc('agent', [
    'agent', '--room', ROOM, '--name', 'nas', '--server', SERVER, '--allow-any',
  ]);
  agentLogs.allowAny = agent;
  await waitLog(agent, /云梯 agent 已上线/);

  const SOCKS = 11080;
  const HTTPP = 11081;
  const FWD_TCP = 11082;
  const FWD_HALF = 11083;
  const FWD_UDP = 11084;

  // 2) 纯中继模式：SOCKS + HTTP
  const relay = startProc('relay-conn', [
    'connect', '--room', ROOM, '--to', 'nas', '--server', SERVER,
    '--socks', `127.0.0.1:${SOCKS}`, '--http', `127.0.0.1:${HTTPP}`, '--p2p', 'off',
  ]);
  await waitLog(relay, /SOCKS5 代理已监听/);
  await waitLog(relay, /HTTP 代理已监听/);

  await (async () => {
    const r = await httpViaSocks(SOCKS);
    check(r.head.includes('200'), 'SOCKS 响应不是 200');
    check(JSON.parse(r.body).ok === true, 'SOCKS 响应内容不对');
    console.log(`  ✔ 中继 · SOCKS5 CONNECT 正常`);
  })();

  await (async () => {
    const r = await httpViaProxy(HTTPP, `http://127.0.0.1:${TARGET_TCP}/hello`);
    check(r.head.includes('200'), 'HTTP 代理响应不是 200');
    check(JSON.parse(r.body).url === '/hello', 'HTTP 代理改写请求路径不对');
    console.log(`  ✔ 中继 · HTTP 普通请求代理正常`);
  })();

  await (async () => {
    // HTTP CONNECT 隧道
    const socket = net.connect(HTTPP, '127.0.0.1');
    await once(socket, 'connect');
    const c = new Conn(socket);
    c.write(Buffer.from(`CONNECT 127.0.0.1:${TARGET_TCP} HTTP/1.1\r\nHost: 127.0.0.1:${TARGET_TCP}\r\n\r\n`));
    // 读掉 200 响应头
    while (!c.buf.includes('\r\n\r\n')) { await new Promise((r) => c.waiters.push(r)); if (c.ended) break; }
    const idx = c.buf.indexOf('\r\n\r\n');
    check(idx >= 0 && c.buf.subarray(0, idx).toString().includes('200'), 'HTTP CONNECT 没有返回 200');
    c.buf = c.buf.subarray(idx + 4);
    c.write(Buffer.from(`GET /via-connect HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n`));
    const all = await c.readAll();
    check(JSON.parse(parseHttp(all.toString()).body).url === '/via-connect', 'HTTP CONNECT 隧道数据不对');
    c.close();
    console.log(`  ✔ 中继 · HTTP CONNECT 隧道正常`);
  })();

  // 大文件（二进制安全）：直接用 socket 读字节
  await (async () => {
    const c = await socksConnect(SOCKS, '127.0.0.1', TARGET_TCP);
    c.write(Buffer.from(`GET /big HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n`));
    const all = await c.readAll();
    c.close();
    const idx = all.indexOf(Buffer.from('\r\n\r\n'));
    const payload = all.subarray(idx + 4);
    check(payload.length === BIG_SIZE, `大文件长度不对：${payload.length} ≠ ${BIG_SIZE}`);
    check(crypto.createHash('sha256').update(payload).digest('hex') === bigHash, '大文件内容校验不过');
    console.log(`  ✔ 中继 · ${(BIG_SIZE / 1024 / 1024).toFixed(1)}MB 二进制传输校验通过`);
  })();

  // 3) UDP ASSOCIATE（中继）
  await (async () => {
    const echo = await udpViaSocks(SOCKS, 'udp-ping-1');
    check(echo === 'udp-ping-1', `SOCKS UDP 回包不对：${echo}`);
    console.log(`  ✔ 中继 · SOCKS5 UDP ASSOCIATE 正常`);
  })();

  // 4) forward TCP + 半关闭
  const fwd = startProc('fwd', [
    'forward', '--room', ROOM, '--to', 'nas', '--server', SERVER,
    '--listen', `127.0.0.1:${FWD_TCP}`, '--target', `127.0.0.1:${TARGET_TCP}`, '--p2p', 'off',
  ]);
  await waitLog(fwd, /端口转发（TCP）已监听/);
  await (async () => {
    const body = await tcpGet(FWD_TCP, `GET /fwd HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n`);
    check(JSON.parse(parseHttp(body).body).url === '/fwd', 'forward 响应不对');
    console.log(`  ✔ 中继 · TCP 端口转发正常`);
  })();

  const fwdHalf = startProc('fwd-half', [
    'forward', '--room', ROOM, '--to', 'nas', '--server', SERVER,
    '--listen', `127.0.0.1:${FWD_HALF}`, '--target', `127.0.0.1:${TARGET_RAW}`, '--p2p', 'off',
  ]);
  await waitLog(fwdHalf, /端口转发（TCP）已监听/);
  await (async () => {
    const socket = net.connect(FWD_HALF, '127.0.0.1');
    await once(socket, 'connect');
    const c = new Conn(socket);
    c.write(Buffer.from('hello half close'));
    socket.end(); // 半关闭：只关发送方向，还要能读回包
    const all = await c.readAll();
    check(all.toString() === 'EOF-OK:16', `半关闭回包不对：${all.toString()}`);
    console.log(`  ✔ 中继 · TCP 半关闭（先 FIN 后收数据）正常`);
  })();

  // 5) forward UDP
  const fwdUdp = startProc('fwd-udp', [
    'forward', '--room', ROOM, '--to', 'nas', '--server', SERVER,
    '--listen', `127.0.0.1:${FWD_UDP}`, '--target', `127.0.0.1:${TARGET_UDP}`, '--proto', 'udp', '--p2p', 'off',
  ]);
  await waitLog(fwdUdp, /端口转发（UDP）已监听/);
  await (async () => {
    const u = dgram.createSocket('udp4');
    u.bind(0, '127.0.0.1');
    const got = new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new Error('UDP 转发回包超时')), 8000);
      u.once('message', (m) => { clearTimeout(t); resolve(m.toString()); });
    });
    u.send('udp-fwd-1', FWD_UDP, '127.0.0.1');
    const echo = await got;
    u.close();
    check(echo === 'udp-fwd-1', `UDP 转发回包不对：${echo}`);
    console.log(`  ✔ 中继 · UDP 端口转发正常`);
  })();

  stopProc(relay); stopProc(fwd); stopProc(fwdHalf); stopProc(fwdUdp);

  // 6) P2P only 模式
  const PSOCKS = 11090;
  const PFWD = 11091;
  const p2pConn = startProc('p2p-conn', [
    'connect', '--room', ROOM, '--to', 'nas', '--server', SERVER,
    '--socks', `127.0.0.1:${PSOCKS}`, '--p2p', 'only',
  ]);
  await waitLog(p2pConn, /P2P 已连通/, 20000);
  await waitLog(p2pConn, /SOCKS5 代理已监听/);

  await (async () => {
    const r = await httpViaSocks(PSOCKS, '/p2p');
    check(JSON.parse(r.body).url === '/p2p', 'P2P SOCKS 响应不对');
    check(/\[socks\][^\n]*（p2p）/.test(p2pConn.buf), '日志里没有显示走 p2p');
    console.log(`  ✔ P2P · WebRTC DataChannel 直连 + SOCKS5 正常`);
  })();

  await (async () => {
    const echo = await udpViaSocks(PSOCKS, 'udp-p2p-1');
    check(echo === 'udp-p2p-1', `P2P SOCKS UDP 回包不对：${echo}`);
    console.log(`  ✔ P2P · SOCKS5 UDP ASSOCIATE 正常`);
  })();

  await (async () => {
    const c = await socksConnect(PSOCKS, '127.0.0.1', TARGET_TCP);
    c.write(Buffer.from(`GET /big HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n`));
    const all = await c.readAll();
    c.close();
    const idx = all.indexOf(Buffer.from('\r\n\r\n'));
    const payload = all.subarray(idx + 4);
    check(payload.length === BIG_SIZE, `P2P 大文件长度不对：${payload.length}`);
    check(crypto.createHash('sha256').update(payload).digest('hex') === bigHash, 'P2P 大文件内容校验不过');
    console.log(`  ✔ P2P · ${(BIG_SIZE / 1024 / 1024).toFixed(1)}MB 二进制传输校验通过`);
  })();

  const pFwd = startProc('p2p-fwd', [
    'forward', '--room', ROOM, '--to', 'nas', '--server', SERVER,
    '--listen', `127.0.0.1:${PFWD}`, '--target', `127.0.0.1:${TARGET_TCP}`, '--p2p', 'only',
  ]);
  await waitLog(pFwd, /端口转发（TCP）已监听/);
  await (async () => {
    const body = await tcpGet(PFWD, `GET /p2p-fwd HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n`);
    check(JSON.parse(parseHttp(body).body).url === '/p2p-fwd', 'P2P forward 响应不对');
    console.log(`  ✔ P2P · 端口转发正常`);
  })();
  stopProc(pFwd); stopProc(p2pConn);

  // 6.5) auto 模式：P2P 打不通时自动回退中继
  const autoConn = startProc('auto-conn', [
    'connect', '--room', ROOM, '--to', 'nas', '--server', SERVER,
    '--socks', '127.0.0.1:11092', '--p2p', 'auto', '--p2p-wait', '800',
  ], { YUNTI_TEST_NO_P2P: '1' });
  await waitLog(autoConn, /SOCKS5 代理已监听/);
  await (async () => {
    const t0 = Date.now();
    const r = await httpViaSocks(11092, '/auto-fallback');
    check(JSON.parse(r.body).url === '/auto-fallback', 'auto 回退中继响应不对');
    check(/\[socks\][^\n]*（relay）/.test(autoConn.buf), 'auto 回退没有走 relay');
    console.log(`  ✔ auto 模式 · P2P 打不通时自动回退中继（等了约 ${Date.now() - t0}ms）`);
  })();
  stopProc(autoConn);

  // 6.6) 内置测试地址 demo（模拟第二人）：不用真的起 agent
  const demoConn = startProc('demo-conn', [
    'connect', '--room', ROOM, '--to', 'demo', '--server', SERVER,
    '--socks', '127.0.0.1:11093', '--http', '127.0.0.1:11094',
  ]);
  await waitLog(demoConn, /内置测试地址/);
  await waitLog(demoConn, /SOCKS5 代理已监听/);
  await waitLog(demoConn, /HTTP 代理已监听/);
  await (async () => {
    const c = await socksConnect(11093, 'demo', 80);
    c.write(Buffer.from('GET / HTTP/1.1\r\nHost: demo\r\nConnection: close\r\n\r\n'));
    const all = (await c.readAll()).toString();
    c.close();
    check(all.includes('200 OK') && all.includes('内置测试地址'), `demo HTTP 测试页不对：${all.slice(0, 120)}`);
    check(/\[socks\][^\n]*demo:80（relay）/.test(demoConn.buf), 'demo 应该走 relay');
    console.log('  ✔ 内置测试地址 · demo:80 HTTP 测试页（SOCKS5 → 中继 → Worker 内置应答）');
  })();
  await (async () => {
    const c = await socksConnect(11093, 'demo', 7);
    c.write(Buffer.from('ping-through-demo'));
    const echo = await c.read(17);
    check(echo && echo.toString() === 'ping-through-demo', `demo:7 回声不对：${echo}`);
    c.socket.end();
    const rest = await c.readAll();
    check(rest.length === 0, 'demo:7 半关闭后不该再有数据');
    c.close();
    console.log('  ✔ 内置测试地址 · demo:7 TCP 回声 + 半关闭');
  })();
  await (async () => {
    const socket = net.connect(11094, '127.0.0.1');
    await once(socket, 'connect');
    const c = new Conn(socket);
    c.write(Buffer.from('GET http://demo:80/json HTTP/1.1\r\nHost: demo\r\nProxy-Connection: close\r\n\r\n'));
    const all = (await c.readAll()).toString();
    c.close();
    const j = JSON.parse(parseHttp(all).body);
    check(j.ok === true && j.builtin === 'demo' && j.method === 'GET', 'demo /json 返回不对');
    console.log('  ✔ 内置测试地址 · HTTP 代理访问 http://demo:80/json');
  })();
  await (async () => {
    const c = await socksConnect(11093, 'demo', 80);
    c.write(Buffer.from('GET /big?mb=1 HTTP/1.1\r\nHost: demo\r\nConnection: close\r\n\r\n'));
    const all = await c.readAll();
    c.close();
    const idx = all.indexOf(Buffer.from('\r\n\r\n'));
    check(idx > 0 && all.subarray(0, idx).toString().includes('200 OK'), 'demo /big 响应头不对');
    check(all.length - idx - 4 === 1024 * 1024, `demo /big 长度不对：${all.length - idx - 4}`);
    console.log('  ✔ 内置测试地址 · demo:80/big?mb=1 下载 1MB 正常');
  })();
  await (async () => {
    const echo = await udpViaSocks(11093, 'udp-demo-echo', 'demo', 9);
    check(echo === 'udp-demo-echo', `demo:9 UDP 回声不对：${echo}`);
    console.log('  ✔ 内置测试地址 · demo:9 UDP 回声');
  })();

  const demoFwd = startProc('demo-fwd', [
    'forward', '--room', ROOM, '--to', 'demo', '--server', SERVER,
    '--listen', '127.0.0.1:11101', '--target', 'demo:80',
  ]);
  await waitLog(demoFwd, /端口转发（TCP）已监听/);
  await (async () => {
    const body = await tcpGet(11101, 'GET / HTTP/1.1\r\nHost: demo\r\nConnection: close\r\n\r\n');
    check(body.includes('内置测试地址'), 'forward 到 demo:80 响应不对');
    console.log('  ✔ 内置测试地址 · yunti forward 到 demo:80');
  })();
  stopProc(demoFwd);
  stopProc(demoConn);

  await (async () => {
    const reserved = runCli(['agent', '--room', ROOM, '--name', 'demo', '--server', SERVER]);
    check(reserved.code !== 0 && /占用|内置测试地址/.test(reserved.out), `demo 名字应该被保留：${reserved.out}`);
    console.log('  ✔ 内置测试地址 · 名字 demo 被保留，真 agent 用不了');
  })();

  // 7) 默认策略：只放行本机
  const ROOM2 = ROOM + '-pol';
  const agentPol = startProc('agent-pol', ['agent', '--room', ROOM2, '--name', 'nas', '--server', SERVER]);
  await waitLog(agentPol, /云梯 agent 已上线/);
  const polConn = startProc('pol-conn', [
    'connect', '--room', ROOM2, '--to', 'nas', '--server', SERVER,
    '--socks', '127.0.0.1:11095', '--p2p', 'off',
  ]);
  await waitLog(polConn, /SOCKS5 代理已监听/);
  await (async () => {
    const r = await httpViaSocks(11095, '/local-ok');
    check(JSON.parse(r.body).url === '/local-ok', '默认策略下本机应该放行');
    let denied = false;
    try {
      await socksConnect(11095, '192.0.2.1', 80);
    } catch (e) {
      denied = e.replyCode === 2;
      if (!denied) throw new Error(`期望 SOCKS 返回 2（not allowed），实际：${e.message}`);
    }
    check(denied, '默认策略没有拦住公网目标 192.0.2.1');
    console.log(`  ✔ 权限 · 默认策略放行本机、拦截公网目标（SOCKS 回复 2）`);
  })();
  await (async () => {
    // 不存在的目标主机名也应被拦下（默认策略下连解析都不给）
    let denied = false;
    try {
      await socksConnect(11095, 'example.com', 80);
    } catch (e) {
      denied = e.replyCode === 2;
    }
    check(denied, '默认策略没有拦住公网域名 example.com');
    console.log(`  ✔ 权限 · 默认策略拦截公网域名（SOCKS 回复 2）`);
  })();
  stopProc(polConn); stopProc(agentPol);

  // 8) 房间口令：口令不同的两个人互相看不见
  const ROOM3 = ROOM + '-key';
  const agentKey = startProc('agent-key', ['agent', '--room', ROOM3, '--key', 'right', '--name', 'nas', '--server', SERVER, '--allow-any']);
  await waitLog(agentKey, /云梯 agent 已上线/);
  const wrongConn = startProc('wrong-key', [
    'connect', '--room', ROOM3, '--key', 'wrong', '--to', 'nas', '--server', SERVER,
    '--socks', '127.0.0.1:11096', '--p2p', 'off',
  ]);
  await waitLog(wrongConn, /SOCKS5 代理已监听/);
  await waitLog(wrongConn, /不在线/);
  await (async () => {
    let failed = false;
    try { await socksConnect(11096, '127.0.0.1', TARGET_TCP); } catch { failed = true; }
    check(failed, '不同口令居然连上了');
    console.log(`  ✔ 房间口令：口令不同互相看不见`);
  })();
  stopProc(wrongConn); stopProc(agentKey);

  // 8.5) 广播：房间里所有活跃连接都收到，端到端加密
  {
    const cryptoErr = (() => {
      const blob = sealBroadcast({ room: 'r1', key: 'k1', text: 'secret', from: 'x' });
      const o = openBroadcast({ room: 'r1', key: 'k1', blob });
      if (o.text !== 'secret' || o.from !== 'x') return '往返不对';
      try { openBroadcast({ room: 'r1', key: 'wrong', blob }); return '错口令也能解开'; } catch {}
      const t = Buffer.from(blob); t[t.length - 1] ^= 0xff;
      try { openBroadcast({ room: 'r1', key: 'k1', blob: t }); return '被改过也能解开'; } catch {}
      return '';
    })();
    check(!cryptoErr, `广播加密自检失败：${cryptoErr}`);
    console.log('  ✔ 广播 · AES-256-GCM 加解密往返正常，错口令 / 被篡改都解不开');

    const bcListen = startProc('bc-listen', [
      'connect', '--room', ROOM, '--to', 'nas', '--server', SERVER,
      '--socks', '127.0.0.1:11098', '--p2p', 'off',
    ]);
    await waitLog(bcListen, /SOCKS5 代理已监听/);
    const t0 = Date.now();
    const bc = runCli(['broadcast', '--room', ROOM, '--message', '今晚十点维护，会断一分钟', '--name', '站长', '--server', SERVER]);
    check(bc.code === 0 && /已广播，\d+ 个活跃连接/.test(bc.out), `广播命令输出不对：${bc.out}`);
    check(Number((bc.out.match(/已广播，(\d+)/) || [])[1]) >= 2, `广播回执数量不对：${bc.out}`);
    await waitLog(agent, /【广播】站长：今晚十点维护，会断一分钟/, 6000);
    await waitLog(bcListen, /【广播】站长：今晚十点维护，会断一分钟/, 6000);
    await sleep(300);
    check(!/对端上线：站长/.test(agent.buf), '发广播的短连接不该触发普通的上线提示');
    console.log(`  ✔ 广播 · 房间内 2 个活跃连接都收到，加密后送达（含进程启动约 ${Date.now() - t0}ms）`);

    // 大一点的广播（约 15KB 中文）
    const bigText = '广播测'.repeat(1600);
    const bc2 = runCli(['broadcast', '--room', ROOM, '--message', bigText, '--name', '站长', '--server', SERVER]);
    check(bc2.code === 0, `大广播命令失败：${bc2.out}`);
    await waitLog(bcListen, /【广播】站长：广播测广播测/, 6000);
    console.log('  ✔ 广播 · 约 15KB 的中文广播也能送达');

    // 管理面板用的广播接口：管理员提交加密好的 blob + roomTag
    const roomTag = crypto.createHash('sha256').update(`yunti/v1\n${ROOM}\n`).digest('hex');
    const pblob = sealBroadcast({ room: ROOM, key: '', text: '面板广播测试', from: '管理员' });
    const pRes = await fetch(HTTP_BASE + '/api/admin/broadcast', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-admin-key': ADMIN_KEY },
      body: JSON.stringify({ roomTag, blob: pblob.toString('base64url') }),
    });
    const pData = await pRes.json().catch(() => null);
    check(pRes.status === 200 && pData?.ok && pData.count >= 2, `管理面板广播失败：${JSON.stringify(pData)}`);
    await waitLog(agent, /【广播】管理员：面板广播测试/, 6000);
    await waitLog(bcListen, /【广播】管理员：面板广播测试/, 6000);
    console.log(`  ✔ 广播 · 管理面板接口（${pData.count} 个在线连接收到，同样加密）`);

    const badKey = await fetch(HTTP_BASE + '/api/admin/broadcast', { method: 'POST', headers: { 'content-type': 'application/json', 'x-admin-key': 'nope' }, body: '{}' });
    check(badKey.status === 401, `管理广播没校验口令：${badKey.status}`);
    const emptyTag = crypto.createHash('sha256').update('yunti/v1\nno-such-room-xyz\n').digest('hex');
    const eBlob = sealBroadcast({ room: 'no-such-room-xyz', key: '', text: 'x', from: 'a' });
    const eRes = await fetch(HTTP_BASE + '/api/admin/broadcast', {
      method: 'POST', headers: { 'content-type': 'application/json', 'x-admin-key': ADMIN_KEY },
      body: JSON.stringify({ roomTag: emptyTag, blob: eBlob.toString('base64url') }),
    });
    const eData = await eRes.json();
    check(eRes.status === 200 && eData.count === 0, `空房间广播应返回 0：${JSON.stringify(eData)}`);
    console.log('  ✔ 广播 · 管理接口校验口令；空房间返回 0 个连接');
    stopProc(bcListen);
  }

  stopProc(agent);

  // 9) 授权随时可改：房间范围 / 撤销 / 重新申请 / 改绑指纹 / 删除
  {
    const app = globalThis.smokeApp;
    const OTHER = ROOM + '-other';

    let up = await adminCall('POST', '/api/admin/update', { id: app.id, patch: { rooms: [ROOM], contact: 'smoke-new@example.com' } });
    check(up.data.ok && up.data.application.rooms.length === 1 && up.data.application.contact === 'smoke-new@example.com', '改授权房间 / 联系方式失败');
    const stContact = runCli(['status', '--server', SERVER]);
    check(/smoke-new@example\.com/.test(stContact.out), `status 应显示管理员改过的联系方式：${stContact.out}`);
    console.log('  ✔ 授权修改 · 面板改联系方式即时生效；把授权房间收回成只剩主房间');

    const deniedRoom = runCli(['agent', '--room', OTHER, '--name', 'nas', '--server', SERVER]);
    check(deniedRoom.code !== 0 && /没被授权使用房间/.test(deniedRoom.out), `未授权房间应该被拒：${deniedRoom.out}`);
    console.log('  ✔ 授权修改 · 未授权的房间被拦（403 room_denied）');

    up = await adminCall('POST', '/api/admin/update', { id: app.id, patch: { rooms: [ROOM, OTHER] } });
    check(up.data.ok && up.data.application.rooms.includes(OTHER), '改房间范围失败');
    const otherConn = startProc('other-conn', ['connect', '--room', OTHER, '--to', 'nobody', '--server', SERVER, '--socks', '127.0.0.1:11097', '--p2p', 'off']);
    await waitLog(otherConn, /已连上信令/);
    stopProc(otherConn);
    console.log('  ✔ 授权修改 · 面板加上房间后立即可连（下次连接生效）');

    up = await adminCall('POST', '/api/admin/update', { id: app.id, patch: { rooms: [ROOM], adminNote: '只给主房间' } });
    check(up.data.ok && up.data.application.adminNote === '只给主房间', '改管理员备注失败');

    await adminCall('POST', '/api/admin/decision', { id: app.id, status: 'revoked' });
    const stRev = runCli(['status', '--server', SERVER]);
    check(/已撤销/.test(stRev.out), `status 应显示已撤销：${stRev.out}`);
    const revokedRun = runCli(['agent', '--room', ROOM, '--name', 'nas', '--server', SERVER]);
    check(revokedRun.code !== 0 && /已被撤销/.test(revokedRun.out), `撤销后应被拒：${revokedRun.out}`);
    // 不写 --contact：应沿用 identity.json 里记住的上次联系方式
    const reapply = runCli(['apply', '--room', ROOM, '--label', 'smoke-agent', '--note', '再申请一次', '--server', SERVER]);
    check(reapply.code === 0 && /待审核/.test(reapply.out) && /smoke@example\.com/.test(reapply.out), `重新申请应回到待审核并沿用联系方式：${reapply.out}`);
    const appr2 = await adminCall('POST', '/api/admin/decision', { id: app.id, status: 'approved' });
    check(appr2.data.ok && appr2.data.application.status === 'approved', '再次通过失败');
    console.log('  ✔ 授权修改 · 撤销即时生效；重新 apply 回到待审核，再次通过恢复');

    const newFp = 'fp1_' + 'a'.repeat(32);
    const rebind = await adminCall('POST', '/api/admin/update', { id: app.id, patch: { fingerprint: newFp } });
    check(rebind.data.ok && rebind.data.application.fingerprint === newFp, '改绑指纹失败');
    const stAfter = runCli(['status', '--server', SERVER]);
    check(stAfter.code === 0 && /还没申请过/.test(stAfter.out), `改绑后旧设备应变成未申请：${stAfter.out}`);
    const unbind = await adminCall('POST', '/api/admin/update', { id: app.id, patch: { fingerprint: app.fingerprint } });
    check(unbind.data.ok, '改回指纹失败');
    const stBack = runCli(['status', '--server', SERVER]);
    check(/已通过/.test(stBack.out), `改回指纹后应恢复：${stBack.out}`);
    console.log('  ✔ 授权修改 · 面板改绑设备指纹即时生效（旧设备变未申请），改回恢复');

    const del = await adminCall('POST', '/api/admin/delete', { id: app.id });
    check(del.data.ok, '删除失败');
    const afterDel = await adminCall('GET', '/api/admin/list');
    check(!afterDel.data.apps.find((a) => a.id === app.id), '删除后列表里不应该还有这条申请');
    const stDel = runCli(['status', '--server', SERVER]);
    check(/还没申请过/.test(stDel.out), '删除后旧设备应变成未申请');
    console.log('  ✔ 授权修改 · 删除申请后设备回到未申请');
  }
} catch (e) {
  failures++;
  console.log(`✘ 测试中断：${e.stack || e.message}`);
}

try { httpServer.close(); rawServer.close(); udpEcho.close(); } catch {}
for (const p of [...procs]) stopProc(p);
await sleep(200);
try { fs.rmSync(TEST_HOME, { recursive: true, force: true }); } catch {}
console.log(failures ? `\n结果：${failures} 项失败` : `\n结果：全部通过`);
process.exit(failures ? 1 : 0);
