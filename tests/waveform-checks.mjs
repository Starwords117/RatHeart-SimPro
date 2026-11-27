// ============================================================
// 波形绘制工具核验（宽窗口逐列 min/max 包络）：
//  1) min/max 金字塔：逐帧增量 == 逐桶暴力计算；整体重建 == 逐帧增量
//  2) 逐列极值：直接扫帧覆盖每一帧；金字塔路径 == 按同一归列规则的暴力计算
//  3) 竖条绘制：边界不出带、同高相邻列合并、陡变处补连接段、小数 dpr 对齐设备像素
//  4) compactTrace：与 .rat 导出同一编码；截尾长度正确；可按自动保存格式还原
// 运行前先 npm run build（测试导入 dist/）。
// ============================================================
import { Experiment, CH_SCALE, CH } from '../dist/core.js';
import { MinMaxPyramid, allocColumns, columnExtrema, drawColumns, ENVELOPE_MIN_POINTS } from '../dist/waveform.js';

const results = [];
const record = (name, passed, actual, expected) => { results.push({ name, passed, actual, expected }); };
const ok = (name, cond, actual = cond, expected = true) => record(name, !!cond, actual, expected);

// 确定性伪随机帧
let seed = 20261127;
const rnd = () => (seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff;
const mkFrames = n => Array.from({ length: n }, (_, i) => ({
  t: i * 0.00625, abp: 60 + 80 * Math.abs(Math.sin(i / 9)) + rnd() * 3, lvp: rnd() < 0.04 ? 150 + rnd() * 60 : rnd() * 6,
  vbp: 7 + rnd(), hf: rnd() < 0.04 ? 8 + rnd() * 10 : rnd() * 0.5, hr: 340 + rnd() * 20
}));

// ---------- 1) 金字塔 ----------
{
  const frames = mkFrames(10003);
  const inc = new MinMaxPyramid();
  frames.forEach((f, i) => inc.push(i, f));
  let worst = 0, checked = 0;
  for (let k = 1; k <= 14; k++) {
    const size = 1 << k, count = Math.ceil(frames.length / size);
    for (const key of CH) {
      const level = inc.level(key, k);
      ok(`金字塔 ${key} 第 ${k} 级已建立`, !!level && level.lo.length >= count, level?.lo.length, `>=${count}`);
      for (let b = 0; b < count; b++) {
        let lo = Infinity, hi = -Infinity;
        for (let i = b * size; i < Math.min(frames.length, (b + 1) * size); i++) { lo = Math.min(lo, frames[i][key]); hi = Math.max(hi, frames[i][key]); }
        worst = Math.max(worst, Math.abs(level.lo[b] - lo) / Math.max(1, Math.abs(lo)), Math.abs(level.hi[b] - hi) / Math.max(1, Math.abs(hi)));
        checked++;
      }
    }
  }
  ok('金字塔：逐帧增量 == 逐桶暴力计算（含末尾未满桶）', worst < 1e-6, `最大相对误差 ${worst.toExponential(2)}（${checked} 桶）`, '< 1e-6');
  ok('金字塔：长度计数', inc.length === frames.length, inc.length, frames.length);

  // 只比较有效桶的值:增量路径的数组容量按 2 的幂增长,与重建的精确容量不同
  const sameAs = (a, b, n) => {
    for (let k = 1; k <= 20; k++) for (const key of CH) {
      const x = a.level(key, k), y = b.level(key, k);
      const count = Math.max(1, Math.ceil(n / (1 << k)));
      if (n === 0) { if (x || y) return false; continue; }        // 空表:两边都不应有任何层级
      if (!x || !y) return false;
      for (let i = 0; i < count; i++) if (x.lo[i] !== y.lo[i] || x.hi[i] !== y.hi[i]) return false;
    }
    return true;
  };
  const rebuilt = new MinMaxPyramid();
  rebuilt.reset(frames);
  ok('金字塔：整体重建（导入/新建后）== 逐帧增量', sameAs(inc, rebuilt, frames.length));
  for (const n of [0, 1, 2, 3, 5, 17]) {
    const fr = mkFrames(n);                                       // 两边必须用同一组帧
    const p = new MinMaxPyramid(); p.reset(fr);
    const q = new MinMaxPyramid(); fr.forEach((f, i) => q.push(i, f));
    ok(`金字塔：边界长度 n=${n} 重建 == 增量`, p.length === n && q.length === n && sameAs(p, q, n));
  }
  // 重建后继续追加:结果必须与从头逐帧增量完全一致(覆盖"重建后懒创建层级"的情形)
  // 追加到 306 帧,越过 2^k 各级桶边界(旧实现会在此懒创建出没有初值的层)
  const base = mkFrames(6);
  const grown = new MinMaxPyramid(); grown.reset(base);
  const whole = new MinMaxPyramid(); base.forEach((f, i) => whole.push(i, f));
  for (let i = 0; i < 300; i++) { const f = mkFrames(1)[0]; grown.push(grown.length, f); whole.push(whole.length, f); }
  ok('金字塔：重建后再逐帧追加 == 一次逐帧增量到底', sameAs(grown, whole, whole.length));
}

// ---------- 2) 逐列极值 ----------
{
  const frames = mkFrames(30011);
  const pyramid = new MinMaxPyramid(); pyramid.reset(frames);
  const col = allocColumns();
  // 直接扫帧：每一帧的值都落在所在列的 [lo,hi] 内
  let covered = true, unionOk = true;
  for (const plotW of [600, 922, 1540, 3840]) {
    for (const [start, end] of [[0, frames.length], [7777, 20000], [29000, 30011], [0, 2]]) {
      columnExtrema(frames, 'abp', start, end, plotW, col);
      const cols = Math.floor(plotW), per = (end - start) / cols;
      let lo = Infinity, hi = -Infinity;
      for (let i = start; i < end; i++) {
        const v = frames[i].abp, c = Math.min(cols - 1, ((i - start) / per) | 0);
        const tol = 1e-5 * Math.max(1, Math.abs(v));                // 列缓冲为 Float32,留舍入容差
        if (v < col.lo[c] - tol || v > col.hi[c] + tol) covered = false;
        lo = Math.min(lo, v); hi = Math.max(hi, v);
      }
      let cLo = Infinity, cHi = -Infinity;                                   // 缓冲复用:只看本次填充的列
      for (let c = 0; c < cols; c++) { cLo = Math.min(cLo, col.lo[c]); cHi = Math.max(cHi, col.hi[c]); }
      if (Math.abs(cLo - lo) > 1e-4 || Math.abs(cHi - hi) > 1e-4) unionOk = false;
    }
  }
  ok('逐列极值（直接扫帧）：每一帧都被所在列的 [min,max] 覆盖', covered);
  ok('逐列极值（直接扫帧）：各列并集 == 窗口真实极值', unionOk);

  // 金字塔路径：== 用暴力算出的桶按同一「桶中心归列」规则得到的结果，且无空列
  const brute = (key, start, end, plotW) => {
    const cols = Math.floor(plotW), per = (end - start) / cols;
    let k = 1; while ((1 << (k + 1)) <= per) k++;
    const size = 1 << k, half = size >> 1;
    const lo = new Float64Array(cols).fill(Infinity), hi = new Float64Array(cols).fill(-Infinity);
    for (let b = start >>> k, last = (end - 1) >>> k; b <= last; b++) {
      const center = b * size + half;
      if (center < start || center >= end) continue;
      const c = Math.min(cols - 1, ((center - start) / per) | 0);
      for (let i = b * size; i < Math.min(frames.length, (b + 1) * size); i++) { lo[c] = Math.min(lo[c], frames[i][key]); hi[c] = Math.max(hi[c], frames[i][key]); }
    }
    return { lo, hi };
  };
  let same = true, noGaps = true;
  for (const plotW of [600, 922, 1540]) for (const [start, end] of [[0, frames.length], [7777, 20000], [1, 3841], [12345, 12450]]) {
    if (end - start <= ENVELOPE_MIN_POINTS) continue;
    for (const key of CH) {
      columnExtrema(frames, key, start, end, plotW, col, pyramid);
      const ref = brute(key, start, end, plotW);
      for (let c = 0; c < Math.floor(plotW); c++) {
        if (!(col.lo[c] <= col.hi[c])) noGaps = false;
        // 边缘半桶以内的帧允许被丢弃，其余必须一致（Float32 精度）
        const tol = 1e-4 * Math.max(1, Math.abs(ref.hi[c]));
        if (Math.abs(col.lo[c] - ref.lo[c]) > tol || Math.abs(col.hi[c] - ref.hi[c]) > tol) same = false;
      }
    }
  }
  ok('逐列极值（金字塔路径）：== 暴力桶 + 同一归列规则', same);
  ok('逐列极值（金字塔路径）：无空列', noGaps);
}

// ---------- 3) 竖条绘制 ----------
{
  const fake = () => ({ rects: [], fillRect(x, y, w, h) { this.rects.push([x, y, w, h]); } });
  const identity = { lo: new Float32Array(4096), hi: new Float32Array(4096) };
  // 线性映射:bandTop=50, bandH=100, 0..100 → 每像素 1 个单位
  const yOf = v => 50 + 100 - v;

  // 平直段:相邻同高列合并
  identity.lo.fill(40, 0, 922); identity.hi.fill(41, 0, 922);
  let ctx = fake(); drawColumns(ctx, identity, 922, 46, 1, 0, 100, 100, yOf);
  ok('竖条：相邻同高列合并为一次 fillRect', ctx.rects.length === 1 && ctx.rects[0][2] === 922, ctx.rects.length, 1);
  ok('竖条：至少 1px 高(细线可见)', ctx.rects[0][3] >= 1, ctx.rects[0][3], '>=1');

  // 陡升沿:两列取值范围不相接 → 当前列延伸到前一列,补上连接段
  identity.lo.fill(40, 0, 922); identity.hi.fill(41, 0, 922);
  identity.lo[0] = 10; identity.hi[0] = 12; identity.lo[1] = 80; identity.hi[1] = 82;
  ctx = fake(); drawColumns(ctx, identity, 3, 46, 1, 0, 100, 100, yOf);
  // 第 2 根竖条(列 1)应从 ~12 一路画到 ~82:高度约 70
  const col1 = ctx.rects.find(r => r[0] === 47);
  ok('竖条：陡升沿补连接段(不断线)', !!col1 && col1[3] > 60, col1?.[3], '>60');

  // 边界:所有矩形都落在绘图区内
  const col = allocColumns();
  const frames = mkFrames(9000);
  const pyramid = new MinMaxPyramid(); pyramid.reset(frames);
  let inside = true;
  for (const key of CH) {
    columnExtrema(frames, key, 0, frames.length, 922, col, pyramid);
    const ymax = Math.max(100, col.hi.reduce((a, b) => Math.max(a, b), -Infinity) * 1.15);
    const c2 = fake();
    drawColumns(c2, col, 922, 46, 2, 0, ymax, 48, v => 8 + 48 - v / ymax * 48);
    // 上下沿允许越出通道带 ≤1px(取整所致,绘制时由通道带裁剪)
    for (const [x, y, w, h] of c2.rects) if (x < 46 || x + w > 46 + 922 + 1e-9 || y < 8 - 1 || y + h > 8 + 48 + 1 || w <= 0 || h < 1) inside = false;
  }
  ok('竖条：全部落在通道带内且尺寸为正', inside);

  // 小数 dpr:列边界对齐设备像素
  identity.lo.fill(40, 0, 4096); identity.hi.fill(41, 0, 4096);
  ctx = fake(); drawColumns(ctx, identity, 10, 46, 1.5, 0, 100, 100, yOf);
  const edges = [ctx.rects[0][0], ctx.rects[0][0] + ctx.rects[0][2]];
  ok('竖条：小数 dpr 下左右边界对齐设备像素', edges.every(e => Math.abs(e * 1.5 - Math.round(e * 1.5)) < 1e-9), edges.map(e => e * 1.5), '整数设备像素');
}

// ---------- 4) compactTrace ----------
{
  const e = new Experiment(true, 42, false);
  e.advance(5);                                   // 800 帧
  const rat = new Int16Array(e.exportRAT().slice(20400));
  const full = e.compactTrace();
  ok('compactTrace：与 .rat 导出的波形段逐字节一致', full.traceLen === 800 && rat.every((v, i) => v === full.data[i]));
  const tail = e.compactTrace(300);
  ok('compactTrace：截取最近 N 帧', tail.traceLen === 300 && full.data.subarray(500 * 5).every((v, i) => v === tail.data[i]));
  // 自动保存还原(decodeAutosave 同款):int16 × 标度
  let worst = 0;
  for (let i = 0; i < 800; i++) {
    const f = e.trace[i];
    for (const [j, key] of CH.entries()) worst = Math.max(worst, Math.abs(full.data[i * 5 + j] * CH_SCALE[key] - f[key]) / CH_SCALE[key]);
  }
  ok('compactTrace：还原误差 ≤ 半个量化步(与 .rat 同精度)', worst <= 0.5 + 1e-9, worst, '<=0.5 LSB');
}

// ---------- 汇总 ----------
const passed = results.filter(r => r.passed).length;
console.log(JSON.stringify({ checks: results.length, passed, failed: results.length - passed }, null, 0));
for (const r of results.filter(r => !r.passed)) console.error(`FAIL ${r.name}\n  actual=${JSON.stringify(r.actual)} expected=${JSON.stringify(r.expected)}`);
process.exitCode = passed === results.length ? 0 : 1;
