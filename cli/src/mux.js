// 复用在 P2P DataChannel 和 Cloudflare 中继上的多路复用帧格式
// 所有帧：[type:u8][sid:u32 BE][...payload]
//
//  OPEN      [1][sid][proto:u8][tlen:u16][target utf8]   proto: 1=TCP 2=UDP
//  DATA      [2][sid][payload]
//  CLOSE     [3][sid][reason:u8]                          reason: 0=半关闭(FIN) 1=重置
//  OPEN_OK   [4][sid]
//  OPEN_ERR  [5][sid][message utf8]
//  PING      [6][seq u32]
//  PONG      [7][seq u32]

export const F = { OPEN: 1, DATA: 2, CLOSE: 3, OPEN_OK: 4, OPEN_ERR: 5, PING: 6, PONG: 7 };
export const PROTO = { TCP: 1, UDP: 2 };

/** 单帧 DATA 的最大载荷字节数 */
export const MAX_DATA = 16 * 1024;

export function encodeOpen(sid, proto, target) {
  const tb = Buffer.from(target, 'utf8');
  const b = Buffer.allocUnsafe(8 + tb.length);
  b[0] = F.OPEN;
  b.writeUInt32BE(sid, 1);
  b[5] = proto;
  b.writeUInt16BE(tb.length, 6);
  tb.copy(b, 8);
  return b;
}

export function encodeData(sid, chunk) {
  const b = Buffer.allocUnsafe(5 + chunk.length);
  b[0] = F.DATA;
  b.writeUInt32BE(sid, 1);
  chunk.copy(b, 5);
  return b;
}

export function encodeClose(sid, reason = 0) {
  const b = Buffer.allocUnsafe(6);
  b[0] = F.CLOSE;
  b.writeUInt32BE(sid, 1);
  b[5] = reason & 0xff;
  return b;
}

export function encodeOpenOk(sid) {
  const b = Buffer.allocUnsafe(5);
  b[0] = F.OPEN_OK;
  b.writeUInt32BE(sid, 1);
  return b;
}

export function encodeOpenErr(sid, message) {
  const mb = Buffer.from(String(message || 'open failed'), 'utf8').subarray(0, 400);
  const b = Buffer.allocUnsafe(5 + mb.length);
  b[0] = F.OPEN_ERR;
  b.writeUInt32BE(sid, 1);
  mb.copy(b, 5);
  return b;
}

export function encodePing(seq) {
  const b = Buffer.allocUnsafe(5);
  b[0] = F.PING;
  b.writeUInt32BE(seq >>> 0, 1);
  return b;
}

export function encodePong(seq) {
  const b = Buffer.allocUnsafe(5);
  b[0] = F.PONG;
  b.writeUInt32BE(seq >>> 0, 1);
  return b;
}

export function decodeFrame(buf) {
  if (!buf || buf.length < 5) return null;
  const type = buf[0];
  const sid = buf.readUInt32BE(1);
  switch (type) {
    case F.OPEN: {
      if (buf.length < 8) return null;
      const proto = buf[5];
      const len = buf.readUInt16BE(6);
      if (buf.length < 8 + len) return null;
      return { type, sid, proto, target: buf.subarray(8, 8 + len).toString('utf8') };
    }
    case F.DATA:
      return { type, sid, payload: buf.subarray(5) };
    case F.CLOSE:
      return { type, sid, reason: buf.length > 5 ? buf[5] : 0 };
    case F.OPEN_OK:
      return { type, sid };
    case F.OPEN_ERR:
      return { type, sid, message: buf.subarray(5).toString('utf8') };
    case F.PING:
    case F.PONG:
      return { type, sid };
    default:
      return null;
  }
}
