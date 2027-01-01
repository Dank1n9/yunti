import net from 'node:net';
import dgram from 'node:dgram';
import dns from 'node:dns';
import { EventEmitter } from 'node:events';
import { RoomClient } from './signaling.js';
import { P2PLink } from './p2p.js';
import { Stream } from './stream.js';
import { createPolicy } from './policy.js';
import { bridgeTcp } from './bridge.js';
import { F, PROTO, encodeOpenOk, encodeOpenErr, encodePing, encodePong, decodeFrame } from './mux.js';
import { log, warn, describeError, parseTarget, fmtTarget, dbg, sleep } from './util.js';
import { openBroadcast } from './broadcast.js';

/**
 * agent：跑在没有公网 IP 的内网主机上，连上 Cloudflare 信令/中继。
 *  - 接受对端通过中继或 P2P（WebRTC answerer）发来的 OPEN
 *  - 按访问策略检查目标
 *  - 替对端连接 TCP / 发 UDP，把数据桥回去
 */
export class Agent extends EventEmitter {
  constructor(opts) {
    super();
    this.server = opts.server;
    this.room = opts.room;
    this.key = opts.key || '';
    this.name = opts.name;
    this.iceServers = opts.iceServers || [];
    this.auth = opts.auth || null;
    this.policy = createPolicy(opts.policy || {});
    this.roomClient = null;
    this.streams = new Map(); // `${peerId}:${sid}` → Stream
    this.peersRtc = new Map(); // peerId → P2PLink
    this.pendingCands = new Map(); // peerId → [{cand, mid, at}]
    this.pingSeq = 1;
    this.pingSent = new Map();
    this.rttP2p = null;
    this.rttRelay = null;
    this.latTimer = null;
    this.closed = false;
  }

  async start() {
    const rc = new RoomClient({ server: this.server, room: this.room, key: this.key, name: this.name, auth: this.auth });
    this.roomClient = rc;
    rc.on('ready', (info) => this.onReady(info));
    rc.on('down', () => this.onDown());
    rc.on('reconnecting', (ms) => log(`信令断开，${(ms / 1000).toFixed(1)} 秒后重连…`));
    rc.on('peer-join', (p) => log(`对端上线：${p.name}（id ${p.id}）`));
    rc.on('peer-leave', (p) => this.onPeerLeave(p));
    rc.on('signal', (from, data) => this.onSignal(from, data));
    rc.on('frame', (src, frame) => this.onEnvelope(this.relayLink(src), src, frame));
    rc.on('broadcast', (fromId, blob) => this.onBroadcast(fromId, blob));
    for (let attempt = 1; ; attempt++) {
      try { await rc.connect(); break; } catch (e) {
        if (e.status === 400 || e.status === 403 || attempt >= 3) throw e;
        log(`连不上信令，${attempt} 秒后重试（${describeError(e)}）`);
        await sleep(700 * attempt);
      }
    }
    rc.on('fatal', (e) => log(`✗ ${describeError(e)}`));
    this.startLatencyTimer();
  }

  // 延迟监测：每 3 秒经中继给房间里的对端打 PING，并输出 [延迟] 行（GUI 顶部显示）；P2P 延迟由 startPing 测
  startLatencyTimer() {
    if (this.latTimer) return;
    const tick = () => {
      const rc = this.roomClient;
      if (rc && rc.connected && rc.peers && rc.peers.size) {
        let n = 0;
        for (const p of rc.peers.values()) {
          if (n++ >= 3) break;
          const seq = this.pingSeq++;
          if (this.pingSeq > 1e9) this.pingSeq = 1;
          this.pingSent.set(seq, Date.now());
          rc.sendFrame(p.id, encodePing(seq));
        }
        if (this.pingSent.size > 64) {
          const oldest = this.pingSent.keys().next().value;
          this.pingSent.delete(oldest);
        }
      } else {
        this.rttRelay = null;
      }
      const parts = [];
      if (this.rttP2p != null) parts.push(`P2P ${Math.round(this.rttP2p)}ms`);
      if (this.rttRelay != null) parts.push(`中继 ${Math.round(this.rttRelay)}ms`);
      if (parts.length) log(`[延迟] ${parts.join(' · ')}`);
    };
    tick();
    this.latTimer = setInterval(tick, 3000);
  }

  onBroadcast(fromId, blob) {
    try {
      const b = openBroadcast({ room: this.room, key: this.key, blob });
      log(`【广播】${b.from || '匿名'}：${b.text.replace(/\n/g, '\n          ')}`);
    } catch {
      log(`【广播】收到一条解不开的广播（发送者 id ${fromId}，房间口令对不上？）`);
    }
  }

  // ── 信令事件 ──────────────────────────────────────────

  onReady(info) {
    this.resetSessions();
    log(`云梯 agent 已上线 · 房间「${this.room}」· 名字「${info.name}」(id ${info.id})`);
    log(`放行策略：${this.policy.describe()}`);
  }

  onDown() {
    log('信令连接断开');
    this.resetSessions();
  }

  resetSessions() {
    this.abortAll();
    for (const id of [...this.peersRtc.keys()]) this.closeRtc(id);
    this.pendingCands.clear();
    this.rttP2p = null;
    this.rttRelay = null;
    this.pingSent.clear();
  }

  onPeerLeave(p) {
    log(`对端下线：${p.name || 'id ' + p.id}`);
    this.pendingCands.delete(p.id);
    this.closeRtc(p.id);
    this.abortPeerStreams(p.id);
  }

  // ── 信号 / WebRTC ────────────────────────────────────

  onSignal(from, data) {
    if (!from || !data || data.yunti !== 'rtc') return;
    if (data.kind === 'desc' && data.sdpType === 'offer') {
      this.closeRtc(from.id);
      let rtc;
      try {
        rtc = new P2PLink({
          role: 'answerer',
          remoteId: from.id,
          iceServers: this.iceServers,
          sendSignal: (to, d) => this.roomClient.sendSignal(to, d),
        });
      } catch (e) {
        warn('创建 WebRTC 连接失败：', describeError(e));
        return;
      }
      this.peersRtc.set(from.id, rtc);
      rtc.on('open', () => {
        log(`P2P 直连已建立 ← ${from.name || 'id ' + from.id}`);
        this.startPing(rtc);
      });
      rtc.on('closed', () => {
        if (this.peersRtc.get(from.id) === rtc) {
          this.peersRtc.delete(from.id);
          this.abortPeerStreams(from.id, 'p2p');
          this.rttP2p = null;
        }
      });
      rtc.on('message', (buf) => this.onP2PEnvelope(rtc, buf));
      rtc.acceptOffer(data.sdp);
      const buffered = this.pendingCands.get(from.id) || [];
      this.pendingCands.delete(from.id);
      const now = Date.now();
      for (const c of buffered) if (now - c.at < 15000) rtc.addCandidate(c.cand, c.mid);
      return;
    }
    if (data.kind === 'cand') {
      const rtc = this.peersRtc.get(from.id);
      if (rtc) {
        rtc.addCandidate(data.cand, data.mid);
      } else {
        const list = this.pendingCands.get(from.id) || [];
        list.push({ cand: data.cand, mid: data.mid, at: Date.now() });
        if (list.length > 64) list.shift();
        this.pendingCands.set(from.id, list);
      }
    }
  }

  onP2PEnvelope(rtc, buf) {
    if (buf.length < 2 || !this.roomClient) return;
    if (buf[0] !== this.roomClient.myId) return;
    const src = buf[1];
    if (src !== rtc.remoteId) return;
    this.onEnvelope(this.p2pLink(rtc), src, buf.subarray(2));
  }

  p2pLink(rtc) {
    if (!rtc._yuntiLink) {
      rtc._yuntiLink = {
        kind: 'p2p',
        dstId: rtc.remoteId,
        send: (frame) => {
          const rc = this.roomClient;
          if (!rc || rtc.state !== 'open') return false;
          const env = Buffer.allocUnsafe(2 + frame.length);
          env[0] = rtc.remoteId & 0xff;
          env[1] = rc.myId & 0xff;
          frame.copy(env, 2);
          return rtc.send(env);
        },
        waitWritable: () => rtc.waitWritable(),
      };
    }
    return rtc._yuntiLink;
  }

  relayLink(dstId) {
    return {
      kind: 'relay',
      dstId,
      send: (frame) => (this.roomClient ? this.roomClient.sendFrame(dstId, frame) : false),
      waitWritable: () => (this.roomClient ? this.roomClient.waitWritable() : Promise.resolve()),
    };
  }

  startPing(rtc) {
    const link = this.p2pLink(rtc);
    const send = () => {
      if (rtc.closed || rtc.state !== 'open') return;
      const seq = this.pingSeq++;
      if (this.pingSeq > 1e9) this.pingSeq = 1;
      this.pingSent.set(seq, Date.now());
      if (this.pingSent.size > 64) {
        const oldest = this.pingSent.keys().next().value;
        this.pingSent.delete(oldest);
      }
      try { link.send(encodePing(seq)); } catch {}
    };
    send();
    const timer = setInterval(send, 5000);
    rtc.on('closed', () => clearInterval(timer));
  }

  closeRtc(peerId) {
    const rtc = this.peersRtc.get(peerId);
    if (!rtc) return;
    this.peersRtc.delete(peerId);
    try { rtc.close(); } catch {}
  }

  // ── mux 帧 ──────────────────────────────────────────

  onEnvelope(link, src, frame) {
    const f = decodeFrame(frame);
    if (!f) return;
    switch (f.type) {
      case F.OPEN:
        this.handleOpen(link, src, f);
        break;
      case F.DATA: {
        const s = this.streams.get(`${src}:${f.sid}`);
        if (s) s.onData(f.payload);
        break;
      }
      case F.CLOSE: {
        const s = this.streams.get(`${src}:${f.sid}`);
        if (s) s.onRemoteClose(f.reason);
        break;
      }
      case F.PING:
        link.send(encodePong(f.sid));
        break;
      case F.PONG: {
        const sent = this.pingSent.get(f.sid);
        if (sent !== undefined) {
          const ms = Date.now() - sent;
          this.pingSent.delete(f.sid);
          if (link.kind === 'p2p') this.rttP2p = ms;
          else this.rttRelay = ms;
        }
        break;
      }
      default:
        break;
    }
  }

  async handleOpen(link, src, f) {
    const key = `${src}:${f.sid}`;
    if (this.streams.has(key)) {
      link.send(encodeOpenErr(f.sid, '重复的流 id'));
      return;
    }
    if (f.proto !== PROTO.TCP && f.proto !== PROTO.UDP) {
      link.send(encodeOpenErr(f.sid, '不支持的协议'));
      return;
    }
    let target;
    try {
      target = parseTarget(f.target);
    } catch (e) {
      link.send(encodeOpenErr(f.sid, describeError(e)));
      return;
    }

    const verdict = await this.policy.check(target.host, target.port);
    if (!verdict.ok) {
      link.send(encodeOpenErr(f.sid, verdict.reason));
      log(`拒绝 ${src} → ${f.target}：${verdict.reason}`);
      return;
    }
    if (this.streams.has(key)) {
      link.send(encodeOpenErr(f.sid, '重复的流 id'));
      return;
    }

    const stream = new Stream(this, { sid: f.sid, key, peerId: src, link, proto: f.proto, target: f.target });
    this.streams.set(key, stream);

    if (f.proto === PROTO.TCP) this.openTcp(stream, link, f.sid, target);
    else this.openUdp(stream, link, f.sid, target);
  }

  openTcp(stream, link, sid, { host, port }) {
    const socket = net.connect({ host, port, allowHalfOpen: true });
    socket.setNoDelay(true);
    let connected = false;

    const dialTimer = setTimeout(() => {
      if (connected || stream.closed) return;
      try { socket.destroy(); } catch {}
      link.send(encodeOpenErr(sid, '连接超时（15 秒）'));
      stream.destroy();
    }, 15000);

    // 还在拨号时客户端就发了 CLOSE
    const onPreAbort = () => {
      if (connected) return;
      clearTimeout(dialTimer);
      try { socket.destroy(); } catch {}
    };
    stream.once('abort', onPreAbort);

    socket.once('error', (e) => {
      clearTimeout(dialTimer);
      if (connected) return; // 连上之后由 bridgeTcp 的 error 监听处理
      link.send(encodeOpenErr(sid, describeError(e)));
      stream.destroy();
    });

    socket.once('connect', () => {
      if (stream.closed) {
        try { socket.destroy(); } catch {}
        return;
      }
      connected = true;
      clearTimeout(dialTimer);
      stream.removeListener('abort', onPreAbort);
      link.send(encodeOpenOk(sid));
      stream.onOpenOk();
      bridgeTcp(stream, socket);
      log(`[${link.kind}] 打开 ${stream.target}（← id ${stream.peerId}）`);
    });
  }

  async openUdp(stream, link, sid, { host, port }) {
    let resolved;
    try {
      resolved = await dns.promises.lookup(host, { verbatim: true });
    } catch (e) {
      link.send(encodeOpenErr(sid, describeError(e)));
      stream.destroy();
      return;
    }
    if (stream.closed) return;

    const family = resolved.family === 6 ? 'udp6' : 'udp4';
    let sock;
    try {
      sock = dgram.createSocket(family);
    } catch (e) {
      link.send(encodeOpenErr(sid, describeError(e)));
      stream.destroy();
      return;
    }

    let opened = false;
    let lastActivity = Date.now();
    const touch = () => { lastActivity = Date.now(); };

    sock.on('error', (e) => {
      if (!opened) {
        link.send(encodeOpenErr(sid, describeError(e)));
        stream.destroy();
      } else {
        stream.abort();
      }
      try { sock.close(); } catch {}
    });
    sock.on('message', (msg, rinfo) => {
      dbg('agent udp message', msg.length, rinfo.address, rinfo.port);
      if (!opened || stream.closed) return;
      if (rinfo.port !== port) return; // 只收目标端口回来的包
      touch();
      stream.sendData(msg).catch(() => {});
    });

    const send = (chunk) => {
      dbg('agent udp send', chunk.length, resolved.address, port);
      if (stream.closed) return;
      touch();
      try {
        sock.send(chunk, port, resolved.address, (err) => { if (err) dbg('agent udp send cb err', err.message); if (err && !stream.closed) stream.abort(); });
      } catch {
        stream.abort();
      }
    };

    // 先把本地 UDP 端口绑起来，绑成功再回 OPEN_OK
    try {
      await new Promise((resolve, reject) => {
        const onErr = (e) => reject(e);
        sock.once('error', onErr);
        sock.bind(0, () => {
          sock.removeListener('error', onErr);
          resolve();
        });
      });
    } catch (e) {
      link.send(encodeOpenErr(sid, describeError(e)));
      stream.destroy();
      try { sock.close(); } catch {}
      return;
    }
    if (stream.closed) {
      try { sock.close(); } catch {}
      return;
    }

    stream.on('data', send);
    stream.on('end', () => {
      try { sock.close(); } catch {}
      stream.finish();
    });
    stream.on('abort', () => { try { sock.close(); } catch {} });
    stream.on('close', () => { try { sock.close(); } catch {} });

    const idle = setInterval(() => {
      if (stream.closed) {
        clearInterval(idle);
        return;
      }
      if (Date.now() - lastActivity > 60000) stream.abort();
    }, 5000);
    stream.on('close', () => clearInterval(idle));

    opened = true;
    touch();
    link.send(encodeOpenOk(sid));
    stream.onOpenOk();
    log(`[${link.kind}] 打开 UDP ${stream.target}（← id ${stream.peerId}）`);
  }

  // ── 清理 ─────────────────────────────────────────────

  removeStream(stream) {
    this.streams.delete(stream.key);
  }

  abortPeerStreams(peerId, onlyKind = null) {
    for (const s of [...this.streams.values()]) {
      if (s.peerId !== peerId) continue;
      if (onlyKind && s.link.kind !== onlyKind) continue;
      try { s.abort(); } catch {}
    }
  }

  abortAll() {
    for (const s of [...this.streams.values()]) {
      try { s.abort(); } catch {}
    }
  }

  stop() {
    this.closed = true;
    if (this.latTimer) {
      clearInterval(this.latTimer);
      this.latTimer = null;
    }
    this.resetSessions();
    if (this.roomClient) this.roomClient.close();
  }
}
