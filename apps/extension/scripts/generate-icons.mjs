import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const iconsDir = path.resolve(__dirname, '..', 'public', 'icons');
fs.mkdirSync(iconsDir, { recursive: true });

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c ^= buf[i];
    for (let k = 0; k < 8; k++) {
      c = (c >>> 1) ^ (0xedb88320 & -(c & 1));
    }
  }
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const typeBuf = Buffer.from(type, 'ascii');
  const lenBuf = Buffer.alloc(4);
  lenBuf.writeUInt32BE(data.length, 0);
  const crcInput = Buffer.concat([typeBuf, data]);
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(crcInput), 0);
  return Buffer.concat([lenBuf, typeBuf, data, crcBuf]);
}

function createIconPng(size) {
  const raw = Buffer.alloc((size * 4 + 1) * size);
  const cx = size / 2;
  const cy = size / 2;
  const rCorner = size * 0.22;

  for (let y = 0; y < size; y++) {
    const rowStart = y * (size * 4 + 1);
    raw[rowStart] = 0; // filter type 0
    for (let x = 0; x < size; x++) {
      const px = rowStart + 1 + x * 4;
      // Rounded square SDF
      const dx = Math.max(Math.abs(x + 0.5 - cx) - (cx - rCorner), 0);
      const dy = Math.max(Math.abs(y + 0.5 - cy) - (cy - rCorner), 0);
      const dist = Math.hypot(dx, dy);

      if (dist > rCorner) {
        raw[px] = 0;
        raw[px + 1] = 0;
        raw[px + 2] = 0;
        raw[px + 3] = 0;
        continue;
      }

      // Cinema dark background (#13151b) with amber film/play accent (#e5a93c)
      const border = dist > rCorner - Math.max(1, size * 0.06);
      const nx = (x + 0.5) / size;
      const ny = (y + 0.5) / size;

      // Play triangle inside
      const inTriangle =
        nx >= 0.36 &&
        nx <= 0.72 &&
        Math.abs(ny - 0.5) <= (0.72 - nx) * 0.62;

      // Subtle subtitle bar below triangle
      const inSubBar = nx >= 0.26 && nx <= 0.74 && ny >= 0.74 && ny <= 0.81;

      if (inTriangle || inSubBar) {
        raw[px] = 245;
        raw[px + 1] = 178;
        raw[px + 2] = 60;
        raw[px + 3] = 255;
      } else if (border) {
        raw[px] = 229;
        raw[px + 1] = 169;
        raw[px + 2] = 60;
        raw[px + 3] = 110;
      } else {
        raw[px] = 17;
        raw[px + 1] = 19;
        raw[px + 2] = 26;
        raw[px + 3] = 255;
      }
    }
  }

  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  const compressed = zlib.deflateSync(raw);
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', compressed),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

for (const size of [16, 32, 48, 128]) {
  fs.writeFileSync(path.join(iconsDir, `icon${size}.png`), createIconPng(size));
}
console.info('[generate-icons] Generated 16, 32, 48, 128 PNG icons.');

