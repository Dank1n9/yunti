import { dbg } from './util.js';

/** 带缓冲的 socket 读取器，用于 SOCKS5 / HTTP 代理握手阶段 */
export class SocketReader {
  constructor(socket) {
    this.socket = socket;
    this.buf = Buffer.alloc(0);
    this.ended = false;
    this.waiter = null;
    this.closed = false;
    this._onData = (d) => {
      this.buf = this.buf.length ? Buffer.concat([this.buf, d]) : d;
      this._wake();
    };
    this._onEnd = () => {
      this.ended = true;
      this._wake();
    };
    this._onClose = () => {
      this.ended = true;
      this.closed = true;
      this._wake();
    };
    socket.on('data', this._onData);
    socket.on('end', this._onEnd);
    socket.on('close', this._onClose);
  }

  _wake() {
    if (this.waiter) {
      const w = this.waiter;
      this.waiter = null;
      w();
    }
  }

  async read(n) {
    while (this.buf.length < n) {
      if (this.ended) return null;
      await new Promise((r) => { this.waiter = r; });
    }
    const out = this.buf.subarray(0, n);
    this.buf = this.buf.subarray(n);
    return out;
  }

  async readUntil(delimiter, limit = 65536) {
    while (true) {
      const i = this.buf.indexOf(delimiter);
      if (i >= 0) {
        const out = this.buf.subarray(0, i);
        this.buf = this.buf.subarray(i + delimiter.length);
        return out;
      }
      if (this.buf.length > limit) throw new Error('请求头过长');
      if (this.ended) return null;
      await new Promise((r) => { this.waiter = r; });
    }
  }

  /** 摘掉监听并返回还没消费的字节；之后由正常的流式读取接管 */
  detach() {
    this.socket.removeListener('data', this._onData);
    this.socket.removeListener('end', this._onEnd);
    this.socket.removeListener('close', this._onClose);
    const rest = this.buf;
    this.buf = Buffer.alloc(0);
    return rest;
  }
}

/**
 * 把一条 yunti Stream 和一个 TCP socket 对接起来。
 * - stream 'data'  → socket.write
 * - socket 读到的数据 → stream.sendData（for await 自带背压）
 * - stream 'end'（远端 FIN）→ socket.end()（半关闭）
 * - stream 'abort' 或 socket 出错 → 另一边 destroy
 * 返回 startPump：agent 侧要等 TCP connect 成功后再调用它开始读 socket。
 */
export function bridgeTcp(stream, socket, { autoStart = true } = {}) {
  let pumping = false;
  const startPump = () => {
    if (pumping) return;
    pumping = true;
    (async () => {
      try {
        // destroyOnReturn:false —— 读到 FIN 结束后不能把 socket 一起销毁，半关闭还要靠它继续写回包
        for await (const chunk of socket.iterator({ destroyOnReturn: false })) await stream.sendData(chunk);
        dbg('bridge: socket read end', stream.sid);
        if (!stream.closed) stream.finish();
      } catch {
        dbg('bridge: pump error', stream.sid);
        if (!stream.closed) stream.abort();
      }
    })();
  };

  stream.on('data', (chunk) => {
    dbg('bridge: stream→socket', stream.sid, chunk.length, 'destroyed=', socket.destroyed);
    if (socket.destroyed) return;
    try {
      socket.write(chunk);
    } catch {
      stream.abort();
      return;
    }
    // 对端发太快、本地应用读太慢：超过阈值就断开，避免内存无限涨
    if (socket.writableLength > 16 * 1024 * 1024) {
      stream.abort();
    }
  });
  stream.on('end', () => {
    dbg('bridge: stream end → socket.end()', stream.sid);
    try { socket.end(); } catch {}
  });
  stream.on('abort', () => {
    dbg('bridge: stream abort → socket.destroy()', stream.sid);
    try { socket.destroy(); } catch {}
  });
  socket.on('error', (e) => {
    dbg('bridge: socket error', stream.sid, e.message);
    if (!stream.closed) stream.abort();
  });
  socket.on('close', () => {
    dbg('bridge: socket close', stream.sid, 'errored=', socket.errored?.message || '', 'streamClosed=', stream.closed);
    if (stream.closed) return;
    if (socket.errored) stream.abort();
    else stream.finish();
  });

  if (autoStart) startPump();
  return startPump;
}

/** 客户端侧（本地 SOCKS/HTTP 进来的 socket）：把握手阶段剩余字节先发出去，再开始 pump */
export async function attachClientSocket(stream, socket, reader) {
  const leftover = reader.detach();
  const startPump = bridgeTcp(stream, socket, { autoStart: false });
  if (leftover.length) {
    try { await stream.sendData(leftover); } catch {}
  }
  startPump();
}
