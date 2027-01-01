import dgram from 'node:dgram';
import crypto from 'node:crypto';

export function parseStunUrl(s) {
  let t = String(s || '').trim();
  if (t.startsWith('stun:')) t = t.slice(5);
  if (t.startsWith('//')) t = t.slice(2);
  let host = t;
  let port = 3478;
  const i = t.lastIndexOf(':');
  if (i > 0 && /^\d+$/.test(t.slice(i + 1))) {
    host = t.slice(0, i);
    port = Number(t.slice(i + 1));
  }
  if (!host) throw new Error(`STUN 地址无效：${s}`);
  return { host, port };
}

export function normalizeStunUrl(s) {
  const { host, port } = parseStunUrl(s);
  return `stun:${host}:${port}`;
}

const MAGIC = 0x2112a442;

function formatIPv6(bytes) {
  const groups = [];
  for (let i = 0; i < 16; i += 2) groups.push(bytes.readUInt16BE(i).toString(16));
  return groups.join(':');
}

/** 向 STUN 服务器发一个 Binding Request，返回映射到的公网地址 */
export function stunProbe(server = 'stun.cloudflare.com', port = 3478, timeout = 2500) {
  return new Promise((resolve, reject) => {
    const sock = dgram.createSocket('udp4');
    let done = false;
    const finish = (err, res) => {
      if (done) return;
      done = true;
      try { sock.close(); } catch {}
      err ? reject(err) : resolve(res);
    };
    const timer = setTimeout(() => finish(new Error(`STUN 超时：${server}:${port}`)), timeout);

    const txid = crypto.randomBytes(12);
    const req = Buffer.alloc(20);
    req.writeUInt16BE(0x0001, 0);
    req.writeUInt16BE(0, 2);
    req.writeUInt32BE(MAGIC, 4);
    txid.copy(req, 8);

    sock.once('error', (e) => {
      clearTimeout(timer);
      finish(e);
    });

    sock.on('message', (msg) => {
      if (msg.length < 20) return;
      if (msg.readUInt16BE(0) !== 0x0101) return; // Binding Success Response
      if (msg.readUInt32BE(4) !== MAGIC) return;
      if (!msg.subarray(8, 20).equals(txid)) return;

      const end = Math.min(msg.length, 20 + msg.readUInt16BE(2));
      let off = 20;
      let result = null;
      while (off + 4 <= end) {
        const type = msg.readUInt16BE(off);
        const len = msg.readUInt16BE(off + 2);
        const val = msg.subarray(off + 4, off + 4 + len);
        if (type === 0x0020 && len >= 8) {
          // XOR-MAPPED-ADDRESS
          const fam = val[1];
          const p = val.readUInt16BE(2) ^ (MAGIC >>> 16);
          if (fam === 0x01) {
            const cookie = [0x21, 0x12, 0xa4, 0x42];
            const ip = val[4] ^ cookie[0];
            result = { address: `${ip}.${val[5] ^ cookie[1]}.${val[6] ^ cookie[2]}.${val[7] ^ cookie[3]}`, port: p };
          } else if (fam === 0x02 && len >= 20) {
            const mask = Buffer.concat([Buffer.from([0x21, 0x12, 0xa4, 0x42]), txid]);
            const out = Buffer.alloc(16);
            for (let i = 0; i < 16; i++) out[i] = val[4 + i] ^ mask[i];
            result = { address: formatIPv6(out), port: p };
          }
        } else if (type === 0x0001 && len >= 8 && !result) {
          // MAPPED-ADDRESS（旧式）
          const fam = val[1];
          const p = val.readUInt16BE(2);
          if (fam === 0x01) result = { address: `${val[4]}.${val[5]}.${val[6]}.${val[7]}`, port: p };
          else if (fam === 0x02 && len >= 20) result = { address: formatIPv6(val.subarray(4, 20)), port: p };
        }
        off += 4 + Math.ceil(len / 4) * 4;
      }
      if (!result) return;
      clearTimeout(timer);
      finish(null, result);
    });

    sock.send(req, port, server, (e) => {
      if (e) {
        clearTimeout(timer);
        finish(e);
      }
    });
  });
}
