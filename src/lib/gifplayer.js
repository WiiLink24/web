// Streaming GIF player. Parses a .gif and composites one frame at a time onto its
// own canvas, because browsers don't reliably advance a hidden <img> into `drawImage`.
//
// shortcut: assumes the encoder output we ship — no interlacing, disposal 1 only,
// no local colour table reuse trickery. Re-add those branches if the asset set changes.

const u16 = (b, i) => b[i] | (b[i + 1] << 8);

function skipSubBlocks(b, p) {
  while (b[p]) p += b[p] + 1;
  return p + 1;
}

export function parseGif(buffer) {
  const b = new Uint8Array(buffer);
  if (b[0] !== 71 || b[1] !== 73 || b[2] !== 70) throw new Error("not a gif");
  let p = 6;
  const width = u16(b, p), height = u16(b, p + 2);
  p += 4;
  const packed = b[p++];
  p += 2; // background index + aspect ratio
  let gct = null;
  if (packed & 0x80) { const n = 2 << (packed & 7); gct = b.subarray(p, p + n * 3); p += n * 3; }

  const frames = [];
  let gce = null;
  while (p < b.length) {
    const tag = b[p++];
    if (tag === 0x3b) break;
    if (tag === 0x21) {
      const label = b[p++];
      if (label === 0xf9 && b[p] === 4) {
        const f = b[p + 1];
        gce = { transparent: (f & 1) ? b[p + 4] : -1, delay: u16(b, p + 2) * 10 };
        p += 5;
        if (b[p] === 0) p++;
      } else {
        p = skipSubBlocks(b, p);
      }
      continue;
    }
    if (tag !== 0x2c) continue;
    const x = u16(b, p), y = u16(b, p + 2), w = u16(b, p + 4), h = u16(b, p + 6);
    p += 8;
    const ip = b[p++];
    let lct = null;
    if (ip & 0x80) { const n = 2 << (ip & 7); lct = b.subarray(p, p + n * 3); p += n * 3; }
    const minCode = b[p++];
    const start = p;
    const end = skipSubBlocks(b, p) - 1;
    frames.push({
      x, y, w, h, lct, minCode, start, end,
      transparent: gce ? gce.transparent : -1,
      delay: Math.max(gce ? gce.delay : 100, 20),
    });
    gce = null;
    p = end + 1;
  }
  return { width, height, frames, gct };
}

function gather(b, start, end) {
  let n = 0;
  for (let p = start; p < end; p += b[p] + 1) n += b[p];
  const out = new Uint8Array(n);
  let o = 0;
  for (let p = start; p < end; p += b[p] + 1) {
    const len = b[p];
    out.set(b.subarray(p + 1, p + 1 + len), o);
    o += len;
  }
  return out;
}

function lzwDecode(data, minCode, out) {
  const npix = out.length;
  const clear = 1 << minCode, eoi = clear + 1;
  const prefix = new Int32Array(4096), suffix = new Uint8Array(4096), stack = new Uint8Array(4097);
  for (let i = 0; i < clear; i++) { prefix[i] = -1; suffix[i] = i; }
  let codeSize = minCode + 1, next = eoi + 1;
  let buf = 0, bits = 0, pos = 0, oi = 0;
  let prev = -1, first = 0;
  while (oi < npix && pos < data.length) {
    while (bits < codeSize) { buf |= data[pos++] << bits; bits += 8; }
    const cur = buf & ((1 << codeSize) - 1);
    buf >>= codeSize; bits -= codeSize;
    if (cur === clear) { codeSize = minCode + 1; next = eoi + 1; prev = -1; continue; }
    if (cur === eoi) break;
    if (prev === -1) { out[oi++] = suffix[cur]; first = suffix[cur]; prev = cur; continue; }
    let c = cur, sp = 0;
    if (c >= next) { stack[sp++] = first; c = prev; }
    while (c >= clear) { stack[sp++] = suffix[c]; c = prefix[c]; }
    stack[sp++] = suffix[c];
    first = suffix[c];
    if (next < 4096) {
      prefix[next] = prev; suffix[next] = first; next++;
      if (next === (1 << codeSize) && codeSize < 12) codeSize++;
    }
    while (sp) { out[oi++] = stack[--sp]; if (oi >= npix) break; }
    prev = cur;
  }
}

export class GifPlayer {
  constructor(gif) {
    this.gif = gif;
    this.canvas = document.createElement("canvas");
    this.canvas.width = gif.width;
    this.canvas.height = gif.height;
    this.ctx = this.canvas.getContext("2d");
    this.scratch = document.createElement("canvas");
    this.sctx = this.scratch.getContext("2d");
    this.pal = new Uint32Array(256);
    this.i = -1;
    this.dirty = false;
    this.delay = 100;
    this.nextAt = 0;
  }

  tick(now) {
    if (now < this.nextAt) return;
    this.step();
    this.nextAt = now + this.delay;
  }

  step() {
    const { frames } = this.gif;
    this.i = (this.i + 1) % frames.length;
    const f = frames[this.i];

    const pix = new Uint8Array(f.w * f.h);
    lzwDecode(gather(this.gif.src, f.start, f.end), f.minCode, pix);

    const pal = f.lct || this.gif.gct, pal32 = this.pal;
    for (let i = 0; i < pal.length / 3; i++)
      pal32[i] = 0xff000000 | (pal[i * 3 + 2] << 16) | (pal[i * 3 + 1] << 8) | pal[i * 3];
    if (f.transparent >= 0) pal32[f.transparent] = 0;

    if (this.scratch.width !== f.w || this.scratch.height !== f.h) {
      this.scratch.width = f.w; this.scratch.height = f.h;
    }
    const img = new ImageData(f.w, f.h);
    const out = new Uint32Array(img.data.buffer);
    for (let i = 0; i < pix.length; i++) out[i] = pal32[pix[i]];

    this.sctx.putImageData(img, 0, 0);
    this.ctx.drawImage(this.scratch, f.x, f.y);
    this.delay = f.delay;
    this.dirty = true;
  }
}

export async function loadGif(url) {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`${url}: ${res.status}`);
  const buf = await res.arrayBuffer();
  const gif = parseGif(buf);
  gif.src = new Uint8Array(buf);
  return new GifPlayer(gif);
}
