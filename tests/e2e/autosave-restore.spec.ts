// ============================================================
// 自动保存链路:worker 内打包最近子样本(compact 消息)→ 写入 localStorage 的
// ratheart-autosave v2 紧凑格式 → 刷新后自动恢复,帧数与保存时一致。
// ============================================================
import { test, expect } from '@playwright/test';

test('自动保存:写入 v2 紧凑格式,刷新后恢复', async ({ page }) => {
  test.setTimeout(60000);
  const errors: string[] = [];
  page.on('pageerror', e => errors.push(String(e)));
  const KEY = 'ratheart-simpro-session-v1';
  await page.goto('/');
  await expect(page.locator('#recording-status')).toHaveText('实验就绪', { timeout: 8000 });
  await page.click('#run-button');
  await expect(page.locator('#recording-status')).toContainText('记录中');
  await page.waitForTimeout(1500);                       // 默认速度约 40 帧/秒
  await page.click('#inject-button');                    // 带一条给药事件一起保存
  await page.click('#advance-button');                   // 快进 30 s = +4800 帧,让存档有实际数据量
  await expect.poll(() => page.evaluate(() => (globalThis as any).__chartRange?.frames ?? 0), { timeout: 5000 }).toBeGreaterThan(4800);
  // 触发"页面转入后台"的立即保存(不必等 20 s 定时器)
  await page.evaluate(() => {
    Object.defineProperty(document, 'visibilityState', { value: 'hidden', configurable: true });
    document.dispatchEvent(new Event('visibilitychange'));
  });
  await expect.poll(() => page.evaluate(k => localStorage.getItem(k) ?? '', KEY), { timeout: 5000 }).not.toBe('');

  const saved = await page.evaluate(k => JSON.parse(localStorage.getItem(k)!), KEY);
  expect(saved.format).toBe('ratheart-autosave');
  expect(saved.version).toBe(2);
  expect(saved.traceLen).toBeGreaterThan(4800);
  expect(saved.events.length).toBeGreaterThanOrEqual(2);  // 新建实验 + 给药
  // base64 解出 traceLen × 5 通道的 int16
  const bytes = Buffer.from(saved.traceB64, 'base64');
  expect(bytes.length).toBe(saved.traceLen * 10);
  expect(typeof saved.modelVersion).toBe('string');

  // 刷新 → 自动恢复为暂停态,帧数与保存的一致
  await page.reload();
  await expect(page.locator('#recording-status')).toContainText('已暂停', { timeout: 8000 });
  await page.selectOption('#window-select', '0');
  await expect.poll(() => page.evaluate(() => (globalThis as any).__chartRange?.frames ?? 0), { timeout: 5000 }).toBe(saved.traceLen);
  expect(await page.evaluate(k => localStorage.getItem(k) ?? '', KEY)).not.toBe('');   // 恢复不清存档
  expect(errors, '页面异常: ' + errors.join('; ')).toHaveLength(0);
});
