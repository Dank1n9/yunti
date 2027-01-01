import ndc from 'node-datachannel';
import { EventEmitter } from 'node:events';
import { sleep } from './util.js';

const { PeerConnection } = ndc;
let seq = 0;

/**
 * 一条 P2P 链路：WebRTC PeerConnection + 一个可靠有序的 DataChannel。
 * 只负责传输二进制消息；[dst][src] 信封和 mux 帧由上层拼。
 */
export class P2PLink extends EventEmitter {
  /**
   * @param {object} opts
   * @param {'offerer'|'answerer'} opts.role
   * @param {number} opts.remoteId
   * @param {string[]} [opts.iceServers]
   * @param {(to:number, data:object)=>void} opts.sendSignal
   */
  constructor({ role, remoteId, iceServers = [], sendSignal }) {
    super();
    this.role = role;
    this.remoteId = remoteId;
    this.sendSignal = sendSignal;
    this.state = 'connecting';
    this.closed = false;
    this.dc = null;
    this.remoteDescSet = false;
    this.pendingCands = [];
    this.discTimer = null;
    this.selected = null;
    this.openedAt = 0;

    const label = `yunti-${process.pid.toString(36)}-${Date.now().toString(36)}-${++seq}`;
    this.pc = new PeerConnection(label, { iceServers });

    this.pc.onLocalDescription((sdp, type) => {
      this.sendSignal(this.remoteId, { yunti: 'rtc', kind: 'desc', sdpType: type, sdp });
    });
    this.pc.onLocalCandidate((cand, mid) => {
      this.sendSignal(this.remoteId, { yunti: 'rtc', kind: 'cand', mid, cand });
    });
    this.pc.onStateChange((s) => {
      if (this.closed) return;
      if (s === 'failed' || s === 'closed') {
        this.close();
      } else if (s === 'connected') {
        if (this.discTimer) { clearTimeout(this.discTimer); this.discTimer = null; }
      } else if (s === 'disconnected') {
        if (!this.discTimer) {
          this.discTimer = setTimeout(() => {
            this.discTimer = null;
            if (!this.closed && this.pc.state() !== 'connected') this.close();
          }, 5000);
        }
      }
    });
    this.pc.onDataChannel((dc) => this.attachDc(dc));

    if (role === 'offerer') {
      const dc = this.pc.createDataChannel('yunti', { ordered: true });
      this.attachDc(dc);
    }
  }

  attachDc(dc) {
    this.dc = dc;
    dc.onOpen(() => {
      if (this.closed) return;
      try { this.selected = this.pc.getSelectedCandidatePair(); } catch { this.selected = null; }
      this.state = 'open';
      this.openedAt = Date.now();
      this.emit('open');
    });
    dc.onClosed(() => this.close());
    dc.onError(() => {});
    dc.onMessage((msg) => {
      if (this.closed) return;
      let buf;
      if (Buffer.isBuffer(msg)) buf = msg;
      else if (msg instanceof ArrayBuffer) buf = Buffer.from(msg);
      else if (ArrayBuffer.isView(msg)) buf = Buffer.from(msg.buffer, msg.byteOffset, msg.byteLength);
      else buf = Buffer.from(msg);
      this.emit('message', buf);
    });
  }

  acceptOffer(sdp) {
    this.remoteDescSet = true;
    try {
      this.pc.setRemoteDescription(sdp, 'offer');
    } catch {
      this.close();
      return;
    }
    this.flushCands();
  }

  acceptAnswer(sdp) {
    this.remoteDescSet = true;
    try {
      this.pc.setRemoteDescription(sdp, 'answer');
    } catch {
      this.close();
      return;
    }
    this.flushCands();
  }

  addCandidate(cand, mid) {
    if (this.closed) return;
    if (!this.remoteDescSet) {
      this.pendingCands.push([cand, mid]);
      return;
    }
    try { this.pc.addRemoteCandidate(cand, mid); } catch {}
  }

  flushCands() {
    const list = this.pendingCands.splice(0);
    for (const [c, m] of list) {
      try { this.pc.addRemoteCandidate(c, m); } catch {}
    }
  }

  /** 发送一条二进制消息（含信封）。成功返回 true */
  send(buf) {
    if (this.closed || !this.dc || this.state !== 'open') return false;
    try { return this.dc.sendMessageBinary(buf); } catch { return false; }
  }

  async waitWritable() {
    while (!this.closed && this.dc && this.state === 'open') {
      let pending = 0;
      try { pending = this.dc.bufferedAmount(); } catch { break; }
      if (pending <= 4 * 1024 * 1024) break;
      await sleep(6);
    }
  }

  /** 例如 "srflx→srflx"、"host→srflx"；拿不到就返回 '' */
  candidateLabel() {
    const l = this.selected?.local?.type;
    const r = this.selected?.remote?.type;
    if (!l && !r) return '';
    return `${l || '?'}→${r || '?'}`;
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    this.state = 'closed';
    if (this.discTimer) {
      clearTimeout(this.discTimer);
      this.discTimer = null;
    }
    try { this.dc?.close(); } catch {}
    try { this.pc.close(); } catch {}
    this.emit('closed');
  }
}
