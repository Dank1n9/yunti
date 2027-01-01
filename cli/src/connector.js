import { EventEmitter } from 'node:events';
import { RoomClient } from './signaling.js';
import { P2PLink } from './p2p.js';
import { Stream } from './stream.js';
import { F, PROTO, encodeOpen, encodePing, encodePong, decodeFrame } from './mux.js';
import { log, describeError, sleep } from './util.js';
import { openBroadcast } from './broadcast.js';

/**
 * 客户端侧（connect / forward 共用）：
 *  - 连信令、找目标 peer
 *  - 和目标建立 WebRTC P2P（offerer），失败或超时按 --p2p 模式回退中继
 *  - 管理多路复用流：openStream() 打开一条到 agent 的 TCP/UDP 流
 */
export class Connector extends EventEmitter {
  constructor(opts) {
    super();
    this.server = opts.server;
    this.room = opts.room;
    this.key = opts.key || '';
    this.name = opts.name;
    this.targetName = opts.targetName;
    // demo 是 Worker 内置的测试地址（模拟第二人），不需要真的有人在线，也不走 P2P
    this.isDemo = String(opts.targetName || '').trim().toLowerCase() === 'demo';
    this.p2pMode = opts.p2p || 'auto'; // auto | off | only
    this.p2pWait = opts.p2pWait ?? 2500;
    this.openTimeout = opts.openTimeout ?? 20000;
    this.iceServers = opts.iceServers || [];
    this.auth = opts.auth || null;

    this.roomClient = null;
    this.streams = new Map(); // sid → Stream
    this.nextSid = 1;
    this.targetId = null;
    this.rtc = null;
    this.rtcTimer = null;
    this.retryTimer = null;
    this.retryCount = 0;
    this.pingTimer = null;
    this.pingSeq = 1;
    this.pingSent = new Map();
    this.rttMs = null; // P2P 往返延迟（旧字段，仍保留）
    this.rttP2p = null;
    this.rttRelay = null;
    this.latTimer = null;
    this.waiters = new Set();
    this.closed = false;
  }

  async start() {
    const rc = new RoomClient({ server: this.server, room: this.room, key: this.key, name: this.name, auth: this.auth });
    this.roomClient = rc;
    rc.on('ready', (info) => this.onReady(info));
    rc.on('down', () => this.onDown());
    rc.on('reconnecting', (ms) => log(`信令断开，${(ms / 1000).toFixed(1)} 秒后重连…`));
    rc.on('peer-join', (p) => this.onPeerJoin(p));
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
    // 首次连上之后的鉴权失败（比如用着用着被管理员撤销了）打一行日志
    rc.on('fatal', (e) => log(`✗ ${describeError(e)}`));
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
    this.resetPeerState();
    log(`已连上信令 · 房间「${this.room}」· 本端「${info.name}」(id ${info.id})`);
    this.refreshTarget();
    this.startLatencyTimer();
  }

  onDown() {
    log('信令连接断开');
    this.resetPeerState();
  }

  resetPeerState() {
    this.closeRtc();
    this.abortAll();
    this.targetId = null;
    this.rttP2p = null;
    this.rttRelay = null;
    this.rttMs = null;
  }

  // 延迟监测：每 3 秒给对端打一条中继 PING，并把当前测到的 P2P / 中继延迟打一行日志（GUI 会解析这行显示在顶部）
  startLatencyTimer() {
    if (this.latTimer) return;
    const tick = () => {
      const rc = this.roomClient;
      if (rc && rc.connected && this.targetId !== null && (this.isDemo || this.targetOnline())) {
        const seq = this.pingSeq++;
        if (this.pingSeq > 1e9) this.pingSeq = 1;
        this.pingSent.set(seq, Date.now());
        if (this.pingSent.size > 48) {
          const oldest = this.pingSent.keys().next().value;
          this.pingSent.delete(oldest);
        }
        rc.sendFrame(this.targetId, encodePing(seq));
      }
      this.reportLatency();
    };
    tick();
    this.latTimer = setInterval(tick, 3000);
  }

  reportLatency() {
    const parts = [];
    if (this.rttP2p != null) parts.push(`P2P ${Math.round(this.rttP2p)}ms`);
    if (this.rttRelay != null) parts.push(`中继 ${Math.round(this.rttRelay)}ms`);
    if (parts.length) log(`[延迟] ${parts.join(' · ')}`);
  }

  refreshTarget() {
    if (this.isDemo) {
      this.targetId = 0;
      log('目标「demo」是内置测试地址（模拟第二人），直接走 Cloudflare 中继');
      this.emit('target', { id: 0, name: 'demo' });
      return;
    }
    const p = this.roomClient.findPeerByName(this.targetName);
    if (!p) {
      this.targetId = null;
      log(`目标「${this.targetName}」不在线，等它上线…`);
      return;
    }
    if (this.targetId !== p.id || !this.rtc) {
      this.targetId = p.id;
      log(`目标「${this.targetName}」在线（id ${p.id}）${this.p2pMode === 'off' ? '' : '，尝试 P2P…'}`);
      this.startP2P();
      this.emit('target', p);
    }
  }

  onPeerJoin(p) {
    if (this.isDemo) return;
    if (p.name !== this.targetName) return;
    if (this.targetId === p.id) return;
    log(`目标「${this.targetName}」上线（id ${p.id}）`);
    this.closeRtc();
    this.abortAll();
    this.targetId = p.id;
    this.retryCount = 0;
    this.startP2P();
    this.emit('target', p);
  }

  onPeerLeave(p) {
    if (this.isDemo) return;
    if (p.id !== this.targetId) return;
    const still = this.roomClient.findPeerByName(this.targetName);
    if (still) {
      // 同名的新连接已经在了
      this.closeRtc();
      this.abortAll();
      this.targetId = still.id;
      this.startP2P();
      return;
    }
    log(`目标「${this.targetName}」下线`);
    this.targetId = null;
    this.closeRtc();
    this.abortAll();
    this.emit('target', null);
  }

  onSignal(from, data) {
    if (!data || data.yunti !== 'rtc' || !from) return;
    const rtc = this.rtc;
    if (!rtc || from.id !== rtc.remoteId) return;
    if (data.kind === 'desc') {
      if (data.sdpType === 'answer') rtc.acceptAnswer(data.sdp);
      return;
    }
    if (data.kind === 'cand') {
      rtc.addCandidate(data.cand, data.mid);
    }
  }

  // ── P2P ─────────────────────────────────────────────

  startP2P() {
    if (this.isDemo) return;
    if (this.closed || this.p2pMode === 'off' || !this.targetId) return;
    if (process.env.YUNTI_TEST_NO_P2P) return; // 测试用：模拟 P2P 打不通
    if (!this.roomClient || !this.roomClient.connected) return;
    if (this.rtc) return;

    const remoteId = this.targetId;
    const rtc = new P2PLink({
      role: 'offerer',
      remoteId,
      iceServers: this.iceServers,
      sendSignal: (to, data) => this.roomClient.sendSignal(to, data),
    });
    this.rtc = rtc;

    rtc.on('open', () => this.onP2POpen(rtc));
    rtc.on('closed', () => this.onP2PClosed(rtc));
    rtc.on('message', (buf) => {
      if (buf.length < 2) return;
      if (!this.roomClient || buf[0] !== this.roomClient.myId) return;
      if (buf[1] !== rtc.remoteId) return;
      this.onEnvelope(this.p2pLink(rtc), buf[1], buf.subarray(2));
    });

    this.rtcTimer = setTimeout(() => {
      if (this.rtc === rtc && rtc.state !== 'open') {
        rtc.close();
      }
    }, 9000);
  }

  onP2POpen(rtc) {
    if (this.rtc !== rtc) return;
    if (this.rtcTimer) {
      clearTimeout(this.rtcTimer);
      this.rtcTimer = null;
    }
    this.retryCount = 0;
    const cand = rtc.candidateLabel();
    log(`P2P 已连通${cand ? `（${cand}）` : ''}`);
    this.startPing(rtc);
    for (const w of [...this.waiters]) w(true);
    this.emit('p2p', true);
  }

  onP2PClosed(rtc) {
    if (this.rtc !== rtc) return;
    const wasOpen = rtc.state === 'open' || rtc.openedAt > 0;
    this.rtc = null;
    if (this.rtcTimer) {
      clearTimeout(this.rtcTimer);
      this.rtcTimer = null;
    }
    this.stopPing();
    this.rttMs = null;
    this.rttP2p = null;
    this.abortAll('p2p');
    if (wasOpen) log('P2P 断开，新连接改走中继');
    else if (this.retryCount === 0) log('P2P 没连上，先走中继（之后自动再试）');
    this.emit('p2p', false);
    this.scheduleP2PRetry();
  }

  scheduleP2PRetry() {
    if (this.closed || this.p2pMode === 'off' || !this.targetId) return;
    if (this.retryTimer) return;
    const delays = [2000, 5000, 15000, 30000, 60000];
    const delay = delays[Math.min(this.retryCount++, delays.length - 1)];
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      if (!this.closed && this.targetId && !this.rtc) this.startP2P();
    }, delay);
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
    this.stopPing();
    this.rttP2p = null;
    this.rttMs = null;
    const link = this.p2pLink(rtc);
    const send = () => {
      if (this.rtc !== rtc || rtc.state !== 'open') return;
      const seq = this.pingSeq++;
      this.pingSent.set(seq, Date.now());
      if (this.pingSent.size > 16) {
        const oldest = this.pingSent.keys().next().value;
        this.pingSent.delete(oldest);
      }
      link.send(encodePing(seq));
    };
    send();
    this.pingTimer = setInterval(send, 5000);
  }

  stopPing() {
    if (this.pingTimer) {
      clearInterval(this.pingTimer);
      this.pingTimer = null;
    }
  }

  closeRtc() {
    if (this.rtcTimer) {
      clearTimeout(this.rtcTimer);
      this.rtcTimer = null;
    }
    if (this.retryTimer) {
      clearTimeout(this.retryTimer);
      this.retryTimer = null;
    }
    this.stopPing();
    const rtc = this.rtc;
    this.rtc = null;
    if (rtc) {
      try { rtc.close(); } catch {}
    }
  }

  // ── 帧收发 ───────────────────────────────────────────

  onEnvelope(link, src, frame) {
    const f = decodeFrame(frame);
    if (!f) return;
    switch (f.type) {
      case F.DATA: {
        const s = this.streams.get(f.sid);
        if (s) s.onData(f.payload);
        break;
      }
      case F.CLOSE: {
        const s = this.streams.get(f.sid);
        if (s) s.onRemoteClose(f.reason);
        break;
      }
      case F.OPEN_OK: {
        const s = this.streams.get(f.sid);
        if (s) s.onOpenOk();
        break;
      }
      case F.OPEN_ERR: {
        const s = this.streams.get(f.sid);
        if (s) s.onOpenErr(f.message);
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
          if (link.kind === 'p2p') {
            this.rttP2p = ms;
            this.rttMs = ms;
          } else {
            this.rttRelay = ms;
          }
        }
        break;
      }
      default:
        break;
    }
  }

  // ── 选路 & 开流 ──────────────────────────────────────

  waitP2P(ms) {
    if (this.rtc && this.rtc.state === 'open') return Promise.resolve(true);
    if (this.p2pMode === 'off' || !this.targetId) return Promise.resolve(false);
    if (!this.rtc) this.startP2P();
    if (ms <= 0) return Promise.resolve(false);
    return new Promise((resolve) => {
      const done = (ok) => {
        clearTimeout(t);
        this.waiters.delete(done);
        resolve(ok);
      };
      const t = setTimeout(() => {
        this.waiters.delete(done);
        resolve(!!(this.rtc && this.rtc.state === 'open'));
      }, ms);
      this.waiters.add(done);
    });
  }

  targetOnline() {
    if (this.isDemo) return !!(this.roomClient && this.roomClient.connected);
    return !!(this.roomClient && this.roomClient.connected && this.targetId && this.roomClient.peers.has(this.targetId));
  }

  async pickLink() {
    if (this.closed) throw new Error('已关闭');
    if (!this.roomClient || !this.roomClient.connected) throw new Error('信令未连接');
    if (this.isDemo) return this.relayLink(0);
    if (!this.targetId) throw new Error(`目标「${this.targetName}」不在线`);

    if (this.p2pMode === 'off') {
      if (!this.targetOnline()) throw new Error(`目标「${this.targetName}」已下线`);
      return this.relayLink(this.targetId);
    }

    if (this.rtc && this.rtc.state === 'open') return this.p2pLink(this.rtc);

    if (!this.rtc) this.startP2P();
    const waitMs = this.p2pMode === 'only' ? Math.max(this.p2pWait, 9000) : this.p2pWait;
    await this.waitP2P(waitMs);

    if (this.rtc && this.rtc.state === 'open') return this.p2pLink(this.rtc);
    if (this.p2pMode === 'only') throw new Error('P2P 没有连上（--p2p only）');
    if (!this.targetOnline()) throw new Error(`目标「${this.targetName}」已下线`);
    return this.relayLink(this.targetId);
  }

  /**
   * 向 agent 打开一条流。resolve 时对端已接受（TCP 已 connect / UDP 已就绪）。
   * @param {{proto?: number, target: string, timeout?: number}} opts
   */
  async openStream({ proto = PROTO.TCP, target, timeout }) {
    const link = await this.pickLink();
    const sid = this.nextSid++;
    if (this.nextSid > 0xfffffffe) this.nextSid = 1;

    const s = new Stream(this, { sid, key: sid, peerId: link.dstId, link, proto, target });
    this.streams.set(sid, s);

    const waitOpen = new Promise((resolve, reject) => {
      const t = setTimeout(() => {
        s._openOk = null;
        s._openErr = null;
        reject(new Error('打开隧道超时'));
        try { s.abort(); } catch {}
      }, timeout || this.openTimeout);
      s._openOk = () => {
        clearTimeout(t);
        resolve();
      };
      s._openErr = (e) => {
        clearTimeout(t);
        reject(e);
      };
    });

    const ok = link.send(encodeOpen(sid, proto, target));
    if (!ok) {
      s.destroy();
      throw new Error('发送 OPEN 失败（链路已断开）');
    }
    await waitOpen;
    return s;
  }

  removeStream(stream) {
    this.streams.delete(stream.sid);
  }

  /** 只中断某一种链路上的流（p2p 断开时用）；不传 kind 则全部中断 */
  abortAll(onlyKind = null) {
    for (const s of [...this.streams.values()]) {
      if (onlyKind && s.link.kind !== onlyKind) continue;
      try { s.abort(); } catch {}
    }
  }

  status() {
    return {
      online: !!(this.roomClient && this.roomClient.connected),
      targetOnline: this.targetOnline(),
      p2p: this.rtc ? this.rtc.state : 'none',
      rtt: this.rttMs,
      candidate: this.rtc?.candidateLabel?.() || '',
      streams: this.streams.size,
    };
  }

  stop() {
    this.closed = true;
    if (this.latTimer) {
      clearInterval(this.latTimer);
      this.latTimer = null;
    }
    this.closeRtc();
    this.abortAll();
    if (this.roomClient) this.roomClient.close();
  }
}
