// 云梯 yunti · Cloudflare Worker + Durable Objects
//
// 两个 Durable Object：
//   Room      每个房间一个：信令转发 + 中继（[dst:u8][src:u8] 信封）
//   Registry  全局一个：申请 / 设备指纹 / 授权（管理面板读写它）
//
// 两个页面在构建时内联进来：PAGE_HTML（介绍页）、ADMIN_HTML（管理面板 /admin）

const PAGE_HTML = /*__PAGE_HTML__*/ '';
const ADMIN_HTML = /*__ADMIN_HTML__*/ '';

const VERSION = '0.3.0';
const ROOM_RE = /^[A-Za-z0-9_-]{1,32}$/;
const FP_RE = /^fp1_[0-9a-f]{32}$/;
const SECRET_RE = /^[0-9a-f]{64}$/;
const STATUSES = ['pending', 'approved', 'rejected', 'revoked'];

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
      'access-control-allow-origin': '*',
    },
  });
}

function htmlPage() {
  return new Response(PAGE_HTML, {
    status: 200,
    headers: {
      'content-type': 'text/html; charset=utf-8',
      'cache-control': 'public, max-age=300',
      'x-content-type-options': 'nosniff',
      'referrer-policy': 'same-origin',
    },
  });
}

function adminPage() {
  return new Response(ADMIN_HTML, {
    status: 200,
    headers: {
      'content-type': 'text/html; charset=utf-8',
      'cache-control': 'no-store',
      'x-content-type-options': 'nosniff',
      'referrer-policy': 'same-origin',
      'x-robots-tag': 'noindex, nofollow',
    },
  });
}

function cleanName(raw) {
  if (typeof raw !== 'string') return '';
  // 去掉控制字符，保留中英文，最长 24 个字符
  return raw.replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, 24);
}

function cleanText(raw, max) {
  if (raw === undefined || raw === null) return '';
  return String(raw).replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, max);
}

function randomHex(bytes) {
  const a = new Uint8Array(bytes);
  crypto.getRandomValues(a);
  return [...a].map((b) => b.toString(16).padStart(2, '0')).join('');
}

async function sha256hex(text) {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

function safeEqual(a, b) {
  const x = new TextEncoder().encode(String(a));
  const y = new TextEncoder().encode(String(b));
  const len = Math.max(x.length, y.length);
  let diff = x.length ^ y.length;
  for (let i = 0; i < len; i++) diff |= (x[i] || 0) ^ (y[i] || 0);
  return diff === 0;
}

async function roomKey(room, key) {
  return sha256hex(`yunti/v1\n${room}\n${key || ''}`);
}

// ───────────── 内置测试地址 demo 用的小工具（mux 帧的编解码） ─────────────

const TE = new TextEncoder();
const TD = new TextDecoder();
const DEMO_CHUNK = 16 * 1024;

function concatBytes(a, b) {
  const out = new Uint8Array(a.length + b.length);
  out.set(a, 0);
  out.set(b, a.length);
  return out;
}

function demoFrame5(type, sid) {
  const b = new Uint8Array(5);
  b[0] = type;
  b[1] = (sid >>> 24) & 255;
  b[2] = (sid >>> 16) & 255;
  b[3] = (sid >>> 8) & 255;
  b[4] = sid & 255;
  return b;
}

function demoData(sid, payload) {
  const b = new Uint8Array(5 + payload.length);
  b[0] = 2;
  b[1] = (sid >>> 24) & 255;
  b[2] = (sid >>> 16) & 255;
  b[3] = (sid >>> 8) & 255;
  b[4] = sid & 255;
  b.set(payload, 5);
  return b;
}

function demoClose(sid, reason) {
  const b = demoFrame5(3, sid);
  return concatBytes(b, new Uint8Array([reason & 255]));
}

function demoOpenOk(sid) {
  return demoFrame5(4, sid);
}

function demoOpenErr(sid, message) {
  return concatBytes(demoFrame5(5, sid), TE.encode(String(message || 'open failed')).slice(0, 400));
}

function demoPong(sid) {
  return demoFrame5(7, sid);
}

function demoDecodeFrame(buf) {
  if (!buf || buf.length < 5) return null;
  const type = buf[0];
  const sid = ((buf[1] << 24) | (buf[2] << 16) | (buf[3] << 8) | buf[4]) >>> 0;
  if (type === 1) {
    if (buf.length < 8) return null;
    const proto = buf[5];
    const len = (buf[6] << 8) | buf[7];
    if (buf.length < 8 + len) return null;
    return { type, sid, proto, target: TD.decode(buf.subarray(8, 8 + len)) };
  }
  if (type === 2) return { type, sid, payload: buf.subarray(5) };
  if (type === 3) return { type, sid, reason: buf.length > 5 ? buf[5] : 0 };
  if (type === 4 || type === 5 || type === 6 || type === 7) return { type, sid };
  return null;
}

function demoHtmlPage(method, path) {
  const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
  return `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>云梯 · 内置测试地址</title>
<style>
  body { margin: 0; background: #f6f3ea; color: #1b201c; font-family: "Noto Serif SC", "Source Han Serif SC", "Songti SC", STSong, serif; line-height: 1.9; }
  main { max-width: 640px; margin: 0 auto; padding: 56px 24px 48px; }
  h1 { font-size: 32px; margin: 0 0 12px; letter-spacing: .04em; }
  p { color: #4d564f; margin: 10px 0; }
  code { font-family: Consolas, "Cascadia Mono", monospace; background: #eee8da; border-radius: 6px; padding: 1px 6px; font-size: .88em; word-break: break-all; }
  ul { color: #4d564f; padding-left: 20px; }
  li { margin: 4px 0; }
  footer { margin-top: 28px; color: #7b837b; font-size: 12.5px; font-family: Roboto, "PingFang SC", "Microsoft YaHei", sans-serif; }
  footer a { color: inherit; }
</style></head>
<body><main>
  <h1>云梯 · 内置测试地址</h1>
  <p>你连到的是 Worker 里内置的假 agent（<code>demo</code>），没有第二台机器的时候拿它试通链路用。这条连接走的是 Cloudflare 中继。</p>
  <p>刚才的请求：<code>${esc(method)} ${esc(path)}</code></p>
  <p>还能试这些：</p>
  <ul>
    <li><code>http://demo:80/json</code> 返回一段 JSON</li>
    <li><code>http://demo:80/big?mb=4</code> 下载 4MB 测试数据（最多 6）</li>
    <li><code>demo:7</code> TCP 回声、<code>demo:9</code> UDP 回声</li>
  </ul>
  <footer>© 2026 Shiorko · <a href="https://copyright.shiorko.dpdns.org">版权声明</a></footer>
</main></body></html>`;
}

function demoBigBlock() {
  const block = new Uint8Array(DEMO_CHUNK);
  const seed = TE.encode('yunti-demo-0123456789abcdef\n');
  for (let i = 0; i < block.length; i++) block[i] = seed[i % seed.length];
  return block;
}

// ───────────────────── Durable Object：Registry（申请 / 授权） ─────────────────────
// 申请数据（联系方式、留言、设备信息…）落盘前用 AES-256-GCM 加密，密钥由 ADMIN_KEY 派生；
// Durable Object 的存储里只有密文。

function regB64Enc(u8) {
  let s = '';
  const chunk = 0x8000;
  for (let i = 0; i < u8.length; i += chunk) s += String.fromCharCode.apply(null, u8.subarray(i, i + chunk));
  return btoa(s);
}

function regB64Dec(b64) {
  const bin = atob(b64);
  const u8 = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) u8[i] = bin.charCodeAt(i);
  return u8;
}

function b64UrlToBytes(s) {
  let b = String(s).replace(/-/g, '+').replace(/_/g, '/');
  b += '='.repeat((4 - (b.length % 4)) % 4);
  return regB64Dec(b);
}

async function registryCryptoKeyFor(admin) {
  if (!admin) return null;
  const digest = await crypto.subtle.digest('SHA-256', TE.encode('yunti/registry/v1\n' + admin));
  return crypto.subtle.importKey('raw', digest, 'AES-GCM', false, ['encrypt', 'decrypt']);
}

async function registryCryptoKey(env) {
  return registryCryptoKeyFor(env.ADMIN_KEY || '');
}

export class Registry {
  constructor(ctx, env) {
    this.ctx = ctx;
    this.env = env;
    this.db = null;
    this.storageEncrypted = null;
  }

  async load() {
    if (this.db) return this.db;
    const stored = await this.ctx.storage.get('db');
    if (!stored) {
      this.db = { apps: {} };
      this.storageEncrypted = !!(this.env.ADMIN_KEY || '');
      return this.db;
    }
    if (stored.enc === 1) {
      let plain = null;
      let migrated = false;
      const key = await registryCryptoKey(this.env);
      if (key) {
        try {
          plain = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: regB64Dec(stored.iv) }, key, regB64Dec(stored.data));
        } catch { plain = null; }
      }
      // 换 ADMIN_KEY 的过渡：临时配了 OLD_ADMIN_KEY 就先用它解开，再用新口令重新加密存回去
      if (plain === null && this.env.OLD_ADMIN_KEY) {
        const oldKey = await registryCryptoKeyFor(this.env.OLD_ADMIN_KEY);
        if (oldKey) {
          try {
            plain = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: regB64Dec(stored.iv) }, oldKey, regB64Dec(stored.data));
            migrated = plain !== null;
          } catch { plain = null; }
        }
      }
      if (plain === null) {
        throw new Error(this.env.ADMIN_KEY ? 'Registry 数据解密失败：ADMIN_KEY 可能被换过（可用 OLD_ADMIN_KEY 临时迁移）' : 'Registry 数据是加密的，但服务端没有配置 ADMIN_KEY，解不开');
      }
      this.db = JSON.parse(TD.decode(plain));
      this.storageEncrypted = true;
      if (migrated && key) await this.save(); // 用新 ADMIN_KEY 重新加密落盘
    } else {
      this.db = stored; // 旧的明文格式，下次保存时自动转成密文
      this.storageEncrypted = false;
    }
    if (!this.db.apps) this.db.apps = {};
    return this.db;
  }

  async save() {
    const key = await registryCryptoKey(this.env);
    if (!key) {
      await this.ctx.storage.put('db', this.db);
      this.storageEncrypted = false;
      return;
    }
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const plain = TE.encode(JSON.stringify(this.db));
    const ct = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, plain);
    await this.ctx.storage.put('db', { enc: 1, iv: regB64Enc(iv), data: regB64Enc(new Uint8Array(ct)) });
    this.storageEncrypted = true;
  }

  summaryOf(app) {
    return {
      id: app.id,
      fingerprint: app.fingerprint,
      label: app.label,
      contact: app.contact || '',
      note: app.note || '',
      adminNote: app.adminNote || '',
      status: app.status,
      rooms: app.rooms || [],
      requestedRoom: app.requestedRoom || '',
      device: app.device || {},
      createdAt: app.createdAt,
      updatedAt: app.updatedAt,
      approvedAt: app.approvedAt || null,
      lastSeenAt: app.lastSeenAt || null,
      lastRoom: app.lastRoom || '',
    };
  }

  findByFingerprint(fp) {
    return Object.values(this.db.apps).find((a) => a.fingerprint === fp);
  }

  async fetch(request) {
    const path = new URL(request.url).pathname;
    let body = null;
    if (request.method === 'POST') {
      try {
        body = await request.json();
      } catch {
        return json({ error: 'invalid json' }, 400);
      }
      if (!body || typeof body !== 'object') return json({ error: 'invalid body' }, 400);
    }
    try {
      if (request.method === 'POST' && path === '/verify') return json(await this.verify(body));
      if (request.method === 'POST' && path === '/apply') return json(await this.apply(body));
      if (request.method === 'POST' && path === '/status') return json(await this.status(body));
      if (request.method === 'GET' && path === '/admin/list') return json(await this.adminList());
      if (request.method === 'POST' && path === '/admin/decision') return json(await this.adminDecision(body));
      if (request.method === 'POST' && path === '/admin/update') return json(await this.adminUpdate(body));
      if (request.method === 'POST' && path === '/admin/delete') return json(await this.adminDelete(body));
      return json({ error: 'not found' }, 404);
    } catch (e) {
      return json({ error: 'Registry 内部错误：' + (e && e.message ? e.message : String(e)) }, 500);
    }
  }

  // 设备申请（幂等：同一指纹 + 同一密钥重复提交只更新资料）
  async apply(b) {
    await this.load();
    const fp = String(b.fingerprint || '');
    const secret = String(b.secret || '');
    if (!FP_RE.test(fp)) return { ok: false, error: '设备指纹格式不对' };
    if (!SECRET_RE.test(secret)) return { ok: false, error: '设备密钥格式不对' };
    const secretHash = await sha256hex(secret);

    const label = cleanText(b.label, 40) || '未命名设备';
    const contact = cleanText(b.contact, 120);
    if (contact.length < 3) return { ok: false, error: '申请需要填写联系方式 / 邮箱（至少 3 个字符）' };
    const note = cleanText(b.note, 300);
    const requestedRoom = cleanText(b.room, 32);
    if (requestedRoom && !ROOM_RE.test(requestedRoom)) {
      return { ok: false, error: '房间名只能是 1-32 位字母、数字、下划线或连字符' };
    }
    const d = b.device && typeof b.device === 'object' ? b.device : {};
    const device = {
      hostname: cleanText(d.hostname, 64),
      platform: cleanText(d.platform, 24),
      release: cleanText(d.release, 60),
      arch: cleanText(d.arch, 24),
      cpu: cleanText(d.cpu, 80),
      cli: cleanText(d.cli, 16),
    };

    const now = Date.now();
    let app = this.findByFingerprint(fp);
    if (!app) {
      if (Object.keys(this.db.apps).length >= 500) {
        return { ok: false, error: '申请数量已达上限，请联系管理员清理' };
      }
      let id;
      do { id = randomHex(4); } while (this.db.apps[id]);
      app = {
        id,
        fingerprint: fp,
        secretHash,
        label,
        contact,
        note,
        adminNote: '',
        status: 'pending',
        rooms: [],
        requestedRoom,
        device,
        createdAt: now,
        updatedAt: now,
        approvedAt: null,
        lastSeenAt: null,
        lastRoom: '',
      };
      this.db.apps[id] = app;
    } else {
      if (app.secretHash !== secretHash) {
        return {
          ok: false,
          code: 'fingerprint_conflict',
          error: '这个设备指纹已经申请过，但本机密钥对不上。请联系管理员在面板里重新绑定或删除旧申请。',
        };
      }
      app.label = label;
      app.contact = contact;
      app.note = note;
      app.requestedRoom = requestedRoom;
      app.device = device;
      app.updatedAt = now;
      // 被拒绝 / 被撤销后重新申请 → 回到待审核
      if (app.status === 'rejected' || app.status === 'revoked') app.status = 'pending';
    }
    await this.save();
    return { ok: true, application: this.summaryOf(app) };
  }

  async status(b) {
    await this.load();
    const app = this.findByFingerprint(String(b.fingerprint || ''));
    if (!app) return { ok: false, code: 'not_applied', error: '这台设备还没申请过' };
    const h = await sha256hex(String(b.secret || ''));
    if (h !== app.secretHash) return { ok: false, code: 'bad_secret', error: '本机密钥和申请记录对不上' };
    return { ok: true, application: this.summaryOf(app) };
  }

  // /ws 连接前调用：校验设备指纹 + 密钥 + 授权状态 + 房间范围
  async verify(b) {
    await this.load();
    const fp = String(b.fingerprint || '');
    const room = String(b.room || '');
    const app = this.findByFingerprint(fp);
    if (!app) {
      return {
        ok: false,
        code: 'not_applied',
        message: `这台设备还没申请，先在终端运行 yunti apply --room ${room || '<房间>'}`,
      };
    }
    const h = await sha256hex(String(b.secret || ''));
    if (h !== app.secretHash) {
      return {
        ok: false,
        code: 'bad_secret',
        message: '设备密钥对不上：本机身份文件和管理员的授权记录不匹配，联系管理员在面板里重新绑定',
      };
    }
    const base = { id: app.id, label: app.label };
    if (app.status === 'pending') {
      return {
        ok: false,
        code: 'pending',
        ...base,
        message: `这台设备的申请还在等管理员通过（申请编号 ${app.id}）。通过后再试，或用 yunti status 查看`,
      };
    }
    if (app.status === 'rejected') {
      return {
        ok: false,
        code: 'rejected',
        ...base,
        message: `申请被拒绝了（编号 ${app.id}）。可以补充说明后重新 yunti apply，或联系管理员`,
      };
    }
    if (app.status === 'revoked') {
      return {
        ok: false,
        code: 'revoked',
        ...base,
        message: `这台设备的授权已被撤销（编号 ${app.id}）。重新 yunti apply 或联系管理员`,
      };
    }
    if (app.status !== 'approved') {
      return { ok: false, code: 'invalid', ...base, message: '授权状态异常' };
    }
    const rooms = app.rooms || [];
    if (!(rooms.includes('*') || rooms.includes(room))) {
      return {
        ok: false,
        code: 'room_denied',
        ...base,
        message: `这台设备没被授权使用房间「${room}」（编号 ${app.id}），找管理员在面板里改一下授权房间`,
      };
    }
    const now = Date.now();
    if (!app.lastSeenAt || now - app.lastSeenAt > 30000 || app.lastRoom !== room) {
      app.lastSeenAt = now;
      app.lastRoom = room;
      await this.save();
    }
    return { ok: true, id: app.id, label: app.label };
  }

  // ── 管理面板接口（鉴权在 Worker 层做） ──

  async adminList() {
    await this.load();
    const apps = Object.values(this.db.apps)
      .map((a) => this.summaryOf(a))
      .sort((x, y) => y.createdAt - x.createdAt);
    const stats = { total: apps.length, pending: 0, approved: 0, rejected: 0, revoked: 0 };
    for (const a of apps) if (stats[a.status] !== undefined) stats[a.status]++;
    return { ok: true, apps, stats, now: Date.now(), encrypted: this.storageEncrypted === true };
  }

  async adminDecision(b) {
    await this.load();
    const app = this.db.apps[b.id];
    if (!app) return { ok: false, error: '找不到这条申请' };
    const status = String(b.status || '');
    if (!STATUSES.includes(status)) return { ok: false, error: '状态无效' };
    const now = Date.now();
    app.status = status;
    app.updatedAt = now;
    if (status === 'approved') {
      app.approvedAt = now;
      if (!app.rooms || !app.rooms.length) {
        app.rooms = app.requestedRoom ? [app.requestedRoom] : ['*'];
      }
    }
    await this.save();
    return { ok: true, application: this.summaryOf(app) };
  }

  async adminUpdate(b) {
    await this.load();
    const app = this.db.apps[b.id];
    if (!app) return { ok: false, error: '找不到这条申请' };
    const patch = b.patch && typeof b.patch === 'object' ? b.patch : {};

    if ('fingerprint' in patch) {
      const fp = String(patch.fingerprint || '').trim();
      if (!FP_RE.test(fp)) return { ok: false, error: '设备指纹格式应为 fp1_ 加 32 位小写十六进制' };
      const clash = Object.values(this.db.apps).find((a) => a.id !== app.id && a.fingerprint === fp);
      if (clash) return { ok: false, error: '这个指纹已经绑在另一条申请上了' };
      app.fingerprint = fp;
    }
    if ('label' in patch) app.label = cleanText(patch.label, 40) || '未命名设备';
    if ('contact' in patch) {
      const contact = cleanText(patch.contact, 120);
      if (contact.length < 3) return { ok: false, error: '联系方式不能为空（至少 3 个字符）' };
      app.contact = contact;
    }
    if ('note' in patch) app.note = cleanText(patch.note, 300);
    if ('adminNote' in patch) app.adminNote = cleanText(patch.adminNote, 300);
    if ('rooms' in patch) {
      let rooms = Array.isArray(patch.rooms) ? patch.rooms : String(patch.rooms || '').split(/[\s,，]+/);
      rooms = [...new Set(rooms.map((s) => String(s).trim()).filter(Boolean))];
      if (rooms.length > 32) return { ok: false, error: '房间最多 32 个' };
      for (const r of rooms) {
        if (r !== '*' && !ROOM_RE.test(r)) return { ok: false, error: `房间名不合法：${r}` };
      }
      app.rooms = rooms;
    }
    if ('status' in patch) {
      const st = String(patch.status || '');
      if (!STATUSES.includes(st)) return { ok: false, error: '状态无效' };
      app.status = st;
      if (st === 'approved') app.approvedAt = Date.now();
    }
    app.updatedAt = Date.now();
    await this.save();
    return { ok: true, application: this.summaryOf(app) };
  }

  async adminDelete(b) {
    await this.load();
    if (!this.db.apps[b.id]) return { ok: false, error: '找不到这条申请' };
    delete this.db.apps[b.id];
    await this.save();
    return { ok: true };
  }
}

// ───────────────────────── Durable Object：Room（信令 + 中继） ─────────────────────────

export class Room {
  constructor(ctx, env) {
    this.ctx = ctx;
    this.env = env;
  }

  fetch(request) {
    const url = new URL(request.url);
    if (url.pathname === '/admin-broadcast' && request.method === 'POST') {
      return this.adminBroadcast(request);
    }
    if (url.pathname !== '/ws') {
      return new Response('yunti room endpoint is /ws', { status: 404 });
    }
    if ((request.headers.get('Upgrade') || '').toLowerCase() !== 'websocket') {
      return json({ error: 'expected websocket upgrade' }, 426);
    }

    // 客户端发 "ping" 时由边缘自动回 "pong"，不唤醒休眠中的 DO
    this.ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair('ping', 'pong'));

    const [client, server] = Object.values(new WebSocketPair());
    this.ctx.acceptWebSocket(server);

    const used = new Set();
    for (const ws of this.ctx.getWebSockets()) {
      const a = this.attachment(ws);
      if (a && a.id) used.add(a.id);
    }
    let id = 1;
    while (id <= 254 && used.has(id)) id++;
    if (id > 254) {
      try { server.close(1013, 'room full'); } catch {}
      return new Response(null, { status: 101, webSocket: client });
    }

    const name = cleanName(url.searchParams.get('peer') || '') || `peer-${id}`;
    const quiet = url.searchParams.get('quiet') === '1'; // 短连接（比如发广播）不广播上线/下线
    server.serializeAttachment({ id, name, quiet });

    const peers = this.listPeers();
    try {
      server.send(JSON.stringify({ type: 'hello', id, name, peers: peers.filter((p) => p.id !== id) }));
    } catch {}
    if (!quiet) this.broadcast({ type: 'join', peer: { id, name } }, id);

    return new Response(null, { status: 101, webSocket: client });
  }

  attachment(ws) {
    try {
      return ws.deserializeAttachment() || null;
    } catch {
      return null;
    }
  }

  listPeers() {
    const out = [];
    for (const ws of this.ctx.getWebSockets()) {
      const a = this.attachment(ws);
      if (a && a.id) out.push({ id: a.id, name: a.name });
    }
    return out;
  }

  findPeer(ref) {
    const wanted = typeof ref === 'number' ? ref : Number(ref);
    const byId = Number.isInteger(wanted) && wanted > 0 && wanted <= 254;
    const sockets = this.ctx.getWebSockets();
    if (byId) {
      for (const ws of sockets) {
        const a = this.attachment(ws);
        if (a && a.id === wanted) return ws;
      }
    }
    const name = String(ref);
    for (const ws of sockets) {
      const a = this.attachment(ws);
      if (a && a.name === name) return ws;
    }
    return null;
  }

  broadcast(obj, exceptId) {
    const text = JSON.stringify(obj);
    for (const ws of this.ctx.getWebSockets()) {
      const a = this.attachment(ws);
      if (!a || a.id === exceptId) continue;
      try { ws.send(text); } catch {}
    }
  }

  webSocketMessage(ws, message) {
    const me = this.attachment(ws);
    if (!me || !me.id) return;

    if (typeof message === 'string') {
      if (message === 'ping') return; // 正常由 auto response 处理，这里兜底
      let m;
      try { m = JSON.parse(message); } catch { return; }
      if (!m || typeof m !== 'object') return;

      if (m.type === 'signal') {
        const target = this.findPeer(m.to);
        if (!target) {
          try { ws.send(JSON.stringify({ type: 'signal-undelivered', to: m.to })); } catch {}
          return;
        }
        try {
          target.send(JSON.stringify({ type: 'signal', from: { id: me.id, name: me.name }, data: m.data }));
        } catch {}
        return;
      }
      if (m.type === 'list') {
        try { ws.send(JSON.stringify({ type: 'peers', peers: this.listPeers().filter((p) => p.id !== me.id) })); } catch {}
        return;
      }
      return;
    }

    // 二进制中继帧：[dst:u8][src:u8][mux frame...]
    let bytes;
    if (message instanceof ArrayBuffer) bytes = new Uint8Array(message);
    else if (ArrayBuffer.isView(message)) bytes = new Uint8Array(message.buffer, message.byteOffset, message.byteLength);
    else return;
    if (bytes.length < 2) return;

    const dst = bytes[0];
    if (dst === 0) { this.demoHandle(ws, me, bytes.subarray(2)); return; } // 内置测试地址 demo
    if (dst === 255) {
      // 房间广播：整块转给房间里其他所有活跃连接。只读第一个字节，不解析内容，也不解密
      if (bytes.length > 512 * 1024 + 2) {
        try { ws.send(JSON.stringify({ type: 'broadcast-error', error: '广播内容太大（最多 512KB）' })); } catch {}
        return;
      }
      bytes[1] = me.id; // 用真实发送者覆盖 src
      let count = 0;
      for (const w of this.ctx.getWebSockets()) {
        if (w === ws) continue;
        const a = this.attachment(w);
        if (!a || !a.id) continue;
        try { w.send(bytes); count++; } catch {}
      }
      try { ws.send(JSON.stringify({ type: 'broadcast-sent', count })); } catch {}
      return;
    }
    if (dst === me.id) return;
    bytes[1] = me.id; // 用真实发送者覆盖 src，防止伪造
    const target = this.findPeer(dst);
    if (!target) return;
    try { target.send(bytes); } catch {}
  }

  webSocketClose(ws, code) {
    const me = this.attachment(ws);
    try { ws.close(code === 1006 ? 1000 : code, 'bye'); } catch {}
    if (me && me.id) {
      this.demoDropPeer(me.id);
      if (!me.quiet) this.broadcast({ type: 'leave', id: me.id, name: me.name }, me.id);
    }
  }

  webSocketError(ws) {
    const me = this.attachment(ws);
    if (me && me.id) {
      this.demoDropPeer(me.id);
      if (!me.quiet) this.broadcast({ type: 'leave', id: me.id, name: me.name }, me.id);
    }
  }

  /** 管理面板发来的广播：把密文帧 [255][0] + blob 发给房间里所有活跃连接（Worker 鉴权后才会调到这里） */
  async adminBroadcast(request) {
    const bytes = new Uint8Array(await request.arrayBuffer());
    if (bytes.length < 1 || bytes.length > 512 * 1024) return json({ ok: false, error: '广播内容太大（最多 512KB）' }, 413);
    const frame = new Uint8Array(2 + bytes.length);
    frame[0] = 255;
    frame[1] = 0; // 0 = 管理面板（不是某个 peer）
    frame.set(bytes, 2);
    let count = 0;
    for (const w of this.ctx.getWebSockets()) {
      const a = this.attachment(w);
      if (!a || !a.id) continue;
      try { w.send(frame); count++; } catch {}
    }
    return json({ ok: true, count });
  }

  // ───────── 内置测试地址 demo（模拟第二人）：dst=0 的帧都归它 ─────────

  demoDropPeer(id) {
    if (!this.demoStreams) return;
    const prefix = id + ':';
    for (const k of [...this.demoStreams.keys()]) if (k.startsWith(prefix)) this.demoStreams.delete(k);
  }

  demoReply(ws, clientId, frame) {
    const out = new Uint8Array(2 + frame.length);
    out[0] = clientId & 255;
    out[1] = 0;
    out.set(frame, 2);
    try { ws.send(out); return true; } catch { return false; }
  }

  demoHandle(ws, me, raw) {
    const f = demoDecodeFrame(raw);
    if (!f) return;
    if (!this.demoStreams) this.demoStreams = new Map();
    const key = `${me.id}:${f.sid}`;
    const reply = (fr) => this.demoReply(ws, me.id, fr);

    if (f.type === 1) {
      const opened = this.demoOpen(f);
      if (!opened.ok) { reply(demoOpenErr(f.sid, opened.error)); return; }
      if (this.demoStreams.size >= 64) { reply(demoOpenErr(f.sid, '测试流开太多了，先关几个')); return; }
      this.demoStreams.set(key, opened);
      reply(demoOpenOk(f.sid));
      return;
    }

    const st = this.demoStreams.get(key);
    if (f.type === 2) {
      if (!st) { reply(demoOpenErr(f.sid, '这条测试流已经不在了')); return; }
      const payload = f.payload;
      if (st.kind === 'tcp-echo' || st.kind === 'udp-echo') {
        for (let off = 0; off < payload.length; off += DEMO_CHUNK) reply(demoData(f.sid, payload.subarray(off, off + DEMO_CHUNK)));
        return;
      }
      if (st.kind === 'http') {
        st.buf = st.buf.length ? concatBytes(st.buf, payload) : payload.slice();
        if (st.buf.length > 256 * 1024) { reply(demoClose(f.sid, 1)); this.demoStreams.delete(key); return; }
        this.demoHttpTryRespond(reply, f.sid, st, key);
      }
      return;
    }
    if (f.type === 3) {
      this.demoStreams.delete(key);
      if (st && st.kind === 'tcp-echo' && f.reason === 0) reply(demoClose(f.sid, 0));
      return;
    }
    if (f.type === 6) { reply(demoPong(f.sid)); return; }
  }

  demoOpen(f) {
    const t = String(f.target || '');
    const i = t.lastIndexOf(':');
    if (i <= 0) return { ok: false, error: '内置测试地址要写成 demo:80 / demo:7 / demo:9' };
    const host = t.slice(0, i).trim().toLowerCase().replace(/^\[|\]$/g, '');
    const port = Number(t.slice(i + 1));
    if (host !== 'demo') return { ok: false, error: `内置测试地址只认 demo，不认 ${host}` };
    if (f.proto === 1) {
      if (port === 7) return { ok: true, kind: 'tcp-echo', port };
      if (port === 80) return { ok: true, kind: 'http', port, buf: new Uint8Array(0) };
      return { ok: false, error: 'demo 的 TCP 只有 7（回声）和 80（HTTP 测试页）' };
    }
    if (f.proto === 2) {
      if (port === 9) return { ok: true, kind: 'udp-echo', port };
      return { ok: false, error: 'demo 的 UDP 只有 9（回声）' };
    }
    return { ok: false, error: '不支持的协议' };
  }

  demoHttpTryRespond(reply, sid, st, key) {
    const buf = st.buf;
    let headEnd = -1;
    for (let i = 0; i + 3 < buf.length; i++) {
      if (buf[i] === 13 && buf[i + 1] === 10 && buf[i + 2] === 13 && buf[i + 3] === 10) { headEnd = i; break; }
    }
    if (headEnd < 0) return;

    const lines = TD.decode(buf.subarray(0, headEnd)).split('\r\n');
    const m = /^(\S+)\s+(\S+)\s+HTTP\/1\.[01]$/i.exec(lines[0] || '');
    if (!m) {
      reply(demoData(sid, TE.encode('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n')));
      reply(demoClose(sid, 0));
      this.demoStreams.delete(key);
      return;
    }
    const method = m[1].toUpperCase();
    const target = m[2];
    let contentLength = 0;
    for (const line of lines.slice(1)) {
      const c = line.indexOf(':');
      if (c > 0 && line.slice(0, c).trim().toLowerCase() === 'content-length') {
        contentLength = Math.min(Number(line.slice(c + 1).trim()) || 0, 256 * 1024);
      }
    }
    if (buf.length < headEnd + 4 + contentLength) return; // body 还没收全

    let pathname = target;
    let query = '';
    const qi = target.indexOf('?');
    if (qi >= 0) { pathname = target.slice(0, qi); query = target.slice(qi + 1); }

    let ctype = 'text/html; charset=utf-8';
    let body = null;
    let repeat = 0;
    if (pathname === '/big') {
      let mb = Number(new URLSearchParams(query).get('mb') || '2');
      if (!Number.isFinite(mb)) mb = 2;
      mb = Math.max(0.05, Math.min(6, mb));
      repeat = Math.floor(mb * 1024 * 1024);
      ctype = 'application/octet-stream';
    } else if (pathname === '/json') {
      ctype = 'application/json; charset=utf-8';
      body = TE.encode(JSON.stringify({
        ok: true,
        builtin: 'demo',
        method,
        path: target,
        time: new Date().toISOString(),
        note: '云梯内置测试地址，走 Cloudflare 中继',
      }));
    } else {
      body = TE.encode(demoHtmlPage(method, target));
    }

    const len = repeat || body.length;
    reply(demoData(sid, TE.encode(`HTTP/1.1 200 OK\r\nContent-Type: ${ctype}\r\nContent-Length: ${len}\r\nConnection: close\r\nCache-Control: no-store\r\nX-Yunti-Builtin: demo\r\n\r\n`)));
    if (method !== 'HEAD') {
      if (repeat) {
        const block = demoBigBlock();
        let remaining = repeat;
        while (remaining > 0) {
          const n = Math.min(DEMO_CHUNK, remaining);
          reply(demoData(sid, n === block.length ? block : block.subarray(0, n)));
          remaining -= n;
        }
      } else {
        for (let off = 0; off < body.length; off += DEMO_CHUNK) reply(demoData(sid, body.subarray(off, off + DEMO_CHUNK)));
      }
    }
    reply(demoClose(sid, 0));
    this.demoStreams.delete(key);
  }
}

// ───────────────────────────── Worker 入口 ─────────────────────────────

function registryStub(env) {
  return env.REGISTRY.get(env.REGISTRY.idFromName('global'));
}

async function registryFetch(env, path, { method = 'POST', body } = {}) {
  return registryStub(env).fetch('https://registry' + path, {
    method,
    headers: { 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

function checkAdmin(request, env) {
  const want = env.ADMIN_KEY || '';
  if (!want) return { ok: false, status: 503, error: '服务端还没配置 ADMIN_KEY（管理口令）' };
  const given = request.headers.get('x-admin-key') || '';
  if (!given || !safeEqual(given, want)) return { ok: false, status: 401, error: '管理口令不对' };
  return { ok: true };
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const path = url.pathname;

    // ── WebSocket 入口：先过 Registry 的设备指纹校验，再进房间 ──
    if (path === '/ws') {
      const room = (url.searchParams.get('room') || '').trim();
      if (!ROOM_RE.test(room)) {
        return json({ error: '房间名只能是 1-32 位字母、数字、下划线或连字符', code: 'bad_room' }, 400);
      }
      const peerParam = (url.searchParams.get('peer') || '').trim();
      if (peerParam.toLowerCase() === 'demo') {
        return json({ error: '名字 demo 是内置测试地址，被占用了，换一个名字', code: 'reserved_name' }, 400);
      }
      if ((request.headers.get('Upgrade') || '').toLowerCase() !== 'websocket') {
        return json({ error: 'expected websocket upgrade' }, 426);
      }
      const fp = request.headers.get('x-yunti-fp') || '';
      const secret = request.headers.get('x-yunti-secret') || '';
      if (!fp || !secret) {
        return json({ error: '缺少设备凭证：先在终端运行 yunti apply 申请这台设备', code: 'no_identity' }, 403);
      }
      const vr = await registryFetch(env, '/verify', { body: { fingerprint: fp, secret, room } });
      const v = await vr.json();
      if (!v.ok) {
        return json({ error: v.message || '设备未获授权', code: v.code || 'denied', applicationId: v.id || null }, 403);
      }
      // 房间 id（sha256('yunti/v1\n房间\n口令')）优先由客户端本地算好放 x-yunti-roomtag，Worker 和 Cloudflare 都不看到原始口令
      let tag = request.headers.get('x-yunti-roomtag') || '';
      if (!/^[0-9a-f]{64}$/.test(tag)) {
        // 兼容旧写法：从 x-yunti-key（Base64URL 的 UTF-8）或 query 的 key 现算
        let key = '';
        const keyHdr = request.headers.get('x-yunti-key');
        if (keyHdr) {
          try {
            let b64 = keyHdr.replace(/-/g, '+').replace(/_/g, '/');
            b64 += '='.repeat((4 - (b64.length % 4)) % 4);
            const bin = atob(b64);
            const bytes = new Uint8Array(bin.length);
            for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
            key = TD.decode(bytes);
          } catch { key = ''; }
        } else {
          key = url.searchParams.get('key') || '';
        }
        tag = await roomKey(room, key);
      }
      const id = env.ROOM.idFromName(tag);
      return env.ROOM.get(id).fetch(request);
    }

    // ── 申请 / 状态（CLI 调用） ──
    if (path === '/api/apply' || path === '/api/status') {
      if (request.method !== 'POST') return json({ error: '请用 POST' }, 405);
      let body;
      try { body = await request.json(); } catch { return json({ error: 'JSON 解析失败' }, 400); }
      const res = await registryFetch(env, path === '/api/apply' ? '/apply' : '/status', { body });
      return new Response(res.body, { status: res.status, headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' } });
    }

    // ── 管理面板接口 ──
    if (path === '/api/admin/list') {
      const a = checkAdmin(request, env);
      if (!a.ok) return json({ error: a.error }, a.status);
      const res = await registryFetch(env, '/admin/list', { method: 'GET' });
      return new Response(res.body, { status: res.status, headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' } });
    }
    if (path === '/api/admin/broadcast') {
      const a = checkAdmin(request, env);
      if (!a.ok) return json({ error: a.error }, a.status);
      if (request.method !== 'POST') return json({ error: '请用 POST' }, 405);
      let body;
      try { body = await request.json(); } catch { return json({ error: 'JSON 解析失败' }, 400); }
      const tag = String(body.roomTag || '');
      if (!/^[0-9a-f]{64}$/.test(tag)) return json({ error: '房间标识不对' }, 400);
      let bytes;
      try { bytes = b64UrlToBytes(String(body.blob || '')); } catch { return json({ error: '广播内容解码失败' }, 400); }
      if (!bytes.length || bytes.length > 512 * 1024) return json({ error: '广播内容太大（最多 512KB）' }, 400);
      const res = await env.ROOM.get(env.ROOM.idFromName(tag)).fetch('https://room/admin-broadcast', {
        method: 'POST',
        headers: { 'content-type': 'application/octet-stream' },
        body: bytes,
      });
      const j = await res.json();
      if (!j.ok) return json(j, res.status);
      return json({ ok: true, count: j.count });
    }
    if (path === '/api/admin/decision' || path === '/api/admin/update' || path === '/api/admin/delete') {
      const a = checkAdmin(request, env);
      if (!a.ok) return json({ error: a.error }, a.status);
      if (request.method !== 'POST') return json({ error: '请用 POST' }, 405);
      let body;
      try { body = await request.json(); } catch { return json({ error: 'JSON 解析失败' }, 400); }
      const res = await registryFetch(env, path.replace('/api', ''), { body });
      return new Response(res.body, { status: res.status, headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' } });
    }

    if (path === '/api/health') {
      return json({ ok: true, name: 'yunti', version: VERSION, time: new Date().toISOString() });
    }

    if (path === '/admin' || path === '/admin/') return adminPage();
    if (path === '/' || path === '/index.html') return htmlPage();
    if (path === '/favicon.ico') return new Response(null, { status: 204 });
    return new Response(PAGE_HTML, {
      status: 404,
      headers: { 'content-type': 'text/html; charset=utf-8', 'x-content-type-options': 'nosniff' },
    });
  },
};
