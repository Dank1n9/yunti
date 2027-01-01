// 把 yunti CLI 运行时（node.exe + cli 目录含 node_modules）打成 desktop/assets/runtime.zip
// 由 Rust 入口用 include_bytes! 嵌进 exe，首次运行时解压到 %LOCALAPPDATA%\yunti-desktop\runtime
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const cliDir = path.resolve(here, '../cli');
const outFile = path.join(here, 'assets/runtime.zip');
fs.mkdirSync(path.dirname(outFile), { recursive: true });

const files = [];
function walk(dir, rel) {
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, ent.name);
    const r = rel ? `${rel}/${ent.name}` : ent.name;
    if (ent.isDirectory()) walk(full, r);
    else if (ent.isFile()) files.push({ name: r, full });
  }
}
// node.exe
files.push({ name: 'node.exe', full: process.execPath });
if (!/node\.exe$/i.test(process.execPath)) throw new Error('当前不是 Windows node.exe：' + process.execPath);
// cli/*
walk(cliDir, 'cli');

function dosTime(d) {
  const time = ((d.getHours() << 11) | (d.getMinutes() << 5) | Math.floor(d.getSeconds() / 2)) & 0xffff;
  const date = (((d.getFullYear() - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate()) & 0xffff;
  return { time, date };
}
const now = dosTime(new Date());

const chunks = [];
const central = [];
let offset = 0;
for (const f of files) {
  const data = fs.readFileSync(f.full);
  const nameBuf = Buffer.from(f.name, 'utf8');
  const csize = zlib.deflateRawSync(data, { level: 6 });
  const useDeflate = csize.length < data.length;
  const body = useDeflate ? csize : data;
  const method = useDeflate ? 8 : 0;
  const crc = zlib.crc32(data) >>> 0;

  const local = Buffer.alloc(30);
  local.writeUInt32LE(0x04034b50, 0);
  local.writeUInt16LE(20, 4);
  local.writeUInt16LE(0x0800, 6); // UTF-8 names
  local.writeUInt16LE(method, 8);
  local.writeUInt16LE(now.time, 10);
  local.writeUInt16LE(now.date, 12);
  local.writeUInt32LE(crc, 14);
  local.writeUInt32LE(body.length, 18);
  local.writeUInt32LE(data.length, 22);
  local.writeUInt16LE(nameBuf.length, 26);
  local.writeUInt16LE(0, 28);
  chunks.push(local, nameBuf, body);

  const cen = Buffer.alloc(46);
  cen.writeUInt32LE(0x02014b50, 0);
  cen.writeUInt16LE(0x031e, 4); // made by unix
  cen.writeUInt16LE(20, 6);
  cen.writeUInt16LE(0x0800, 8);
  cen.writeUInt16LE(method, 10);
  cen.writeUInt16LE(now.time, 12);
  cen.writeUInt16LE(now.date, 14);
  cen.writeUInt32LE(crc, 16);
  cen.writeUInt32LE(body.length, 20);
  cen.writeUInt32LE(data.length, 24);
  cen.writeUInt16LE(nameBuf.length, 28);
  cen.writeUInt16LE(0, 30);
  cen.writeUInt16LE(0, 32);
  cen.writeUInt16LE(0, 34);
  cen.writeUInt16LE(0, 36);
  cen.writeUInt32LE((0o100755 << 16) >>> 0, 38);
  cen.writeUInt32LE(offset, 42);
  central.push(cen, nameBuf);

  offset += 30 + nameBuf.length + body.length;
}
const cd = Buffer.concat(central);
const eocd = Buffer.alloc(22);
eocd.writeUInt32LE(0x06054b50, 0);
eocd.writeUInt16LE(0, 4);
eocd.writeUInt16LE(0, 6);
eocd.writeUInt16LE(files.length, 8);
eocd.writeUInt16LE(files.length, 10);
eocd.writeUInt32LE(cd.length, 12);
eocd.writeUInt32LE(offset, 16);
eocd.writeUInt16LE(0, 20);

fs.writeFileSync(outFile, Buffer.concat([...chunks, cd, eocd]));
console.log(`runtime.zip: ${files.length} files, ${(fs.statSync(outFile).size / 1024 / 1024).toFixed(1)} MB`);
