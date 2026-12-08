/** 独立审阅列不得受文件列表和输入区高度影响；窄屏保留页面上下文。 */
import { test, expect } from '@playwright/test';

test('partial results remain explicit across themes, narrow layouts and keyboard review', async ({
  page,
}) => {
  await page.route('**/turn-changes-fixture', (route) =>
    route.fulfill({
      contentType: 'text/html',
      body: '<!doctype html><html><head><meta charset="utf-8"></head><body><main></main><script type="module" src="/tests/browser/turn-changes-fixture.ts"></script></body></html>',
    }),
  );
  await page.goto('/turn-changes-fixture');
  await page.getByRole('button', { name: '部分统计轮次', exact: true }).click();
  await page.getByRole('button', { name: /^变更/ }).click();
  await expect(page.getByLabel('已精确统计部分')).toHaveText('+1−1');
  const file = page.getByRole('button', { name: /large.ts/ });
  await expect(file).toHaveText(/无法精确统计/);
  for (const theme of ['light', 'dark']) {
    await page.evaluate(
      (theme) => (document.documentElement.dataset.theme = theme),
      theme,
    );
    for (const width of [1500, 480]) {
      await page.setViewportSize({ width, height: 900 });
      await expect(
        page
          .getByRole('region', { name: '变更文件', exact: true })
          .getByRole('status'),
      ).toContainText('部分统计');
      await file.focus();
      await file.press('Enter');
      const panel = page.getByRole('complementary', {
        name: '变更',
        exact: true,
      });
      await expect(panel).toContainText('无法精确统计增删行数');
      await expect(panel.locator('.review-file-counts')).toHaveText('');
      await page.screenshot({
        path: `test-results/partial-changes-${theme}-${width}.png`,
      });
      await panel
        .getByRole('button', { name: '关闭变更', exact: true })
        .press('Escape');
      await expect(file).toBeFocused();
      expect(
        await page.evaluate(
          () => document.documentElement.scrollWidth <= innerWidth,
        ),
      ).toBe(true);
    }
  }
  await page
    .getByRole('button', { name: '未完整采集轮次', exact: true })
    .click();
  await expect(
    page.getByText('部分文件未比较，无法确认本轮是否还有其他变更。'),
  ).toBeVisible();
  await expect(page.getByText('本轮没有检测到可展示的文件变更。')).toHaveCount(
    0,
  );
});
test('uncertain script opens the current file and stays out of totals', async ({
  page,
}) => {
  await page.addInitScript(() => {
    (window as any).__TAURI_INTERNALS__ = {
      invoke: async (command: string, args: Record<string, unknown>) => {
        if (
          command !== 'preview_file' ||
          args.project !== '/fixture-project' ||
          args.path !== 'sync_bnct.sh' ||
          args.approved !== false
        )
          throw new Error('Unexpected preview request');
        return {
          path: '/fixture-project/sync_bnct.sh',
          kind: 'text',
          text: '#!/bin/sh\necho preview',
          size: 22,
          canOpen: false,
        };
      },
    };
  });
  await page.route('**/turn-changes-fixture', (route) =>
    route.fulfill({
      contentType: 'text/html',
      body: '<!doctype html><html><head><meta charset="utf-8"></head><body><main></main><script type="module" src="/tests/browser/turn-changes-fixture.ts"></script></body></html>',
    }),
  );
  await page.goto('/turn-changes-fixture');
  await page
    .getByRole('button', { name: '归属未确认轮次', exact: true })
    .click();
  await page.getByRole('button', { name: /^变更/ }).click();
  const file = page.getByRole('button', { name: /sync_bnct\.sh/ });
  for (const theme of ['light', 'dark']) {
    await page.evaluate(
      (theme) => (document.documentElement.dataset.theme = theme),
      theme,
    );
    for (const width of [1500, 480]) {
      await page.setViewportSize({ width, height: 900 });
      await expect(file).toBeVisible();
      await expect(file).toBeEnabled();
      await expect(file).toContainText('归属未确认');
      await expect(page.getByLabel('已精确统计部分')).toHaveText('+1−1');
      const info = page.getByRole('button', { name: '采集范围与说明' });
      await info.focus();
      await info.press('Enter');
      await expect(
        page.getByText('sync_bnct.sh：快照未捕获工具报告的修改'),
      ).toBeVisible();
      await page.screenshot({
        path: `test-results/attribution-${theme}-${width}.png`,
      });
      expect(
        await page.evaluate(
          () => document.documentElement.scrollWidth <= innerWidth,
        ),
      ).toBe(true);
      await info.press('Enter');
      await file.press('Enter');
      await expect(
        page.getByText('echo preview', { exact: true }),
      ).toBeVisible();
      await expect(page.getByText(/磁盘当前内容/)).toBeVisible();
      if (width === 1500)
        await expect(file).toHaveAttribute('aria-pressed', 'true');
      await page.screenshot({
        path: `test-results/attribution-preview-${theme}-${width}.png`,
      });
      await page.getByRole('button', { name: '关闭预览' }).press('Escape');
      await expect(file).toBeFocused();
      await expect(page.getByLabel('消息输入')).toHaveValue('继续调整');
    }
  }
});

test('review keeps full height when the file list or composer grows', async ({
  page,
}) => {
  await page.route('**/turn-changes-fixture', (route) =>
    route.fulfill({
      contentType: 'text/html',
      body: '<!doctype html><html><head><meta charset="utf-8"></head><body><main></main><script type="module" src="/tests/browser/turn-changes-fixture.ts"></script></body></html>',
    }),
  );
  await page.goto('/turn-changes-fixture');
  const left = page.locator('.review-conversation');
  const toggle = left.getByRole('button', { name: /^变更/ });
  await toggle.click();
  const file = left.getByRole('button', { name: /App.svelte/ });
  await file.click();
  const panel = page.getByRole('complementary', {
    name: '变更',
    exact: true,
  });
  await expect(panel.getByRole('region', { name: '代码差异' })).toContainText(
    'const value = 2;',
  );
  const details = page.locator('.review-details');
  // 结构与几何同时约束，防止以后再次把文件选择插入代码审阅区域。
  await expect(
    details.locator('.turn-changes, .changes-list, .round-trigger'),
  ).toHaveCount(0);
  await expect(page.locator('.turn-changes')).toHaveCount(1);
  const before = await panel.boundingBox();
  const listBounds = await left.locator('.changes-list').boundingBox();
  expect(listBounds!.x + listBounds!.width).toBeLessThanOrEqual(before!.x);
  await left.getByRole('button', { name: '采集范围与说明' }).click();
  expect(await panel.boundingBox()).toEqual(before);
  await left.getByRole('button', { name: '采集范围与说明' }).click();
  await left.getByRole('button', { name: '选择变更轮次' }).click();
  const menuBounds = await left.locator('.round-menu').boundingBox();
  expect(menuBounds!.x + menuBounds!.width).toBeLessThanOrEqual(before!.x);
  expect(await panel.boundingBox()).toEqual(before);
  await left.locator('.round-menu').press('Escape');
  await toggle.click();
  await expect
    .poll(async () => (await panel.boundingBox())?.height)
    .toBe(before!.height);
  await left
    .getByLabel('消息输入')
    .evaluate((node) => (node.style.height = '190px'));
  expect(await panel.boundingBox()).toEqual(before);
  await toggle.click();
  await expect(file).toHaveAttribute('aria-pressed', 'true');
  await page.screenshot({ path: 'test-results/review-layout-light.png' });
  await panel.getByRole('button', { name: '关闭变更' }).press('Escape');
  await expect(file).toBeFocused();
  await expect(file).toHaveAttribute('aria-pressed', 'false');
  await page.setViewportSize({ width: 480, height: 800 });
  await page.evaluate(() => (document.documentElement.dataset.theme = 'dark'));
  await file.click();
  await expect(page.getByRole('button', { name: '返回对话' })).toBeVisible();
  await expect(page.getByRole('button', { name: '切换文件' })).toHaveCount(0);
  await expect(
    details.locator('.turn-changes, .changes-list, .round-trigger'),
  ).toHaveCount(0);
  await page.screenshot({ path: 'test-results/review-layout-dark-narrow.png' });
  await page.getByRole('button', { name: '返回对话' }).click();
  await expect(left.getByLabel('消息输入')).toHaveValue('继续调整');
  await expect(file).toBeFocused();
  await expect(toggle).toHaveAttribute('aria-expanded', 'true');
  // 返回原清单再次打开，不需要也不允许在代码区生成第二份清单。
  await file.click();
  await expect(panel).toBeVisible();
  await expect(details.locator('.turn-changes')).toHaveCount(0);
  await page.setViewportSize({ width: 1500, height: 900 });
  await panel.getByRole('button', { name: '关闭变更' }).click();
  await left.getByRole('button', { name: '生成新轮次' }).click();
  await left.getByLabel('选择变更轮次').click();
  await left.getByRole('button', { name: /前 1 轮/ }).click();
  await file.click();
  await expect(panel).toBeVisible();
  const input = left.getByLabel('消息输入');
  await input.focus();
  // 后台新结果不应夺走仍在编辑的输入焦点。
  await left
    .getByRole('button', { name: '生成新轮次' })
    .evaluate((button: HTMLButtonElement) => button.click());
  await expect(panel).toHaveCount(0);
  await expect(left.getByLabel('选择变更轮次')).toHaveText('最近一轮');
  await expect(toggle).toHaveAttribute('aria-expanded', 'true');
  await expect(input).toBeFocused();
  await expect(file).toHaveAttribute('aria-pressed', 'false');
});
