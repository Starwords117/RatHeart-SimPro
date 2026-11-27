import { CH } from "./core.js";
const ENVELOPE_MIN_POINTS = 1920;
const MAX_COLUMNS = 4096;
const PYRAMID_LEVELS = 20;
function allocColumns() {
  return { lo: new Float32Array(MAX_COLUMNS), hi: new Float32Array(MAX_COLUMNS) };
}
class MinMaxPyramid {
  levels;
  /** 已纳入的帧数 */
  length = 0;
  constructor() {
    this.levels = CH.map(() => []);
  }
  /** 由现有帧整体重建（新建实验、导入文件后帧数组被整体替换时调用） */
  reset(frames) {
    this.levels = CH.map(() => []);
    const n = frames.length;
    for (let c = 0; c < CH.length; c++) {
      const key = CH[c];
      let prevLo, prevHi;
      for (let k = 1; n > 0 && k <= PYRAMID_LEVELS; k++) {
        const count = Math.max(1, Math.ceil(n / (1 << k)));
        const level = { lo: new Float32Array(count), hi: new Float32Array(count) };
        for (let b = 0; b < count; b++) {
          if (k === 1) {
            const a = frames[b * 2][key], d = frames[b * 2 + 1]?.[key] ?? a;
            level.lo[b] = Math.min(a, d);
            level.hi[b] = Math.max(a, d);
          } else {
            const x = b * 2, y = Math.min(x + 1, prevLo.length - 1);
            level.lo[b] = Math.min(prevLo[x], prevLo[y]);
            level.hi[b] = Math.max(prevHi[x], prevHi[y]);
          }
        }
        this.levels[c][k] = level;
        prevLo = level.lo;
        prevHi = level.hi;
      }
    }
    this.length = n;
  }
  /** 追加第 index 帧（index 必须等于当前 length） */
  push(index, frame) {
    for (let c = 0; c < CH.length; c++) {
      const v = frame[CH[c]], levels = this.levels[c];
      for (let k = 1; k <= PYRAMID_LEVELS; k++) {
        const b = index >>> k;
        let level = levels[k];
        if (!level) level = levels[k] = { lo: new Float32Array(16), hi: new Float32Array(16) };
        if (b >= level.lo.length) grow(level, b);
        if ((index & (1 << k) - 1) === 0) {
          level.lo[b] = v;
          level.hi[b] = v;
        } else {
          if (v < level.lo[b]) level.lo[b] = v;
          if (v > level.hi[b]) level.hi[b] = v;
        }
      }
    }
    this.length = index + 1;
  }
  /** 第 key 通道、桶宽 2^k 的那一级（尚未建立时返回 null） */
  level(key, k) {
    return this.levels[CH.indexOf(key)]?.[k] ?? null;
  }
}
function grow(level, need) {
  let cap = level.lo.length;
  while (cap <= need) cap *= 2;
  const lo = new Float32Array(cap);
  lo.set(level.lo);
  level.lo = lo;
  const hi = new Float32Array(cap);
  hi.set(level.hi);
  level.hi = hi;
}
function columnExtrema(frames, key, start, end, plotW, out, pyramid) {
  const { lo, hi } = out;
  const cols = Math.floor(plotW);
  lo.fill(Infinity, 0, cols);
  hi.fill(-Infinity, 0, cols);
  const perColumn = (end - start) / cols;
  let level = null, size = 0, k = 0;
  if (pyramid && perColumn >= 2) {
    k = Math.min(Math.floor(Math.log2(perColumn)), PYRAMID_LEVELS - 1);
    level = pyramid.level(key, k);
    size = 1 << k;
  }
  if (!level) {
    for (let i = start; i < end; i++) {
      const v = frames[i][key];
      const c = Math.min(cols - 1, (i - start) / perColumn | 0);
      if (v < lo[c]) lo[c] = v;
      if (v > hi[c]) hi[c] = v;
    }
    return;
  }
  const half = size >> 1;
  for (let b = start >>> k, last = end - 1 >>> k; b <= last; b++) {
    const center = b * size + half;
    if (center < start || center >= end) continue;
    const c = Math.min(cols - 1, (center - start) / perColumn | 0);
    if (level.lo[b] < lo[c]) lo[c] = level.lo[b];
    if (level.hi[b] > hi[c]) hi[c] = level.hi[b];
  }
}
function drawColumns(ctx, col, plotW, left, dpr, ymin, ymax, bandH, yOf) {
  const px = (ymax - ymin) / bandH;
  const pad = 0.2 * px;
  const snapX = (c) => Math.round((left + c) * dpr) / dpr;
  const cols = Math.floor(plotW);
  let hasPrev = false, prevLo = 0, prevHi = 0;
  let runStart = -1, runY = 0, runH = 0;
  for (let c = 0; c <= cols; c++) {
    let y = 0, h = 0;
    if (c < cols && col.lo[c] <= col.hi[c]) {
      let lo = col.lo[c], hi = col.hi[c];
      if (hasPrev) {
        if (lo > prevHi + px) lo = prevHi;
        else if (hi < prevLo - px) hi = prevLo;
      }
      y = Math.floor(yOf(hi + pad) * dpr) / dpr;
      h = Math.max(1, Math.ceil(yOf(lo - pad) * dpr) / dpr - y);
    }
    if (c > 0 && c < cols && h === runH && y === runY) continue;
    if (runStart >= 0) ctx.fillRect(snapX(runStart), runY, snapX(c) - snapX(runStart), runH);
    runStart = h > 0 ? c : -1;
    runY = y;
    runH = h;
    if (c < cols) {
      hasPrev = col.lo[c] <= col.hi[c];
      prevLo = col.lo[c];
      prevHi = col.hi[c];
    }
  }
}
export {
  ENVELOPE_MIN_POINTS,
  MAX_COLUMNS,
  MinMaxPyramid,
  allocColumns,
  columnExtrema,
  drawColumns
};
