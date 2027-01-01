// 广播的端到端加密：AES-256-GCM
// 密钥 = sha256('yunti/broadcast/v1\n' + 房间名 + '\n' + 房间口令)
// 线上格式：[ver:1][iv:12][tag:16][ciphertext...]
// 明文：JSON { t: 时间戳, f: 发信人名字, m: 内容 }
import crypto from 'node:crypto';

const VERSION = 1;
const AAD_PREFIX = 'yunti/broadcast/v1:';

export function broadcastKey(room, key) {
  return crypto
    .createHash('sha256')
    .update(`yunti/broadcast/v1\n${room}\n${key || ''}`)
    .digest();
}

export function sealBroadcast({ room, key, text, from }) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', broadcastKey(room, key), iv);
  cipher.setAAD(Buffer.from(`${AAD_PREFIX}${room}`, 'utf8'));
  const plain = Buffer.from(JSON.stringify({ t: Date.now(), f: String(from || ''), m: String(text) }), 'utf8');
  const ct = Buffer.concat([cipher.update(plain), cipher.final()]);
  const tag = cipher.getAuthTag();
  return Buffer.concat([Buffer.from([VERSION]), iv, tag, ct]);
}

export function openBroadcast({ room, key, blob }) {
  if (!blob || blob.length < 1 + 12 + 16 + 1) throw new Error('广播数据太短');
  if (blob[0] !== VERSION) throw new Error('不认识的广播版本');
  const iv = blob.subarray(1, 13);
  const tag = blob.subarray(13, 29);
  const ct = blob.subarray(29);
  const decipher = crypto.createDecipheriv('aes-256-gcm', broadcastKey(room, key), iv);
  decipher.setAAD(Buffer.from(`${AAD_PREFIX}${room}`, 'utf8'));
  decipher.setAuthTag(tag);
  const plain = Buffer.concat([decipher.update(ct), decipher.final()]).toString('utf8');
  const j = JSON.parse(plain);
  return { t: j.t || 0, from: String(j.f || ''), text: String(j.m ?? '') };
}
