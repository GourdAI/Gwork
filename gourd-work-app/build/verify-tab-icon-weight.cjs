'use strict';
/*
 * 底栏图标「线条粗细」防回归锁。
 *
 * 【为什么需要】2026-12-14 用户报障「定时任务/发现的线条比任务/我的粗，看起来怪怪的」。
 * 底栏四个页签是两套来源：任务/我的 = riceIcon.ttf 字体字形；定时任务/发现 = 自绘 PNG。
 * 自绘 PNG 的 STROKE 当时是凭感觉写的 2.1，比字体实测笔画粗 37% —— 肉眼就是「后两个更粗」。
 * 只把常量钉成 1.55 是不够的：字体升级、RING_R 改动、PNG 忘了重跑，任何一项都会让两边
 * 再次错开而守卫不响。所以本守卫【同时量两边】：
 *   · 字体侧：解析 riceIcon.ttf，按 23px 显示尺寸光栅化后取笔画游程 p25；
 *   · PNG 侧：直接解码【已生成产物】的像素，量未选中态（线性版）的笔画游程 p25；
 *   · 两者相差超过容差就红。
 *
 * 用法：node build/verify-tab-icon-weight.cjs
 */
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');

const APP = path.join(__dirname, '..');
const FONT = path.join(APP, 'uni_modules/rice-ui/static/font/riceIcon.ttf');
const ICON_DIR = path.join(APP, 'static', 'tab-icons');
const fontUts = fs.readFileSync(path.join(APP, 'uni_modules/rice-ui/components/rice-icon/font.uts'), 'utf8');

const DISPLAY_PX = 23;        // 底栏图标显示尺寸（app-tab-bar.uvue 的 size="23px"）
const TOLERANCE_PX = 0.30;    // 允许差：人眼在 23px 下分辨不出 0.3px 以内的笔画差

function fail(msg) { console.error('FAIL  ' + msg); process.exit(1); }

/* ---------- 字体侧：读 TTF 字形轮廓 ---------- */
function codeOf(name) {
  const m = fontUts.match(new RegExp("name:\\s*'" + name + "'\\s*,\\s*code:\\s*'\\\\u([0-9a-fA-F]{4})'"));
  if (!m) fail('font.uts 中找不到字形 ' + name);
  return parseInt(m[1], 16);
}
const fb = fs.readFileSync(FONT);
const FT = {};
for (let i = 0, n = fb.readUInt16BE(4); i < n; i++) {
  const o = 12 + i * 16;
  FT[fb.toString('ascii', o, o + 4)] = { off: fb.readUInt32BE(o + 8) };
}
const UPM = fb.readUInt16BE(FT['head'].off + 18);
const LOC_FMT = fb.readInt16BE(FT['head'].off + 50);

function cmapLookup(cp) {
  const base = FT['cmap'].off, n = fb.readUInt16BE(base + 2);
  let best = null;
  for (let i = 0; i < n; i++) {
    const o = base + 4 + i * 8;
    const plat = fb.readUInt16BE(o), enc = fb.readUInt16BE(o + 2), sub = base + fb.readUInt32BE(o + 4);
    const fmt = fb.readUInt16BE(sub);
    const score = (plat === 3 && enc === 10) ? 4 : (plat === 3 && enc === 1) ? 3 : (plat === 0 ? 2 : 1);
    if (!best || score > best.score) best = { score, sub, fmt };
  }
  const sub = best.sub, fmt = best.fmt;
  if (fmt === 4) {
    const segX2 = fb.readUInt16BE(sub + 6), seg = segX2 / 2;
    const endO = sub + 14, startO = endO + segX2 + 2, deltaO = startO + segX2, rangeO = deltaO + segX2;
    for (let i = 0; i < seg; i++) {
      const end = fb.readUInt16BE(endO + i * 2);
      if (cp <= end) {
        const start = fb.readUInt16BE(startO + i * 2);
        if (cp < start) return 0;
        const delta = fb.readInt16BE(deltaO + i * 2);
        const ro = fb.readUInt16BE(rangeO + i * 2);
        if (ro === 0) return (cp + delta) & 0xffff;
        const gi = fb.readUInt16BE(rangeO + i * 2 + ro + (cp - start) * 2);
        return gi === 0 ? 0 : (gi + delta) & 0xffff;
      }
    }
    return 0;
  }
  if (fmt === 12) {
    for (let i = 0, n2 = fb.readUInt32BE(sub + 12); i < n2; i++) {
      const o = sub + 16 + i * 12;
      const s = fb.readUInt32BE(o), e = fb.readUInt32BE(o + 4), g = fb.readUInt32BE(o + 8);
      if (cp >= s && cp <= e) return g + (cp - s);
    }
    return 0;
  }
  fail('未支持的 cmap 格式 ' + fmt);
}

function locaOffset(gi) {
  const lo = FT['loca'].off;
  if (LOC_FMT === 0) return [fb.readUInt16BE(lo + gi * 2) * 2, fb.readUInt16BE(lo + gi * 2 + 2) * 2];
  return [fb.readUInt32BE(lo + gi * 4), fb.readUInt32BE(lo + gi * 4 + 4)];
}

function parseGlyph(gi, dx = 0, dy = 0, depth = 0) {
  if (depth > 4) return { contours: [], bbox: null };
  const [o0, o1] = locaOffset(gi);
  if (o0 === o1) return { contours: [], bbox: null };
  const g = FT['glyf'].off + o0;
  const nCont = fb.readInt16BE(g);
  const bbox = {
    xMin: fb.readInt16BE(g + 2) + dx, yMin: fb.readInt16BE(g + 4) + dy,
    xMax: fb.readInt16BE(g + 6) + dx, yMax: fb.readInt16BE(g + 8) + dy
  };
  if (nCont >= 0) {
    const ends = [];
    for (let i = 0; i < nCont; i++) ends.push(fb.readUInt16BE(g + 10 + i * 2));
    const nPts = ends[nCont - 1] + 1;
    const insLen = fb.readUInt16BE(g + 10 + nCont * 2);
    let p = g + 12 + nCont * 2 + insLen;
    const flags = [];
    while (flags.length < nPts) {
      const f = fb[p++]; flags.push(f);
      if (f & 8) { const r = fb[p++]; for (let k = 0; k < r; k++) flags.push(f); }
    }
    const xs = [], ys = [];
    let v = 0;
    for (let i = 0; i < nPts; i++) {
      const f = flags[i];
      if (f & 2) { const d = fb[p++]; v += (f & 16) ? d : -d; } else if (!(f & 16)) { v += fb.readInt16BE(p); p += 2; }
      xs.push(v + dx);
    }
    v = 0;
    for (let i = 0; i < nPts; i++) {
      const f = flags[i];
      if (f & 4) { const d = fb[p++]; v += (f & 32) ? d : -d; } else if (!(f & 32)) { v += fb.readInt16BE(p); p += 2; }
      ys.push(v + dy);
    }
    const contours = [];
    let start = 0;
    for (const e of ends) {
      const c = [];
      for (let i = start; i <= e; i++) c.push({ x: xs[i], y: ys[i], on: !!(flags[i] & 1) });
      contours.push(c); start = e + 1;
    }
    return { contours, bbox };
  }
  const out = []; let p = g + 10; let bb = null;
  for (;;) {
    const fl = fb.readUInt16BE(p), gi2 = fb.readUInt16BE(p + 2); p += 4;
    let ax = 0, ay = 0;
    if (fl & 1) { ax = fb.readInt16BE(p); ay = fb.readInt16BE(p + 2); p += 4; }
    else { ax = fb.readInt8(p); ay = fb.readInt8(p + 1); p += 2; }
    if (fl & 8) p += 2; else if (fl & 64) p += 4; else if (fl & 128) p += 8;
    const s = parseGlyph(gi2, ax, ay, depth + 1);
    out.push(...s.contours);
    if (s.bbox != null) {
      bb = bb == null ? s.bbox : {
        xMin: Math.min(bb.xMin, s.bbox.xMin), yMin: Math.min(bb.yMin, s.bbox.yMin),
        xMax: Math.max(bb.xMax, s.bbox.xMax), yMax: Math.max(bb.yMax, s.bbox.yMax)
      };
    }
    if (!(fl & 32)) break;
  }
  return { contours: out, bbox: bb };
}

function toPolys(contours, steps = 16) {
  const polys = [];
  for (const c of contours) {
    const n = c.length;
    if (n < 2) continue;
    let first = -1;
    for (let k = 0; k < n; k++) if (c[k].on) { first = k; break; }
    const pts = []; let cur, k;
    if (first < 0) { cur = { x: (c[0].x + c[1].x) / 2, y: (c[0].y + c[1].y) / 2 }; pts.push(cur); k = 1; }
    else { cur = { x: c[first].x, y: c[first].y }; pts.push(cur); k = first + 1; }
    const limit = k + n;
    while (k < limit) {
      const p = c[k % n];
      if (p.on) { cur = { x: p.x, y: p.y }; pts.push(cur); k++; continue; }
      const nx = c[(k + 1) % n];
      const end = nx.on ? { x: nx.x, y: nx.y } : { x: (p.x + nx.x) / 2, y: (p.y + nx.y) / 2 };
      for (let s = 1; s <= steps; s++) {
        const t = s / steps, mt = 1 - t;
        pts.push({ x: mt * mt * cur.x + 2 * mt * t * p.x + t * t * end.x, y: mt * mt * cur.y + 2 * mt * t * p.y + t * t * end.y });
      }
      cur = end; k += nx.on ? 2 : 1;
    }
    if (pts.length >= 3) polys.push(pts);
  }
  return polys;
}

/** even-odd 扫描线填充 → 掩码 */
function raster(polys, W, H, sc, x0, yTop) {
  const mask = new Uint8Array(W * H);
  for (let y = 0; y < H; y++) {
    const py = yTop - (y + 0.5) / sc;
    const xs = [];
    for (const poly of polys) {
      for (let i = 0; i < poly.length; i++) {
        const a = poly[i], bb = poly[(i + 1) % poly.length];
        if ((a.y <= py && bb.y > py) || (bb.y <= py && a.y > py)) {
          xs.push(a.x + ((py - a.y) / (bb.y - a.y)) * (bb.x - a.x));
        }
      }
    }
    xs.sort((p, q) => p - q);
    for (let i = 0; i + 1 < xs.length; i += 2) {
      const xa = Math.max(0, Math.round((xs[i] - x0) * sc)), xb = Math.min(W, Math.round((xs[i + 1] - x0) * sc));
      for (let x = xa; x < xb; x++) mask[y * W + x] = 1;
    }
  }
  return mask;
}

/** 掩码 → 笔画宽度样本（横竖两个方向的游程），只保留"细笔画"量级的短游程 */
function strokeSamples(mask, W, H, pxPerSample) {
  const out = [];
  for (let y = 0; y < H; y++) {
    let r = 0;
    for (let x = 0; x < W; x++) { if (mask[y * W + x]) r++; else { if (r > 0) out.push(r * pxPerSample); r = 0; } }
    if (r > 0) out.push(r * pxPerSample);
  }
  for (let x = 0; x < W; x++) {
    let r = 0;
    for (let y = 0; y < H; y++) { if (mask[y * W + x]) r++; else { if (r > 0) out.push(r * pxPerSample); r = 0; } }
    if (r > 0) out.push(r * pxPerSample);
  }
  return out;
}
function pct(arr, p) {
  const s = [...arr].sort((a, c) => a - c);
  return s[Math.min(s.length - 1, Math.max(0, Math.floor(s.length * p)))];
}

function fontStroke(name) {
  const cp = codeOf(name);
  const { contours, bbox } = parseGlyph(cmapLookup(cp));
  const w = bbox.xMax - bbox.xMin, h = bbox.yMax - bbox.yMin;
  // 【防静默坏数】墨迹必须落在 em 盒内；超出说明 TTF 解析偏移错了，量出来的数没有意义
  if (w <= 0 || h <= 0 || w > UPM || h > UPM) {
    fail(name + ' 字形墨迹 ' + w + '×' + h + ' 单位超出 em 盒(' + UPM + ') —— TTF 解析有 bug，量出的笔画宽度不可信');
  }
  const SS = 600, sc = SS / UPM;
  const W = Math.ceil(w * sc) + 2, H = Math.ceil(h * sc) + 2;
  const mask = raster(toPolys(contours), W, H, sc, bbox.xMin, bbox.yMax + 1 / sc);
  const samples = strokeSamples(mask, W, H, DISPLAY_PX / SS).filter(v => v > 0.3);
  return { stroke: pct(samples, 0.25), inkW: w / UPM * DISPLAY_PX, inkH: h / UPM * DISPLAY_PX };
}

/* ---------- PNG 侧：解码真实产物量像素 ---------- */
function decodePng(file) {
  const buf = fs.readFileSync(file);
  if (buf.readUInt32BE(0) !== 0x89504e47) fail(path.basename(file) + ' 不是 PNG');
  const W = buf.readUInt32BE(16), H = buf.readUInt32BE(20), depth = buf[24], ctype = buf[25];
  if (depth !== 8 || ctype !== 6) fail(path.basename(file) + ' 必须是 8bit RGBA（实际 depth=' + depth + ' ctype=' + ctype + '）');
  const idat = [];
  let o = 8;
  while (o < buf.length) {
    const len = buf.readUInt32BE(o), type = buf.toString('ascii', o + 4, o + 8);
    if (type === 'IDAT') idat.push(buf.subarray(o + 8, o + 8 + len));
    o += 12 + len;
  }
  const raw = zlib.inflateSync(Buffer.concat(idat));
  const stride = W * 4;
  const out = Buffer.alloc(stride * H);
  for (let y = 0; y < H; y++) {
    const filter = raw[y * (stride + 1)];
    const src = raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1));
    for (let i = 0; i < stride; i++) {
      const a = i >= 4 ? out[y * stride + i - 4] : 0;
      const b = y > 0 ? out[(y - 1) * stride + i] : 0;
      const c = (y > 0 && i >= 4) ? out[(y - 1) * stride + i - 4] : 0;
      let v = src[i];
      if (filter === 1) v += a;
      else if (filter === 2) v += b;
      else if (filter === 3) v += (a + b) >> 1;
      else if (filter === 4) {
        const p = a + b - c, pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c);
        v += (pa <= pb && pa <= pc) ? a : (pb <= pc ? b : c);
      }
      out[y * stride + i] = v & 0xff;
    }
  }
  return { W, H, data: out };
}

function pngStroke(file) {
  const { W, H, data } = decodePng(file);
  // alpha > 127 视为墨迹；PNG 是 96px、显示 23px，按比例折算
  const mask = new Uint8Array(W * H);
  for (let i = 0; i < W * H; i++) mask[i] = data[i * 4 + 3] > 127 ? 1 : 0;
  const pxPerSample = DISPLAY_PX / W;
  const samples = strokeSamples(mask, W, H, pxPerSample).filter(v => v > 0.3);
  if (samples.length < 20) fail(path.basename(file) + ' 墨迹样本过少（' + samples.length + '），无法量笔画');
  return { stroke: pct(samples, 0.25), W, H };
}

/* ---------- 判定 ---------- */
console.log('底栏图标线条粗细对齐校验（显示尺寸 ' + DISPLAY_PX + 'px，容差 ±' + TOLERANCE_PX + 'px）\n');
console.log('字体侧（riceIcon.ttf）：');
const fontSide = {};
for (const name of ['comments', 'user']) {
  const r = fontStroke(name);
  fontSide[name] = r;
  console.log('  ' + name.padEnd(10) + ' 笔画 p25 = ' + r.stroke.toFixed(3) + 'px   墨迹 ' + r.inkW.toFixed(2) + '×' + r.inkH.toFixed(2) + 'px');
}
const fontRef = (fontSide['comments'].stroke + fontSide['user'].stroke) / 2;
console.log('  → 字体基准 = ' + fontRef.toFixed(3) + 'px\n');

console.log('PNG 侧（static/tab-icons，未选中线性版实测像素）：');
let worst = 0;
for (const base of ['clock', 'compass']) {
  for (const variant of ['off', 'off-dark']) {
    const file = path.join(ICON_DIR, base + '-' + variant + '.png');
    if (!fs.existsSync(file)) fail('缺少图标产物 ' + path.basename(file) + '（先跑 node build/gen-tab-icons.cjs）');
    const r = pngStroke(file);
    const diff = r.stroke - fontRef;
    worst = Math.max(worst, Math.abs(diff));
    console.log('  ' + (base + '-' + variant).padEnd(16) + ' 笔画 p25 = ' + r.stroke.toFixed(3) + 'px   与字体差 ' + (diff >= 0 ? '+' : '') + diff.toFixed(3) + 'px');
  }
}
console.log('\n最大偏差 = ' + worst.toFixed(3) + 'px');
if (worst > TOLERANCE_PX) {
  fail('自绘 PNG 笔画与字体图标相差 ' + worst.toFixed(3) + 'px，超过容差 ' + TOLERANCE_PX + 'px —— 底栏四个页签会再次出现「后两个更粗」。'
    + '\n      修法：改 build/gen-tab-icons.cjs 的 STROKE 后重跑 node build/gen-tab-icons.cjs（不要只改常量不重跑）');
}
console.log('PASS  底栏四个页签笔画宽度一致（PNG 与 riceIcon 字体相差 ' + worst.toFixed(3) + 'px ≤ ' + TOLERANCE_PX + 'px）');
