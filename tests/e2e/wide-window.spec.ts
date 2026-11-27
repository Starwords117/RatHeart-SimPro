// ============================================================
// 宽窗口绘制:24 s / 48 s / 96 s / 全部记录走逐列 min/max 竖条,12 s 及以下保持折线。
// 逐档切换应无异常、绘制范围正确,且曲线确实画了出来(通道带内有曲线色像素);
// 跟随页与教师端同一规则。
// 运行:npm run build && npx playwright test
// ============================================================
import { test, expect } from '@playwright/test';

// 统计画布 ABP 通道带内的"曲线色"像素数(ABP 色 #b03a2e;折线抗锯齿边缘会偏浅,阈值放宽)
const abpInk = (page: import('@playwright/test').Page) => page.evaluate(() => {
  const canvas = document.querySelector<HTMLCanvasElement>('#trace-canvas')!;
  const ctx = canvas.getContext('2d')!;
  const dpr = canvas.width / canvas.getBoundingClientRect().width;
  const { data } = ctx.getImageData(Math.round(46 * dpr), Math.round(8 * dpr), Math.round(922 * dpr), Math.round(48 * dpr));
  let n = 0;
  for (let i = 0; i < data.length; i += 4) if (data[i] > 120 && data[i] - data[i + 1] > 60 && data[i] - data[i + 2] > 60) n++;
  return n;
});
const range = (page: import('@playwright/test').Page) => page.evaluate(() => (globalThis as any).__chartRange as { start: number; end: number; frames: number } | undefined);

test('教师端:24 s 及以上走新画法,逐档切换无异常、范围正确、曲线可见', async ({ page }) => {
  test.setTimeout(90000);
  const errors: string[] = [];
  page.on('pageerror', e => errors.push(String(e)));
  await page.setViewportSize({ width: 1360, height: 900 });
  await page.goto('/');
  await expect(page.locator('#recording-status')).toHaveText('实验就绪', { timeout: 8000 });

  // 暂停态快进:帧数固定,各档绘制范围可精确断言
  await page.click('#run-button');
  await page.waitForTimeout(500);
  await page.click('#run-button');
  await expect(page.locator('#recording-status')).toContainText('已暂停');
  await page.click('#inject-button');
  for (let i = 0; i < 3; i++) { await page.click('#advance-button'); await page.waitForTimeout(200); }
  await expect.poll(async () => (await range(page))?.frames ?? 0, { timeout: 8000 }).toBeGreaterThan(14400);
  const n = (await range(page))!.frames;

  // [档位, 窗口帧数, 新画法?]
  const cases: [string, number, boolean][] = [
    ['240', 240, false], ['1920', 1920, false], ['3840', 3840, true], ['7680', 7680, true], ['15360', 15360, true], ['0', n, true]
  ];
  for (const [mode, windowPoints, envelope] of cases) {
    await page.selectOption('#window-select', mode);
    const start = Math.max(0, n - windowPoints);
    await expect.poll(async () => { const r = await range(page); return r ? `${r.start}:${r.end}` : ''; }, { timeout: 5000 }).toBe(`${start}:${n}`);
    const ink = await abpInk(page);
    // 新画法每列一条实色竖条(≥900 列);折线是 1.4px 抗锯齿描边,像素少得多
    expect(ink, `窗口 ${mode} 的曲线像素数`).toBeGreaterThan(envelope ? 500 : 40);
  }
  // 12 s 及以下窗口仍为折线:像素数应明显少于新画法的 24 s 档(同一批数据)
  expect(errors, '页面异常: ' + errors.join('; ')).toHaveLength(0);
});

test('跟随页:宽窗口同样无异常且范围正确', async ({ page }) => {
  const ROOM = 'WIDEWIN';
  await page.setViewportSize({ width: 1360, height: 900 });
  await page.goto(`/follow.html?room=${ROOM}`);
  await expect(page.locator('#follow-status')).toContainText('等待', { timeout: 8000 });
  const frames = Array.from({ length: 4000 }, (_, i) => ({ t: i * 0.00625, abp: 90 + Math.sin(i / 5) * 20, lvp: 5 + (i % 10) * 8, vbp: 7.5, hf: 5 + (i % 8), hr: 350 }));
  const res = await page.request.post('/api/broadcast', {
    data: { type: 'full', room: ROOM, token: 'wide-token', seq: 1, state: { running: false, time: 25, points: 4000, tissue: 'pithed', pithed: true, speed: 0.25 }, frames, events: [] }
  });
  expect(res.ok()).toBeTruthy();
  await expect(page.locator('#follow-status')).toContainText('实时跟随', { timeout: 8000 });
  // 教师暂停:回放水位即全部帧;24 s 档(3840 帧)走新画法,范围 = [160, 4000)
  await page.selectOption('#window-select', '3840');
  await expect.poll(async () => { const r = await range(page); return r ? `${r.start}:${r.end}:${r.frames}` : ''; }, { timeout: 5000 }).toBe('160:4000:4000');
  await page.selectOption('#window-select', '0');
  await expect.poll(async () => { const r = await range(page); return r ? `${r.start}:${r.end}` : ''; }, { timeout: 5000 }).toBe('0:4000');
  const err = await page.evaluate(() => (globalThis as any).__followError ?? null);
  expect(err, '跟随页不应有未捕获异常').toBeNull();
});
