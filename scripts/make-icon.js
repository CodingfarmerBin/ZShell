/**
 * 生成 ZShell 图标（纯 Node，无依赖）
 * 渐变圆角方块 + 白色几何 Z 字，4x 超采样抗锯齿
 * 用法: node scripts/make-icon.js [尺寸]  → 输出 icon.png
 */
const zlib = require('zlib');
const fs = require('fs');
const path = require('path');

const SIZE = parseInt(process.argv[2], 10) || 256;
const SS = 4; // 超采样倍数

/* ---------- PNG 编码 ---------- */
const CRC_TABLE = (() => {
  const t = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c;
  }
  return t;
})();
function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}
function chunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const typeBuf = Buffer.from(type, 'ascii');
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])));
  return Buffer.concat([len, typeBuf, data, crcBuf]);
}
function encodePNG(width, height, rgba) {
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;  // bit depth
  ihdr[9] = 6;  // RGBA
  const raw = Buffer.alloc(height * (1 + width * 4));
  for (let y = 0; y < height; y++) {
    raw[y * (1 + width * 4)] = 0; // filter: none
    rgba.copy(raw, y * (1 + width * 4) + 1, y * width * 4, (y + 1) * width * 4);
  }
  return Buffer.concat([
    sig,
    chunk('IHDR', ihdr),
    chunk('IDAT', zlib.deflateSync(raw, { level: 9 })),
    chunk('IEND', Buffer.alloc(0))
  ]);
}

/* ---------- 几何绘制 ---------- */
// 点到线段距离
function segDist(px, py, x1, y1, x2, y2) {
  const dx = x2 - x1, dy = y2 - y1;
  const t = Math.max(0, Math.min(1, ((px - x1) * dx + (py - y1) * dy) / (dx * dx + dy * dy)));
  const qx = x1 + t * dx, qy = y1 + t * dy;
  return Math.hypot(px - qx, py - qy);
}
// 圆角矩形内测试
function inRoundRect(px, py, m, r) {
  if (px < m || py < m || px > 1 - m || py > 1 - m) return false;
  const cx = Math.max(m + r, Math.min(1 - m - r, px));
  const cy = Math.max(m + r, Math.min(1 - m - r, py));
  return Math.hypot(px - cx, py - cy) <= r;
}

const W = SIZE * SS;
const cover = new Float32Array(W * W); // 0..1 覆盖率（Z 字形）
const bgCover = new Float32Array(W * W);

// Z 几何参数（单位坐标）
const Z = {
  x1: 0.24, x2: 0.76,          // 左右边
  topY: 0.16, botY: 0.84,      // 上下
  bar: 0.16,                    // 横条厚度
  diagW: 0.115                  // 斜线半宽
};

for (let y = 0; y < W; y++) {
  for (let x = 0; x < W; x++) {
    const px = (x + 0.5) / W, py = (y + 0.5) / W;
    const i = y * W + x;
    bgCover[i] = inRoundRect(px, py, 0.02, 0.225) ? 1 : 0;
    const inTop = px >= Z.x1 && px <= Z.x2 && py >= Z.topY && py <= Z.topY + Z.bar;
    const inBot = px >= Z.x1 && px <= Z.x2 && py >= Z.botY - Z.bar && py <= Z.botY;
    const d = segDist(px, py, Z.x2, Z.topY + Z.bar, Z.x1, Z.botY - Z.bar);
    cover[i] = inTop || inBot || d <= Z.diagW ? 1 : 0;
  }
}

// 下采样合成：渐变底 + 白 Z
const rgba = Buffer.alloc(SIZE * SIZE * 4);
const lerp = (a, b, t) => a + (b - a) * t;
const c1 = [91, 140, 255];   // #5B8CFF
const c2 = [46, 92, 230];    // #2E5CE6

for (let y = 0; y < SIZE; y++) {
  for (let x = 0; x < SIZE; x++) {
    let bgSum = 0, zSum = 0;
    for (let sy = 0; sy < SS; sy++) {
      for (let sx = 0; sx < SS; sx++) {
        const iy = y * SS + sy, ix = x * SS + sx;
        bgSum += bgCover[iy * W + ix];
        zSum += cover[iy * W + ix];
      }
    }
    const bgA = bgSum / (SS * SS);   // 底块不透明度
    const zA = zSum / (SS * SS);     // Z 覆盖（乘底块）
    const t = y / SIZE;
    const r = Math.round(lerp(lerp(c1[0], c2[0], t), 255, zA));
    const g = Math.round(lerp(lerp(c1[1], c2[1], t), 255, zA));
    const b = Math.round(lerp(lerp(c1[2], c2[2], t), 255, zA));
    const o = (y * SIZE + x) * 4;
    rgba[o] = r; rgba[o + 1] = g; rgba[o + 2] = b; rgba[o + 3] = Math.round(bgA * 255);
  }
}

const out = path.join(__dirname, '..', 'icon.png');
fs.writeFileSync(out, encodePNG(SIZE, SIZE, rgba));
console.log('已生成:', out, SIZE + 'x' + SIZE);
