import { parseArgs } from 'node:util';
import crypto from 'node:crypto';
import os from 'node:os';
import {
  VERSION,
  DEFAULT_SERVER,
  DEFAULT_STUN,
  log,
  warn,
  normalizeServer,
  parseTarget,
  describeError,
} from './util.js';
import { Connector } from './connector.js';
import { Agent } from './agent.js';
import { RoomClient } from './signaling.js';
import { sealBroadcast } from './broadcast.js';
import { startSocksServer } from './socks.js';
import { startHttpProxy } from './httpproxy.js';
import { startForward } from './forward.js';
import { stunProbe, parseStunUrl, normalizeStunUrl } from './stun.js';
import { ensureIdentity, loadIdentity, authOf, submitApplication, fetchApplicationStatus, rememberContact } from './identity.js';

const OPTIONS = {
  server: { type: 'string' },
  room: { type: 'string' },
  key: { type: 'string' },
  name: { type: 'string' },
  to: { type: 'string' },
  target: { type: 'string' },
  listen: { type: 'string' },
  socks: { type: 'string' },
  http: { type: 'string' },
  proto: { type: 'string' },
  stun: { type: 'string', multiple: true },
  'no-stun': { type: 'boolean' },
  p2p: { type: 'string' },
  'p2p-wait': { type: 'string' },
  'allow-lan': { type: 'boolean' },
  'allow-any': { type: 'boolean' },
  allow: { type: 'string', multiple: true },
  note: { type: 'string' },
  label: { type: 'string' },
  contact: { type: 'string' },
  email: { type: 'string' },
  message: { type: 'string' },
  help: { type: 'boolean', short: 'h' },
  version: { type: 'boolean', short: 'v' },
};

const ROOM_RE = /^[A-Za-z0-9_-]{1,32}$/;

function nameOf(raw, fallback) {
  const s =
    typeof raw === 'string'
      ? raw.replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, 24)
      : '';
  return s || fallback;
}

function randomName(prefix) {
  return `${prefix}-${crypto.randomBytes(2).toString('hex')}`;
}

function roomOf(values) {
  const room = (values.room || '').trim();
  if (!room) throw new Error('缺少 --room <房间>');
  if (!ROOM_RE.test(room)) throw new Error('房间名只能是 1-32 位字母、数字、下划线或连字符');
  return room;
}

function serverOf(values) {
  return normalizeServer(values.server || process.env.YUNTI_SERVER || DEFAULT_SERVER);
}

function iceServersOf(values) {
  if (values['no-stun']) return [];
  const list = values.stun && values.stun.length ? values.stun : DEFAULT_STUN;
  return list.map((s) => normalizeStunUrl(s));
}

function p2pOf(values) {
  const mode = (values.p2p || 'auto').toLowerCase();
  if (!['auto', 'off', 'only'].includes(mode)) throw new Error('--p2p 只能是 auto、off 或 only');
  return mode;
}

function parseListen(s, defaultHost = '127.0.0.1') {
  if (!s) throw new Error('缺少监听地址');
  if (/^\d+$/.test(s)) {
    const port = Number(s);
    if (port < 1 || port > 65535) throw new Error(`端口无效：${s}`);
    return { host: defaultHost, port };
  }
  return parseTarget(s);
}

function installStop(fn) {
  let stopping = false;
  const stop = async () => {
    if (stopping) return;
    stopping = true;
    try { await fn(); } catch {}
    process.exit(0);
  };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
  process.on('SIGHUP', stop);
}

function makeConnector(values, fallbackPrefix) {
  const room = roomOf(values);
  const to = nameOf(values.to, '');
  if (!to) throw new Error('缺少 --to <agent 的名字>');
  const name = nameOf(values.name, randomName(fallbackPrefix));
  const p2pWait = values['p2p-wait'] === undefined ? 2500 : Number(values['p2p-wait']);
  if (!Number.isFinite(p2pWait) || p2pWait < 0) throw new Error('--p2p-wait 需要是正数毫秒');
  const identity = ensureIdentity();
  return new Connector({
    server: serverOf(values),
    room,
    key: values.key || '',
    name,
    targetName: to,
    p2p: p2pOf(values),
    p2pWait,
    iceServers: iceServersOf(values),
    auth: authOf(identity),
  });
}

async function runAgent(values) {
  const room = roomOf(values);
  const server = serverOf(values);
  const name = nameOf(values.name, 'agent');
  const identity = ensureIdentity();
  const agent = new Agent({
    server,
    room,
    key: values.key || '',
    name,
    auth: authOf(identity),
    iceServers: iceServersOf(values),
    policy: {
      allowLan: !!values['allow-lan'],
      allowAny: !!values['allow-any'],
      allow: values.allow || [],
    },
  });
  log(`云梯 yunti ${VERSION} · agent · 房间「${room}」· 名字「${name}」`);
  agent.roomClient = null; // start() 里创建
  await agent.start();
  installStop(() => agent.stop());
}

async function runConnect(values) {
  if (!values.socks && !values.http) throw new Error('--socks 和 --http 至少给一个');
  const connector = makeConnector(values, 'c');
  log(`云梯 yunti ${VERSION} · connect · 房间「${connector.room}」→「${connector.targetName}」· p2p=${connector.p2pMode}`);
  await connector.start();
  const servers = [];
  if (values.socks) {
    const l = parseListen(values.socks);
    servers.push(startSocksServer(connector, { host: l.host, port: l.port }));
  }
  if (values.http) {
    const l = parseListen(values.http);
    servers.push(startHttpProxy(connector, { host: l.host, port: l.port }));
  }
  installStop(() => {
    for (const s of servers) { try { s.close(); } catch {} }
    connector.stop();
  });
}

async function runForward(values) {
  if (!values.listen) throw new Error('缺少 --listen <本地地址>');
  if (!values.target) throw new Error('缺少 --target <agent 侧目标 host:port>');
  const proto = (values.proto || 'tcp').toLowerCase();
  if (!['tcp', 'udp'].includes(proto)) throw new Error('--proto 只能是 tcp 或 udp');
  parseTarget(values.target); // 提前校验格式
  const listen = parseListen(values.listen);
  const connector = makeConnector(values, 'f');
  log(`云梯 yunti ${VERSION} · forward · 房间「${connector.room}」→「${connector.targetName}」· p2p=${connector.p2pMode}`);
  await connector.start();
  const handle = startForward(connector, {
    listenHost: listen.host,
    listenPort: listen.port,
    target: values.target,
    proto,
  });
  installStop(() => {
    try { handle.close(); } catch {}
    connector.stop();
  });
}

async function runBroadcast(values) {
  const room = roomOf(values);
  const server = serverOf(values);
  const text = typeof values.message === 'string' ? values.message : '';
  if (!text.trim()) throw new Error('缺少 --message <要广播的内容>');
  const key = values.key || '';
  const name = nameOf(values.name, randomName('bc'));
  const identity = ensureIdentity();
  const blob = sealBroadcast({ room, key, text, from: name });
  if (blob.length > 512 * 1024) throw new Error('消息太长了：加密后不能超过 512KB');
  log(`云梯 yunti ${VERSION} · 广播 · 房间「${room}」`);
  const rc = new RoomClient({ server, room, key, name, auth: authOf(identity), autoReconnect: false, quiet: true });
  await rc.connect();
  try {
    const waited = new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new Error('广播超时：服务端没有回应')), 8000);
      rc.once('broadcast-sent', (count) => { clearTimeout(t); resolve(count); });
      rc.once('broadcast-error', (msg) => { clearTimeout(t); reject(new Error(msg || '服务端拒绝了这次广播')); });
    });
    if (!rc.sendBroadcast(blob)) throw new Error('发送广播失败');
    const count = await waited;
    if (count > 0) log(`已广播，${count} 个活跃连接会收到`);
    else log('当前房间里没有其他活跃连接，这条广播没人收到');
  } finally {
    rc.hardClose();
  }
}

const STATUS_TEXT = { pending: '待审核', approved: '已通过', rejected: '已拒绝', revoked: '已撤销' };

function fmtTs(ts) {
  try { return new Date(ts).toLocaleString('zh-CN', { hour12: false }); } catch { return String(ts); }
}

function printApplication(app) {
  console.log('');
  console.log(`  申请编号    ${app.id}`);
  console.log(`  设备昵称    ${app.label}`);
  console.log(`  联系方式    ${app.contact || '—'}`);
  console.log(`  设备指纹    ${app.fingerprint}`);
  console.log(`  状态        ${STATUS_TEXT[app.status] || app.status}`);
  const rooms = app.rooms && app.rooms.length ? app.rooms.map((r) => (r === '*' ? '*（全部房间）' : r)).join(', ') : '—';
  console.log(`  授权房间    ${rooms}${app.requestedRoom ? `（申请时想用：${app.requestedRoom}）` : ''}`);
  if (app.note) console.log(`  申请留言    ${app.note}`);
  if (app.adminNote) console.log(`  管理员备注  ${app.adminNote}`);
  if (app.lastSeenAt) console.log(`  最近使用    ${fmtTs(app.lastSeenAt)}${app.lastRoom ? `（房间 ${app.lastRoom}）` : ''}`);
  console.log('');
  if (app.status === 'pending') {
    console.log('  等管理员在管理面板（/admin）里点「通过」后就能用；之后用 yunti status 查看。');
  } else if (app.status === 'approved') {
    console.log('  已通过，可以直接用 agent / connect / forward 了。');
  } else if (app.status === 'rejected') {
    console.log('  被拒绝了：改改 --note 重新 yunti apply，或联系管理员。');
  } else if (app.status === 'revoked') {
    console.log('  授权已被撤销：重新 yunti apply 会回到待审核，或联系管理员。');
  }
  console.log('');
}

async function resolveContact(values, identity) {
  let contact = String(values.contact || values.email || '').trim();
  if (!contact && identity.contact) {
    contact = String(identity.contact).trim();
    log(`沿用上次填写的联系方式：${contact}（要改就加 --contact）`);
  }
  if (!contact && process.stdin.isTTY && process.stdout.isTTY) {
    const readline = await import('node:readline/promises');
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    try {
      contact = (await rl.question('联系方式 / 邮箱（必填）：')).trim();
    } finally {
      rl.close();
    }
  }
  if (!contact) {
    throw new Error('缺少联系方式：加 --contact <邮箱/联系方式>（例如 --contact you@example.com）');
  }
  contact = contact.slice(0, 120);
  if (contact.length < 3) throw new Error('联系方式太短了，填个能联系到你的邮箱 / 账号');
  return contact;
}

async function runApply(values) {
  const room = roomOf(values);
  const server = serverOf(values);
  const identity = ensureIdentity();
  const contact = await resolveContact(values, identity);
  const label = nameOf(values.label, '') || os.hostname();
  const note = typeof values.note === 'string' ? values.note.trim().slice(0, 300) : '';
  log(`云梯 yunti ${VERSION} · 申请使用 · 房间「${room}」`);
  const res = await submitApplication(server, { room, note, label, contact });
  if (!res.ok) throw new Error(res.error || '申请失败');
  rememberContact(contact);
  printApplication(res.application);
}

async function runStatus(values) {
  const server = serverOf(values);
  const identity = loadIdentity();
  log(`云梯 yunti ${VERSION} · 查看本机申请状态`);
  if (!identity) throw new Error('这台设备还没申请过：先运行 yunti apply --room <房间>');
  const res = await fetchApplicationStatus(server);
  if (!res.ok) {
    console.log('');
    console.log(`  设备指纹    ${identity.fingerprint}`);
    console.log(`  状态        ${res.error || '未申请'}`);
    console.log('');
    return;
  }
  printApplication(res.application);
}

async function runDoctor(values) {
  const stunRaw = (values.stun && values.stun[0]) || DEFAULT_STUN[0];
  const { host, port } = parseStunUrl(stunRaw);
  log(`云梯 yunti ${VERSION} · doctor`);
  console.log(`\nSTUN  ${host}:${port}`);
  try {
    const a = await stunProbe(host, port);
    const b = await stunProbe(host, port);
    console.log(`  ✔ 公网映射：${a.address}:${a.port}`);
    if (a.address === b.address && a.port === b.port) {
      console.log('  ✔ 两次探测映射一致：NAT 映射稳定（锥形），打洞成功率高');
    } else if (a.address === b.address) {
      console.log('  ! 地址相同、端口不同：可能是对称 NAT，打洞有失败概率（失败会自动走 Cloudflare 中继）');
    } else {
      console.log('  ! 两次探测公网地址不同：多出口网络，打洞有失败概率（失败会自动走中继）');
    }
  } catch (e) {
    console.log(`  ✗ STUN 探测失败：${describeError(e)}`);
  }

  const server = serverOf(values);
  const health = server.replace(/^ws/, 'http').replace(/\/ws(?=$|\?)/, '/api/health');
  console.log(`\n信令  ${server}`);
  try {
    const res = await fetch(health, { signal: AbortSignal.timeout(8000) });
    const j = await res.json();
    if (res.ok && j.ok) console.log(`  ✔ 服务正常：${j.name} ${j.version}`);
    else console.log(`  ✗ 返回异常：HTTP ${res.status}`);
  } catch (e) {
    console.log(`  ✗ 连不上：${describeError(e)}`);
  }
  console.log('');
}

function printHelp() {
  console.log(`云梯 yunti ${VERSION} · 没有公网 IP，也能打 P2P、当跳板、当中继

内网主机（被访问的那台，当跳板）：
  yunti agent   --room <房间> --name <名字> [--allow-lan | --allow-any | --allow host:port ...]

访问方（本地开代理 / 端口转发；流量先试 P2P，打不通自动走 Cloudflare 中继）：
  yunti connect --room <房间> --to <agent 名字> --socks 127.0.0.1:1080 [--http 127.0.0.1:8080]
  yunti forward --room <房间> --to <agent 名字> --listen 127.0.0.1:8080 --target 127.0.0.1:80 [--proto udp]

申请与授权（每台设备第一次用之前要先申请，管理员在 /admin 面板里通过）：
  yunti apply   --room <房间> --contact <邮箱/联系方式> [--note "用途"] [--label 设备昵称]
                                                                    提交 / 刷新这台设备的申请（不写 --contact 时交互式询问；--email 同义）
  yunti status                                                      查看本机申请状态和授权房间

  设备身份（指纹 + 密钥）保存在 ~/.yunti/identity.json；服务端把授权绑定到这个指纹。
  管理员可以在面板里随时通过 / 拒绝 / 撤销、改授权房间、改绑指纹，下次连接时生效。

内置测试地址：
  目标名字写 demo，就是 Worker 里内置的假 agent（模拟对面有人在线，走 Cloudflare 中继，不用第二台机器）：
    yunti connect --room office --to demo --socks 127.0.0.1:1080
    curl --socks5-hostname 127.0.0.1:1080 http://demo:80/
  demo:80 是 HTTP 测试页（还有 /json、/big?mb=4）；demo:7 TCP 回声；demo:9 UDP 回声。名字 demo 不能被真 agent 占用。

广播（发给房间里所有活跃连接，端到端加密，走二进制帧）：
  yunti broadcast --room <房间> [--key <口令>] --message "今晚 10 点维护" [--name 发信人]
  正在跑的 agent / connect / forward 会直接打印【广播】发信人：内容

自检：
  yunti doctor              看自己的 NAT 映射，顺便测一下信令服务

通用选项：
  --server <url>      信令/中继地址（默认 ${DEFAULT_SERVER}，或环境变量 YUNTI_SERVER）
  --key <口令>        房间口令（不同口令互相看不见）
  --stun <地址>       STUN 服务器（默认 stun:stun.cloudflare.com:3478，可重复；--no-stun 关闭）
  --p2p <模式>        auto（默认：先试 P2P 再回退中继）| off（只走中继）| only（只走 P2P）
  --p2p-wait <毫秒>   auto 模式下每条新连接最多等 P2P 多久，默认 2500
  --name <名字>       自己在房间里的名字（默认随机）

agent 的放行策略：
  默认只允许访问 agent 本机（localhost / 127.0.0.1 / ::1）
  --allow-lan         再放行局域网/私网（10/8、172.16/12、192.168/16、fc00::/7…）
  --allow-any         放行任意目标（当出口节点，慎用）
  --allow host:port   额外放行某个目标，可重复；支持 host:* 和 *.example.com:443

connect 的选项：
  --socks <地址>      SOCKS5：支持 TCP CONNECT 和 UDP ASSOCIATE
  --http  <地址>      HTTP 代理：支持 CONNECT 和普通 http
  --to <名字>         目标 agent 的名字（必须）

forward 的选项：
  --listen <地址>     本地监听地址
  --target <地址>     agent 那边要连的目标 host:port
  --proto <tcp|udp>   默认 tcp
`);
}

export async function main(argv) {
  process.on('unhandledRejection', (e) => {
    warn('未处理的错误：', describeError(e));
  });

  let parsed;
  try {
    parsed = parseArgs({ args: argv, options: OPTIONS, allowPositionals: true, strict: true });
  } catch (e) {
    console.error(`✗ 参数有误：${e.message}\n`);
    printHelp();
    process.exitCode = 1;
    return;
  }
  const { values, positionals } = parsed;
  const cmd = positionals[0];

  if (values.version || cmd === 'version') {
    console.log(`yunti ${VERSION}`);
    return;
  }
  if (!cmd || cmd === 'help' || values.help) {
    printHelp();
    return;
  }

  try {
    switch (cmd) {
      case 'agent':
        await runAgent(values);
        break;
      case 'connect':
        await runConnect(values);
        break;
      case 'forward':
        await runForward(values);
        break;
      case 'doctor':
        await runDoctor(values);
        break;
      case 'apply':
        await runApply(values);
        break;
      case 'broadcast':
        await runBroadcast(values);
        break;
      case 'status':
        await runStatus(values);
        break;
      default:
        console.error(`✗ 不认识的子命令：${cmd}\n`);
        printHelp();
        process.exitCode = 1;
    }
  } catch (e) {
    console.error(`✗ ${describeError(e)}`);
    process.exitCode = 1;
  }
}
