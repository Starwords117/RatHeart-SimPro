// ============================================================
// 波形绘制工具：宽窗口的「逐像素列 min/max」包络。
// 折线描边在没有 GPU 的机器上由 CPU 软件光栅化，几千个折返点组成的锯齿路径
// 一帧要几十毫秒；同样的数据画成逐列 1px 竖条（fillRect）只需其 1/20，
// 且每列给出真实的最大/最小值。24 s 及以上的窗口用它，12 s 及以下保持折线外观不变。
// ============================================================

import { CH } from './core.js';
import type { ChannelId, Frame } from './core.js';

/** 超过 12 s 的窗口（24 s / 48 s / 96 s / 全部记录）改用逐列包络；12 s 及以下保持折线不变 */
export const ENVELOPE_MIN_POINTS = 1920;
/** 列缓冲容量（4K 宽屏足够）；像素列数超出时调用方回退折线 */
export const MAX_COLUMNS = 4096;
/** 金字塔层数上限：单桶最多 2^20 帧 */
const PYRAMID_LEVELS = 20;

export interface ColumnExtrema { lo: Float32Array; hi: Float32Array; }
interface Level { lo: Float32Array; hi: Float32Array; }

export function allocColumns(): ColumnExtrema {
  return { lo: new Float32Array(MAX_COLUMNS), hi: new Float32Array(MAX_COLUMNS) };
}

// ------------------------------------------------------------
// 多分辨率 min/max 金字塔：第 k 级每桶 2^k 帧的 min/max。
// 新帧到达时每级 O(1) 增量维护；任意窗口的逐列极值只读 ≤2×列数 个桶，
// 不再随帧数线性增长（此前「全部记录」每次重绘都全量扫描所有帧）。
// ------------------------------------------------------------
export class MinMaxPyramid {
  private levels: Level[][];
  /** 已纳入的帧数 */
  length = 0;

  constructor() {
    this.levels = CH.map(() => []);
  }

  /** 由现有帧整体重建（新建实验、导入文件后帧数组被整体替换时调用） */
  reset(frames: readonly Frame[]): void {
    this.levels = CH.map(() => []);
    const n = frames.length;
    for (let c = 0; c < CH.length; c++) {
      const key = CH[c];
      let prevLo: Float32Array | undefined, prevHi: Float32Array | undefined;
      // 层级范围与逐帧 push 保持一致(只要有帧就建满全部层级):此后新帧到达时
      // 不致懒创建出一层没有初值的桶
      for (let k = 1; n > 0 && k <= PYRAMID_LEVELS; k++) {
        const count = Math.max(1, Math.ceil(n / (1 << k)));
        const level: Level = { lo: new Float32Array(count), hi: new Float32Array(count) };
        for (let b = 0; b < count; b++) {
          if (k === 1) {
            const a = frames[b * 2][key], d = frames[b * 2 + 1]?.[key] ?? a;
            level.lo[b] = Math.min(a, d); level.hi[b] = Math.max(a, d);
          } else {
            // 逐级两两合并下一级；末桶为奇数时重复自己
            const x = b * 2, y = Math.min(x + 1, prevLo!.length - 1);
            level.lo[b] = Math.min(prevLo![x], prevLo![y]); level.hi[b] = Math.max(prevHi![x], prevHi![y]);
          }
        }
        this.levels[c][k] = level; prevLo = level.lo; prevHi = level.hi;
      }
    }
    this.length = n;
  }

  /** 追加第 index 帧（index 必须等于当前 length） */
  push(index: number, frame: Frame): void {
    for (let c = 0; c < CH.length; c++) {
      const v = frame[CH[c]], levels = this.levels[c];
      for (let k = 1; k <= PYRAMID_LEVELS; k++) {
        const b = index >>> k;
        let level = levels[k];
        if (!level) level = levels[k] = { lo: new Float32Array(16), hi: new Float32Array(16) };
        if (b >= level.lo.length) grow(level, b);
        if ((index & ((1 << k) - 1)) === 0) { level.lo[b] = v; level.hi[b] = v; }
        else { if (v < level.lo[b]) level.lo[b] = v; if (v > level.hi[b]) level.hi[b] = v; }
      }
    }
    this.length = index + 1;
  }

  /** 第 key 通道、桶宽 2^k 的那一级（尚未建立时返回 null） */
  level(key: ChannelId, k: number): Level | null {
    return this.levels[CH.indexOf(key)]?.[k] ?? null;
  }
}

function grow(level: Level, need: number): void {
  let cap = level.lo.length;
  while (cap <= need) cap *= 2;
  const lo = new Float32Array(cap); lo.set(level.lo); level.lo = lo;
  const hi = new Float32Array(cap); hi.set(level.hi); level.hi = hi;
}

/**
 * 第 key 通道在帧区间 [start,end) 内按像素列求 min/max，写入 out.lo / out.hi 的 [0,plotW)。
 * 给出金字塔且每列 ≥2 帧时读金字塔（成本只与列数有关）；否则直接扫帧。
 */
export function columnExtrema(frames: readonly Frame[], key: ChannelId, start: number, end: number, plotW: number,
                               out: ColumnExtrema, pyramid?: MinMaxPyramid): void {
  const { lo, hi } = out;
  const cols = Math.floor(plotW);           // 画布宽度可能是小数:列下标必须为整数
  lo.fill(Infinity, 0, cols); hi.fill(-Infinity, 0, cols);
  const perColumn = (end - start) / cols;
  let level: Level | null = null, size = 0, k = 0;
  if (pyramid && perColumn >= 2) {
    // 取最细的一级使每桶不超过一列：2^k ≤ 每列帧数 < 2^(k+1)
    k = Math.min(Math.floor(Math.log2(perColumn)), PYRAMID_LEVELS - 1);
    level = pyramid.level(key, k);
    size = 1 << k;
  }
  if (!level) {
    for (let i = start; i < end; i++) {
      const v = frames[i][key];
      const c = Math.min(cols - 1, ((i - start) / perColumn) | 0);
      if (v < lo[c]) lo[c] = v;
      if (v > hi[c]) hi[c] = v;
    }
    return;
  }
  // 桶归到其中心所在的列；中心落在窗口外的边缘桶丢弃
  const half = size >> 1;
  for (let b = start >>> k, last = (end - 1) >>> k; b <= last; b++) {
    const center = b * size + half;
    if (center < start || center >= end) continue;
    const c = Math.min(cols - 1, ((center - start) / perColumn) | 0);
    if (level.lo[b] < lo[c]) lo[c] = level.lo[b];
    if (level.hi[b] > hi[c]) hi[c] = level.hi[b];
  }
}

/**
 * 把逐列极值画成竖条：每列一条 1px 宽、覆盖 [lo,hi] 的矩形，相邻同高的列合并为
 * 一次 fillRect。边界对齐设备像素保持锐利；相邻列取值范围不相接（陡升/陡降沿）
 * 时延伸当前列补上连接段，避免出现断点。
 */
export function drawColumns(ctx: CanvasRenderingContext2D, col: ColumnExtrema, plotW: number, left: number, dpr: number,
                            ymin: number, ymax: number, bandH: number, yOf: (v: number) => number): void {
  const px = (ymax - ymin) / bandH;          // 每像素代表的量
  const pad = 0.2 * px;                      // 略加粗，与 1.4px 折线观感接近
  const snapX = (c: number) => Math.round((left + c) * dpr) / dpr;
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
    runStart = h > 0 ? c : -1; runY = y; runH = h;
    if (c < cols) { hasPrev = col.lo[c] <= col.hi[c]; prevLo = col.lo[c]; prevHi = col.hi[c]; }
  }
}
