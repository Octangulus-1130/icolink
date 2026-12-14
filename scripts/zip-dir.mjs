/**
 * 目录 → ZIP（store + deflate，无第三方依赖）。
 *
 * 为什么自己写：发布产物要能在 Windows 上生成，而系统并不保证有 `zip` 命令；
 * 引一个打包库又会给一个零运行时依赖的项目加一条供应链。ZIP 的写入格式足够
 * 小，这里只做「普通文件」这一种情况：不支持 ZIP64、加密、符号链接。
 *
 * 目录项按路径排序，同样的输入得到同样的条目顺序，便于核对产物。
 */

import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { deflateRawSync } from 'node:zlib';

const LOCAL_SIG = 0x04034b50;
const CENTRAL_SIG = 0x02014b50;
const END_SIG = 0x06054b50;
const UTF8_FLAG = 0x0800;
const DOS_DATE = 0x0021; // 1980-01-01

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let index = 0; index < 256; index += 1) {
    let value = index;
    for (let bit = 0; bit < 8; bit += 1) {
      value = value & 1 ? 0xedb88320 ^ (value >>> 1) : value >>> 1;
    }
    table[index] = value >>> 0;
  }
  return table;
})();

function crc32(buffer) {
  let crc = 0xffffffff;
  for (const byte of buffer) crc = CRC_TABLE[(crc ^ byte) & 0xff] ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

function listFiles(root, rel = '', out = []) {
  for (const entry of readdirSync(path.join(root, rel), { withFileTypes: true })) {
    const next = rel ? path.join(rel, entry.name) : entry.name;
    if (entry.isSymbolicLink()) continue;
    if (entry.isDirectory()) {
      listFiles(root, next, out);
      continue;
    }
    if (entry.isFile()) out.push(next);
  }
  return out;
}

/**
 * @param {{dir: string, outFile: string}} options
 * @returns {{outFile: string, files: number, bytes: number}}
 */
export function createZip({ dir, outFile }) {
  const root = path.resolve(dir);
  const entries = listFiles(root)
    .map((rel) => rel.split(path.sep).join('/'))
    .sort();

  if (entries.length > 0xffff) throw new Error(`文件太多（${entries.length}），不支持 ZIP64`);
  const chunks = [];
  const central = [];
  let offset = 0;

  for (const name of entries) {
    const source = path.join(root, ...name.split('/'));
    const stat = statSync(source);
    if (stat.size > 0xffffffff) throw new Error(`文件超过 4 GB：${name}`);
    const data = readFileSync(source);

    const deflated = deflateRawSync(data, { level: 6 });
    const stored = deflated.length >= data.length;
    const body = stored ? data : deflated;
    const method = stored ? 0 : 8;
    const crc = crc32(data);
    const nameBytes = Buffer.from(name, 'utf8');

    const header = Buffer.alloc(30);
    header.writeUInt32LE(LOCAL_SIG, 0);
    header.writeUInt16LE(20, 4);
    header.writeUInt16LE(UTF8_FLAG, 6);
    header.writeUInt16LE(method, 8);
    header.writeUInt16LE(0, 10);
    header.writeUInt16LE(DOS_DATE, 12);
    header.writeUInt32LE(crc, 14);
    header.writeUInt32LE(body.length, 18);
    header.writeUInt32LE(data.length, 22);
    header.writeUInt16LE(nameBytes.length, 26);
    header.writeUInt16LE(0, 28);

    chunks.push(header, nameBytes, body);

    const record = Buffer.alloc(46);
    record.writeUInt32LE(CENTRAL_SIG, 0);
    record.writeUInt16LE(20, 4);
    record.writeUInt16LE(20, 6);
    record.writeUInt16LE(UTF8_FLAG, 8);
    record.writeUInt16LE(method, 10);
    record.writeUInt16LE(0, 12);
    record.writeUInt16LE(DOS_DATE, 14);
    record.writeUInt32LE(crc, 16);
    record.writeUInt32LE(body.length, 20);
    record.writeUInt32LE(data.length, 24);
    record.writeUInt16LE(nameBytes.length, 28);
    record.writeUInt16LE(0, 30);
    record.writeUInt16LE(0, 32);
    record.writeUInt16LE(0, 34);
    record.writeUInt16LE(0, 36);
    record.writeUInt32LE(0, 38);
    record.writeUInt32LE(offset, 42);
    central.push(record, nameBytes);

    offset += header.length + nameBytes.length + body.length;
  }

  const centralBuffer = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(END_SIG, 0);
  end.writeUInt16LE(0, 4);
  end.writeUInt16LE(0, 6);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(centralBuffer.length, 12);
  end.writeUInt32LE(offset, 16);
  end.writeUInt16LE(0, 20);

  const zip = Buffer.concat([...chunks, centralBuffer, end]);
  const target = path.resolve(outFile);
  mkdirSync(path.dirname(target), { recursive: true });
  writeFileSync(target, zip);
  return { outFile: target, files: entries.length, bytes: zip.length };
}

/** 供发布脚本核对：ZIP 自身的 SHA-256。 */
export function sha256File(file) {
  return createHash('sha256').update(readFileSync(file)).digest('hex');
}
