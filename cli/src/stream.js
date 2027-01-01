import { EventEmitter } from 'node:events';
import { encodeData, encodeClose, MAX_DATA } from './mux.js';
import { dbg } from './util.js';

/**
 * 一条多路复用流（对应一条 TCP 连接或一个 UDP 五元组）。
 * 生命周期：
 *   pending --OPEN_OK--> open
 *   pending --OPEN_ERR--> closed
 *   open/任意 --CLOSE--> closed
 * 事件：'data'(chunk) / 'end'(远端半关闭) / 'abort'(重置) / 'close'
 */
export class Stream extends EventEmitter {
  constructor(session, { sid, key, peerId, link, proto, target }) {
    super();
    this.session = session;
    this.sid = sid;
    this.key = key;
    this.peerId = peerId;
    this.link = link; // { kind:'p2p'|'relay', send(frame):boolean, waitWritable():Promise }
    this.proto = proto;
    this.target = target;
    this.state = 'pending';
    this.localClosed = false;
    this.remoteClosed = false;
    this.closed = false;
    this.openedAt = 0;
    this.bytesOut = 0;
    this.bytesIn = 0;
    this._openOk = null;
    this._openErr = null;
  }

  async sendData(chunk) {
    if (this.closed || this.localClosed) return;
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    for (let off = 0; off < buf.length; off += MAX_DATA) {
      await this.link.waitWritable();
      if (this.closed || this.localClosed) return;
      const piece = buf.subarray(off, off + MAX_DATA);
      const ok = this.link.send(encodeData(this.sid, piece));
      if (!ok) throw new Error('链路已断开');
      this.bytesOut += piece.length;
    }
  }

  /** 本地不会再发数据了（半关闭） */
  finish() {
    if (this.localClosed || this.closed) return;
    dbg('stream.finish', this.sid, 'remoteClosed=', this.remoteClosed);
    this.localClosed = true;
    this.link.send(encodeClose(this.sid, 0));
    if (this.remoteClosed) this.destroy();
  }

  /** 直接重置整条流 */
  abort() {
    if (this.closed) return;
    if (!this.localClosed) {
      this.localClosed = true;
      this.link.send(encodeClose(this.sid, 1));
    }
    this.destroy(true);
  }

  onOpenOk() {
    if (this.state !== 'pending') return;
    this.state = 'open';
    this.openedAt = Date.now();
    if (this._openOk) this._openOk();
  }

  onOpenErr(message) {
    if (this.closed) return;
    const err = new Error(message || '对端拒绝打开');
    this.state = 'closed';
    if (this._openErr) this._openErr(err);
    this.destroy();
  }

  onData(chunk) {
    if (this.closed) return;
    this.bytesIn += chunk.length;
    this.emit('data', chunk);
  }

  onRemoteClose(reason) {
    if (this.closed) return;
    dbg('stream.onRemoteClose', this.sid, 'reason=', reason, 'localClosed=', this.localClosed);
    this.remoteClosed = true;
    if (reason === 1) {
      this.localClosed = true;
      this.destroy(true);
      return;
    }
    this.emit('end');
    if (this.localClosed) this.destroy();
  }

  destroy(aborted = false) {
    if (this.closed) return;
    this.closed = true;
    this.state = 'closed';
    this.session.removeStream(this);
    if (aborted) this.emit('abort');
    this.emit('close');
  }
}
