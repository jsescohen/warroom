/**
 * Builds public/maps/elevation.png, the world's terrain for the 3D view.
 *
 * Source: the Terrarium terrain tiles of the AWS Open Data terrain set (Mapzen; SRTM, ETOPO1,
 * GMTED and others), zoom 3 (8 x 8 tiles of 256 px, Web Mercator). They are downloaded once into
 * data-src/terrain/ and resampled into an equirectangular grid (longitude -180..180, latitude
 * 85..-85), written as a PNG in the same Terrarium encoding: height in metres =
 * R * 256 + G + B / 256 - 32768.
 *
 *   npx tsx scripts/build-elevation.ts
 */
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';

const Z = 3;
const N = 1 << Z;
const TILE = 256;
const SRC = 'https://s3.amazonaws.com/elevation-tiles-prod/terrarium';
const DIR = 'data-src/terrain';
const OUT = 'public/maps/elevation.png';
const W = 2048, H = 1024, LAT = 85;

// ---- PNG (8-bit RGB / RGBA, not interlaced) ------------------------------------------------------

function decodePng(buf: Buffer): { width: number; height: number; rgb: Uint8Array } {
  if (buf.readUInt32BE(0) !== 0x89504e47) throw new Error('not a PNG');
  let off = 8, width = 0, height = 0, channels = 0;
  const idat: Buffer[] = [];
  while (off < buf.length) {
    const len = buf.readUInt32BE(off);
    const type = buf.toString('ascii', off + 4, off + 8);
    const data = buf.subarray(off + 8, off + 8 + len);
    if (type === 'IHDR') {
      width = data.readUInt32BE(0); height = data.readUInt32BE(4);
      const depth = data[8], color = data[9], interlace = data[12];
      if (depth !== 8 || interlace !== 0 || (color !== 2 && color !== 6)) throw new Error(`unsupported PNG (depth ${depth}, colour ${color}, interlace ${interlace})`);
      channels = color === 6 ? 4 : 3;
    } else if (type === 'IDAT') idat.push(data);
    else if (type === 'IEND') break;
    off += 12 + len;
  }
  const raw = zlib.inflateSync(Buffer.concat(idat));
  const stride = width * channels;
  const px = new Uint8Array(height * stride);
  for (let y = 0; y < height; y++) {
    const f = raw[y * (stride + 1)];
    const line = raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1));
    for (let x = 0; x < stride; x++) {
      const a = x >= channels ? px[y * stride + x - channels] : 0;
      const b = y > 0 ? px[(y - 1) * stride + x] : 0;
      const c = x >= channels && y > 0 ? px[(y - 1) * stride + x - channels] : 0;
      let v = line[x];
      if (f === 1) v += a;
      else if (f === 2) v += b;
      else if (f === 3) v += (a + b) >> 1;
      else if (f === 4) { const p = a + b - c, pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c); v += pa <= pb && pa <= pc ? a : pb <= pc ? b : c; }
      px[y * stride + x] = v & 255;
    }
  }
  const rgb = new Uint8Array(width * height * 3);
  for (let i = 0; i < width * height; i++) for (let k = 0; k < 3; k++) rgb[i * 3 + k] = px[i * channels + k];
  return { width, height, rgb };
}

const CRC = (() => { const t = new Uint32Array(256); for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; t[n] = c >>> 0; } return t; })();
function crc32(b: Buffer) { let c = 0xffffffff; for (const x of b) c = CRC[(c ^ x) & 255] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; }
function chunk(type: string, data: Buffer) {
  const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
  const td = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(td));
  return Buffer.concat([len, td, crc]);
}
function encodePng(width: number, height: number, rgb: Uint8Array): Buffer {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0); ihdr.writeUInt32BE(height, 4); ihdr[8] = 8; ihdr[9] = 2;
  const raw = Buffer.alloc(height * (width * 3 + 1));
  for (let y = 0; y < height; y++) {
    // filter 1 (sub): neighbouring heights are close, so this packs well
    raw[y * (width * 3 + 1)] = 1;
    for (let x = 0; x < width * 3; x++) raw[y * (width * 3 + 1) + 1 + x] = (rgb[y * width * 3 + x] - (x >= 3 ? rgb[y * width * 3 + x - 3] : 0)) & 255;
  }
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(raw, { level: 9 })), chunk('IEND', Buffer.alloc(0))]);
}

// ---- download and resample ------------------------------------------------------------------------

async function tile(x: number, y: number): Promise<Buffer> {
  const file = path.join(DIR, `${Z}-${x}-${y}.png`);
  if (fs.existsSync(file)) return fs.readFileSync(file);
  const res = await fetch(`${SRC}/${Z}/${x}/${y}.png`);
  if (!res.ok) throw new Error(`tile ${x},${y}: HTTP ${res.status}`);
  const buf = Buffer.from(await res.arrayBuffer());
  fs.writeFileSync(file, buf);
  return buf;
}

async function main() {
  fs.mkdirSync(DIR, { recursive: true });
  const S = N * TILE;
  const mosaic = new Float32Array(S * S);
  for (let ty = 0; ty < N; ty++) for (let tx = 0; tx < N; tx++) {
    const { width, rgb } = decodePng(await tile(tx, ty));
    for (let y = 0; y < TILE; y++) for (let x = 0; x < TILE; x++) {
      const i = (y * width + x) * 3;
      mosaic[(ty * TILE + y) * S + tx * TILE + x] = rgb[i] * 256 + rgb[i + 1] + rgb[i + 2] / 256 - 32768;
    }
  }
  // equirectangular output, bilinear from the mercator mosaic
  const out = new Uint8Array(W * H * 3);
  const at = (x: number, y: number) => mosaic[Math.max(0, Math.min(S - 1, y)) * S + ((x % S) + S) % S];
  for (let j = 0; j < H; j++) {
    const lat = LAT - ((j + 0.5) / H) * 2 * LAT;
    const phi = (lat * Math.PI) / 180;
    const my = ((1 - Math.log(Math.tan(Math.PI / 4 + phi / 2)) / Math.PI) / 2) * S - 0.5;
    for (let i = 0; i < W; i++) {
      const mx = ((i + 0.5) / W) * S - 0.5;
      const x0 = Math.floor(mx), y0 = Math.floor(my), fx = mx - x0, fy = my - y0;
      const h = at(x0, y0) * (1 - fx) * (1 - fy) + at(x0 + 1, y0) * fx * (1 - fy) + at(x0, y0 + 1) * (1 - fx) * fy + at(x0 + 1, y0 + 1) * fx * fy;
      // whole metres, and one depth for all the sea (the 3D view shows water there): packs small
      const v = Math.round(Math.max(-10, Math.min(32000, h)) + 32768);
      const k = (j * W + i) * 3;
      out[k] = Math.floor(v / 256); out[k + 1] = v % 256; out[k + 2] = 0;
    }
  }
  fs.writeFileSync(OUT, encodePng(W, H, out));
  console.log(`${OUT}: ${W} x ${H}, ${(fs.statSync(OUT).size / 1e6).toFixed(2)} MB`);
}

main().catch((e) => { console.error(e); process.exit(1); });
