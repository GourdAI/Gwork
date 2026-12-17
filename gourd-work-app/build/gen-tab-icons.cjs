'use strict';
/*
 * 底栏「定时任务 / 发现」图标生成器（产物已入库；改形状/色值后重跑覆盖）
 *   node build/gen-tab-icons.cjs            # 只写 static/tab-icons/*.png
 *   node build/gen-tab-icons.cjs --preview  # 另出 build/tab-icons-preview.png 供肉眼验收
 *
 * 为什么是 PNG 而不是字体图标：项目 iconfont.ttf 只有 18 个字形（键盘/菜单/文件夹/相机…），
 * 没有时钟与指南针；rice-ui 字体里的 calendar（格子日历）/ trend（柱状趋势图）语义不对口，
 * 正是用户说的「太丑了」。
 * 桌面端「定时任务」用的是 feather clock，本脚本按同一套 feather 几何（24×24 viewBox、
 * 圆头圆角笔画）光栅化，移动端与桌面端语义/观感对齐。
 *
 * 状态与底栏其余页签同口径：未选中 = 线性（--color-text-tertiary），
 * 选中 = 实底镂空（--color-text），与「任务」页签 comments → comments-fill 的
 * 「线性 → 实心」切换一致。颜色【直接从 styles/theme.scss 读取】不在本文件写死
 * （AGENTS.md 9.2：色值只维护在色板一处），亮暗各一套共 8 张；
 * UCSS 没有 image tint / filter，按主题选图是唯一可靠做法。
 * 96px 源图（样式里 23px 显示，4 倍以上超采样），高 DPI 不糊。
 */
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');

const APP = path.join(__dirname, '..');
const OUT_DIR = path.join(APP, 'static', 'tab-icons');
const PREVIEW = path.join(__dirname, 'tab-icons-preview.png');
const WANT_PREVIEW = process.argv.includes('--preview');
const SIZE = 96;        // 输出像素
const VIEW = 24;        // viewBox 边长
/*
 * 笔画宽 = 1.55（viewBox24 单位）。
 * 【2026-12-14 用户报障「定时任务/发现的线条比任务/我的粗，看起来怪怪的」】
 * 原值 2.1 是「凭感觉略加粗」，实际比同排字体图标粗了 37%。改为按【实测】对齐：
 * 底栏 23px 显示下，riceIcon.ttf 里 comments / user / comments-fill 三个字形的
 * 笔画宽度（扫描线填充后取游程长度 p25）分别是 1.46 / 1.49 / 1.57px，
 * 折算回 viewBox24 即 1.52 / 1.56 / 1.64 —— 取中值 1.55。
 * 量法与数据见 build/tmp-probe/measure-icon-stroke.cjs（探针，量完即删）；
 * 防回归锁在 build/verify-tab-icon-weight.cjs：它同时量字体与【已生成的 PNG 像素】，
 * 两边对不上就红 —— 只钉常量的话，改字体或改 RING_R 都不会被发现。
 */
const STROKE = 1.55;
const HALF = STROKE / 2;
const RING_R = 10.4;    // 圆环中心线半径（+ HALF 后外缘 11.175，墨迹直径 22.35 → 21.4px，
                        // 与字体字形墨迹 20.87~21.81px 同量级）
const SS = 4;           // 每像素 4×4 超采样

/* 主题色从 styles/theme.scss 的 $theme-palette 解析，绝不在此写死第二份。
   【2026-12-14 code review 缺陷 ①】旧实现用 indexOf("'light': (") 定位后一路 slice 到文件末尾
   再取首个 token 匹配 —— 定位只锚住了色板起点、没有锚住终点：
     · 注释里只要出现 "'dark': (" 字样（说明性注释完全可能写「dark 色板以 'dark': ( 开头」）
       就可能定位到错误位置；
     · light 色板缺某个 token 时会越过边界、从 dark 色板里静默取到同名字段，
       于是「亮色图标」被烘焙成暗色值，且产物仍是合法 PNG、回归锁照过 —— 纯静默错色。
   现在从色板自己的圆括号起点按【圆括号】配平切出该色板块（色板是 '(...)' 包裹，
   块内注释里的圆括号不影响配平；但必须是圆括号——用花括号配平会一路吞到后面的
   @each 校验块，实测把 dark 色板和 @error 一起圈进来，等于没修）。
   取不到 / 缺字段一律抛错中断：宁可不出图，也不出坏图。 */
function paletteBlock(theme) {
  const src = fs.readFileSync(path.join(APP, 'styles', 'theme.scss'), 'utf8');
  const key = "'" + theme + "': (";
  const start = src.indexOf(key);
  if (start === -1) throw new Error('theme.scss: 未找到 ' + theme + ' 色板');
  let depth = 0;
  for (let i = start + key.length - 1; i < src.length; i++) {
    const c = src[i];
    if (c === '(') depth++;
    else if (c === ')') {
      depth--;
      if (depth === 0) return src.slice(start, i + 1);
    }
  }
  throw new Error('theme.scss: ' + theme + ' 色板圆括号不配平');
}
function paletteColor(theme, token) {
  const m = paletteBlock(theme).match(new RegExp("'" + token + "':\\s*(#[0-9a-fA-F]{6})"));
  if (m == null) throw new Error('theme.scss: ' + theme + '.' + token + ' 未找到');
  return m[1].toLowerCase();
}
const COLORS = {
  'off': paletteColor('light', 'text-tertiary'),
  'on': paletteColor('light', 'text'),
  'off-dark': paletteColor('dark', 'text-tertiary'),
  'on-dark': paletteColor('dark', 'text')
};

function circleSegs(cx, cy, r, n = 180) {
  const segs = [];
  for (let i = 0; i < n; i++) {
    const a0 = (i / n) * Math.PI * 2, a1 = ((i + 1) / n) * Math.PI * 2;
    segs.push([cx + r * Math.cos(a0), cy + r * Math.sin(a0), cx + r * Math.cos(a1), cy + r * Math.sin(a1)]);
  }
  return segs;
}
function polySegs(pts, close) {
  const segs = [];
  for (let i = 0; i < pts.length - 1; i++) segs.push([pts[i][0], pts[i][1], pts[i + 1][0], pts[i + 1][1]]);
  if (close) segs.push([pts[pts.length - 1][0], pts[pts.length - 1][1], pts[0][0], pts[0][1]]);
  return segs;
}
function distToSeg(px, py, s) {
  const [x0, y0, x1, y1] = s;
  const dx = x1 - x0, dy = y1 - y0;
  const len2 = dx * dx + dy * dy;
  let t = len2 === 0 ? 0 : ((px - x0) * dx + (py - y0) * dy) / len2;
  t = Math.max(0, Math.min(1, t));
  return Math.hypot(px - (x0 + t * dx), py - (y0 + t * dy));
}
function inPoly(px, py, pts) {
  let inside = false;
  for (let i = 0, j = pts.length - 1; i < pts.length; j = i++) {
    const [xi, yi] = pts[i], [xj, yj] = pts[j];
    if ((yi > py) !== (yj > py) && px < ((xj - xi) * (py - yi)) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}

/* ---- 形状定义（viewBox 坐标）---- */
const RING = circleSegs(12, 12, RING_R);
const HANDS_PTS = [[12, 6.2], [12, 12], [15.9, 14.1]];                        // feather clock 指针
const NEEDLE_PTS = [[16.6, 7.4], [14.4, 14.4], [7.4, 16.6], [9.6, 9.6]];     // feather compass 菱形指针

/** 线性版：圆环 + 指针（指针为描边折线/闭合菱形） */
const OUTLINE = {
  clock: RING.concat(polySegs(HANDS_PTS, false)),
  compass: RING.concat(polySegs(NEEDLE_PTS, true))
};
/** 实底版：圆盘实底 + 指针镂空（时钟镂空指针笔画，指南针镂空整个菱形） */
const SOLID = {
  clock: { disc: true, holeStroke: polySegs(HANDS_PTS, false), holePoly: null },
  compass: { disc: true, holeStroke: null, holePoly: NEEDLE_PTS }
};

/** 逐像素 4×4 超采样求覆盖率（0~1），返回 Float32Array */
function coverage(insideFn) {
  const cov = new Float32Array(SIZE * SIZE);
  const scale = SIZE / VIEW;
  for (let y = 0; y < SIZE; y++) {
    for (let x = 0; x < SIZE; x++) {
      let hit = 0;
      for (let sy = 0; sy < SS; sy++) {
        for (let sx = 0; sx < SS; sx++) {
          const vx = (x + (sx + 0.5) / SS) / scale;
          const vy = (y + (sy + 0.5) / SS) / scale;
          if (insideFn(vx, vy)) hit++;
        }
      }
      cov[y * SIZE + x] = hit / (SS * SS);
    }
  }
  return cov;
}
const strokeInside = (segs, half) => (vx, vy) => {
  for (const s of segs) if (distToSeg(vx, vy, s) <= half) return true;
  return false;
};
const discInside = (vx, vy) => Math.hypot(vx - 12, vy - 12) <= RING_R + HALF;

function outlineCoverage(name) {
  return coverage(strokeInside(OUTLINE[name], HALF));
}
function solidCoverage(name) {
  const def = SOLID[name];
  const base = coverage(discInside);
  const hole = def.holePoly != null
    ? coverage((vx, vy) => inPoly(vx, vy, def.holePoly))
    : coverage(strokeInside(def.holeStroke, HALF));
  const out = new Float32Array(SIZE * SIZE);
  for (let i = 0; i < out.length; i++) out[i] = base[i] * (1 - hole[i]);
  return out;
}

/* ---- PNG 编码 ---- */
let crcTable = null;
function crc32(buf) {
  if (!crcTable) {
    crcTable = new Int32Array(256);
    for (let i = 0; i < 256; i++) { let c = i; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; crcTable[i] = c; }
  }
  let c = -1;
  for (let i = 0; i < buf.length; i++) c = crcTable[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return c ^ -1;
}
function png(file, W, H, rgba) {
  const raw = Buffer.alloc((W * 4 + 1) * H);
  for (let y = 0; y < H; y++) {
    raw[y * (W * 4 + 1)] = 0;
    rgba.copy(raw, y * (W * 4 + 1) + 1, y * W * 4, (y + 1) * W * 4);
  }
  const chunk = (type, data) => {
    const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
    const td = Buffer.concat([Buffer.from(type, 'ascii'), data]);
    const crcBuf = Buffer.alloc(4); crcBuf.writeUInt32BE(crc32(td) >>> 0);
    return Buffer.concat([len, td, crcBuf]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(W, 0); ihdr.writeUInt32BE(H, 4); ihdr[8] = 8; ihdr[9] = 6;
  fs.writeFileSync(file, Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(raw, { level: 9 })), chunk('IEND', Buffer.alloc(0))
  ]));
}
const hex = (h) => [parseInt(h.slice(1, 3), 16), parseInt(h.slice(3, 5), 16), parseInt(h.slice(5, 7), 16)];

/* 形状只光栅化一次，四个配色共用 */
const COV = {};
for (const name of Object.keys(OUTLINE)) {
  COV[name + '-off'] = outlineCoverage(name);
  COV[name + '-on'] = solidCoverage(name);
}

fs.mkdirSync(OUT_DIR, { recursive: true });
const written = [];
for (const name of Object.keys(OUTLINE)) {
  for (const [variant, color] of Object.entries(COLORS)) {
    const key = name + '-' + variant.replace(/-dark$/, '');
    const cov = COV[key];
    const rgb = hex(color);
    const rgba = Buffer.alloc(SIZE * SIZE * 4);
    for (let i = 0; i < cov.length; i++) {
      rgba[i * 4] = rgb[0]; rgba[i * 4 + 1] = rgb[1]; rgba[i * 4 + 2] = rgb[2];
      rgba[i * 4 + 3] = Math.round(cov[i] * 255);
    }
    const file = path.join(OUT_DIR, `${name}-${variant}.png`);
    png(file, SIZE, SIZE, rgba);
    written.push(path.basename(file) + ' ' + fs.statSync(file).size + 'B');
  }
}
console.log('written:\n  ' + written.join('\n  '));
if (!WANT_PREVIEW) process.exit(0);

/* ---- 预览：上行亮底、下行暗底，各「未选中 / 选中」两态，按真实显示尺寸 24px 与放大 96px 各出一组 ---- */
{
  const CELL = SIZE + 24, COLS = 4, ROWS = 2;
  const W = CELL * COLS, H = CELL * ROWS;
  const buf = Buffer.alloc(W * H * 4);
  const BG = ['#ffffff', '#121212'];
  const order = ['off', 'on', 'off', 'on'];
  for (let row = 0; row < ROWS; row++) {
    const bg = hex(BG[row]);
    for (let y = 0; y < CELL; y++) for (let x = 0; x < W; x++) {
      const i = ((row * CELL + y) * W + x) * 4;
      buf[i] = bg[0]; buf[i + 1] = bg[1]; buf[i + 2] = bg[2]; buf[i + 3] = 255;
    }
    for (let col = 0; col < COLS; col++) {
      const name = col < 2 ? 'clock' : 'compass';
      const variant = order[col] + (row === 1 ? '-dark' : '');
      const cov = COV[name + '-' + order[col]];
      const rgb = hex(COLORS[variant]);
      const ox = col * CELL + 12, oy = row * CELL + 12;
      for (let y = 0; y < SIZE; y++) for (let x = 0; x < SIZE; x++) {
        const a = cov[y * SIZE + x];
        const di = ((oy + y) * W + ox + x) * 4;
        for (let k = 0; k < 3; k++) buf[di + k] = Math.round(rgb[k] * a + buf[di + k] * (1 - a));
      }
    }
  }
  png(PREVIEW, W, H, buf);
  console.log('preview: ' + PREVIEW);
}
