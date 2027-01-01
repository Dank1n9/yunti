import WebSocket from 'ws';
import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import { sleep } from './util.js';

const HIGH_WATER = 4 * 1024 * 1024;

/**
 * 房间连接：负责和 Cloudflare Durable Object 之间的 WebSocket
 *  - 文本：信令（hello / join / leave / signal）
 *  - 二进制：[dst:u8][src:u8][mux frame]  中继帧
 */
export class RoomClient extends EventEmitter {
  constructor({ server, room, key = '', name, autoReconnect = true, auth = null, quiet = false }) {
    super();
    this.server = server;
    this.room = room;
    this.key = key;
    this.name = name;
    this.autoReconnect = autoReconnect;
    this.auth = auth;
    this.quiet = quiet; // true：不向房间广播自己的上线 / 下线（发完广播就走的那种短连接用）
    this.ws = null;
    this.myId = 0;
    this.peers = new Map();
    this.closedByUser = false;
    this.reconnectAttempt = 0;
    this.reconnectTimer = null;
    this.pingTimer = null;
    this.connecting = null;
  }

  get connected() {
    return !!(this.ws && this.ws.readyState === 1 && this.myId > 0);
  }

  wsUrl() {
    const u = new URL(this.server);
    u.searchParams.set('room', this.room);
    u.searchParams.set('peer', this.name);
    if (this.quiet) u.searchParams.set('quiet', '1');
    // 房间口令不再放 query 里（避免进访问日志），改走请求头，Base64URL 编码以支持中文
    return u.toString();
  }

  connect() {
    if (this.connecting) return this.connecting;
    this.connecting = new Promise((resolve, reject) => {
      let settled = false;
      let ws;
      try {
        const headers = {};
        if (this.auth && this.auth.fingerprint && this.auth.secret) {
          headers['x-yunti-fp'] = this.auth.fingerprint;
          headers['x-yunti-secret'] = this.auth.secret;
        }
        // 房间 id = sha256('yunti/v1\n房间\n口令') 在本地算好，只把哈希给 Worker：Cloudflare 看不到原始口令
        headers['x-yunti-roomtag'] = crypto.createHash('sha256').update(`yunti/v1\n${this.room}\n${this.key || ''}`).digest('hex');
        ws = new WebSocket(this.wsUrl(), { handshakeTimeout: 10000, maxPayload: 8 * 1024 * 1024, headers });
      } catch (e) {
        reject(e);
        return;
      }
      ws.binaryType = 'nodebuffer';
      this.ws = ws;

      const failConnect = (err) => {
        if (!settled) {
          settled = true;
          reject(err);
        }
      };

      ws.on('unexpected-response', (_req, res) => {
        let raw = '';
        let finished = false;
        const finish = () => {
          if (finished) return;
          finished = true;
          let msg = `信令服务器返回 HTTP ${res.statusCode}`;
          let code = null;
          try {
            const j = JSON.parse(raw);
            if (j && j.error) msg = j.error;
            if (j && j.code) code = j.code;
          } catch {}
          const err = new Error(msg);
          err.status = res.statusCode;
          err.code = code;
          this.closedByUser = true; // 鉴权 / 授权类失败不重连
          try { ws.terminate(); } catch {}
          failConnect(err);
          this.emit('fatal', err);
        };
        try { res.setEncoding('utf8'); } catch {}
        res.on('data', (d) => { raw += d; if (raw.length > 16384) raw = raw.slice(0, 16384); });
        res.on('end', finish);
        res.on('close', finish);
        res.on('aborted', finish);
        res.on('error', finish);
      });
      ws.on('error', (err) => failConnect(err));

      ws.on('message', (data, isBinary) => {
        if (isBinary) {
          const buf = Buffer.isBuffer(data) ? data : Buffer.from(data);
          if (buf.length < 2) return;
          if (buf[0] === 255) { this.emit('broadcast', buf[1], buf.subarray(2)); return; } // 房间广播
          if (this.myId && buf[0] !== this.myId) return;
          this.emit('frame', buf[1], buf.subarray(2));
          return;
        }
        let m;
        try { m = JSON.parse(data.toString()); } catch { return; }

        if (m.type === 'hello') {
          this.myId = m.id;
          this.peers = new Map((m.peers || []).map((p) => [p.id, p]));
          this.reconnectAttempt = 0;
          this.startPing();
          const info = { id: m.id, name: m.name, peers: [...this.peers.values()] };
          if (!settled) {
            settled = true;
            resolve(info);
          }
          this.emit('ready', info);
          return;
        }
        this.handleMessage(m);
      });

      ws.on('close', () => {
        if (this.ws !== ws) return;
        const hadId = this.myId > 0;
        this.myId = 0;
        this.peers.clear();
        this.stopPing();
        failConnect(new Error('无法连接信令服务器'));
        if (hadId) {
          this.emit('down');
          if (!this.closedByUser && this.autoReconnect) this.scheduleReconnect();
        }
      });
    }).finally(() => {
      this.connecting = null;
    });
    return this.connecting;
  }

  handleMessage(m) {
    switch (m.type) {
      case 'join':
        if (m.peer) {
          this.peers.set(m.peer.id, m.peer);
          this.emit('peer-join', m.peer);
        }
        break;
      case 'leave': {
        const p = this.peers.get(m.id);
        this.peers.delete(m.id);
        this.emit('peer-leave', p || { id: m.id, name: '' });
        break;
      }
      case 'signal':
        this.emit('signal', m.from, m.data);
        break;
      case 'peers':
        this.peers = new Map((m.peers || []).map((p) => [p.id, p]));
        break;
      case 'signal-undelivered':
        this.emit('signal-undelivered', m.to);
        break;
      case 'broadcast-sent':
        this.emit('broadcast-sent', m.count || 0);
        break;
      case 'broadcast-error':
        this.emit('broadcast-error', m.error || '广播失败');
        break;
      default:
        break;
    }
  }

  startPing() {
    this.stopPing();
    this.pingTimer = setInterval(() => {
      try {
        if (this.ws && this.ws.readyState === 1) this.ws.send('ping');
      } catch {}
    }, 25000);
  }

  stopPing() {
    if (this.pingTimer) {
      clearInterval(this.pingTimer);
      this.pingTimer = null;
    }
  }

  scheduleReconnect() {
    if (this.reconnectTimer) return;
    const delay = Math.min(10000, 500 * Math.pow(2, this.reconnectAttempt++)) + Math.floor(Math.random() * 300);
    this.emit('reconnecting', delay);
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      if (!this.closedByUser) this.connect().catch(() => {});
    }, delay);
  }

  findPeerByName(name) {
    for (const p of this.peers.values()) if (p.name === name) return p;
    return null;
  }

  sendSignal(to, data) {
    if (!this.ws || this.ws.readyState !== 1) return false;
    try {
      this.ws.send(JSON.stringify({ type: 'signal', to, data }));
      return true;
    } catch {
      return false;
    }
  }

  /** 广播：二进制信封 [255][src] + blob，Worker 会转给房间里其他所有活跃连接 */
  sendBroadcast(blob) {
    if (!this.ws || this.ws.readyState !== 1 || !this.myId) return false;
    const out = Buffer.allocUnsafe(2 + blob.length);
    out[0] = 255;
    out[1] = this.myId;
    blob.copy(out, 2);
    try {
      this.ws.send(out);
      return true;
    } catch {
      return false;
    }
  }

  sendFrame(dst, frame) {
    if (!this.ws || this.ws.readyState !== 1 || !this.myId) return false;
    const buf = Buffer.allocUnsafe(2 + frame.length);
    buf[0] = dst & 0xff;
    buf[1] = this.myId & 0xff;
    frame.copy(buf, 2);
    try {
      this.ws.send(buf);
      return true;
    } catch {
      return false;
    }
  }

  async waitWritable() {
    while (this.ws && this.ws.readyState === 1 && this.ws.bufferedAmount > HIGH_WATER) {
      await sleep(8);
    }
  }

  close() {
    this.closedByUser = true;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    this.stopPing();
    try { this.ws?.close(); } catch {}
  }

  /** 立刻掐断连接、不等关闭握手（短命进程收尾用，避免为了等 close 帧卡住退出） */
  hardClose() {
    this.closedByUser = true;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    this.stopPing();
    try { this.ws?.terminate(); } catch {}
  }
}
