import { test, expect } from '@playwright/test';
for (const narrow of [false, true]) {
  test(`对话文件预览与系统打开 ${narrow ? '窄屏深色' : '宽屏浅色'}`, async ({
    page,
  }) => {
    await page.setViewportSize({ width: narrow ? 480 : 1280, height: 800 });
    await page.addInitScript(() => {
      (window as any).calls = [];
      let windowsAttempts = 0;
      (window as any).__TAURI_INTERNALS__ = {
        invoke: async (command: string, args: any) => {
          (window as any).calls.push({ command, args });
          if (
            command === 'open_message_file' ||
            command === 'plugin:opener|open_url'
          )
            return;
          if (command === 'reveal_message_file') {
            // 首次打开所在目录失败，用于验证就地错误反馈、内容保留与再次点击重试。
            if (
              args.path === 'docs/报告.pdf' &&
              !(window as any).revealFailed
            ) {
              (window as any).revealFailed = true;
              throw new Error('无法打开所在目录：文件管理器不可用');
            }
            return;
          }
          if (command !== 'preview_file') throw new Error(command);
          // 首次读取失败后重试，仍须使用去掉 URL 前缀及行号的 Windows 路径。
          if (args.path === 'C:/work/说明 a.ts' && windowsAttempts++ === 0)
            throw new Error('文件暂时无法读取');
          if (args.path.includes('missing'))
            throw new Error('文件不存在，请检查路径');
          if (args.path.startsWith('../') && !args.approved)
            return {
              path: '/outside.txt',
              kind: 'approval',
              size: 0,
              canOpen: false,
            };
          if (args.path.endsWith('.md'))
            return {
              path: `/fixture-project/${args.path}`,
              kind: 'text',
              text: '# 文件预览说明\n\n留白让正文更容易阅读。\n\n- 保留上下文\n- 支持键盘\n\n| 名称 | 状态 |\n| --- | --- |\n| 预览 | 正常 |\n\n```ts\nconst message = "你好";\n```',
              size: 256,
              canOpen: true,
            };
          if (args.path.endsWith('.png'))
            return {
              path: '/fixture-project/assets/图.png',
              kind: 'image',
              image:
                'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aN1cAAAAASUVORK5CYII=',
              size: 68,
              canOpen: true,
            };
          if (args.path.endsWith('.pdf'))
            return {
              path: '/fixture-project/docs/报告.pdf',
              kind: 'other',
              size: 123,
              canOpen: true,
            };
          return {
            path: '/fixture-project/src/main.ts',
            kind: 'text',
            text: '第一行\n修改后的代码\n第三行',
            size: 50,
            canOpen: true,
          };
        },
      };
    });
    await page.route('**/file-preview-fixture', (route) =>
      route.fulfill({
        contentType: 'text/html',
        body: '<!doctype html><html><body><main></main><script type="module" src="/tests/browser/file-preview-fixture.ts"></script></body></html>',
      }),
    );
    await page.goto('/file-preview-fixture');
    if (narrow)
      await page.evaluate(
        () => (document.documentElement.dataset.theme = 'dark'),
      );
    // 用户原句中的代码符号仅保留代码外观，不提供链接或触发预览请求。
    const symbol = page
      .locator('.markdown code')
      .filter({ hasText: /^FileTarget\.line$/ });
    await expect(symbol).toHaveCount(1);
    await expect(symbol.locator('xpath=ancestor::a')).toHaveCount(0);
    await expect(
      page.getByRole('link', { name: 'FileTarget.line', exact: true }),
    ).toHaveCount(0);
    await symbol.click();
    await expect(page.locator('.file-preview-panel')).toHaveCount(0);
    for (const [name, url] of [
      ['btdig.com', 'https://btdig.com/'],
      ['nyaa.si', 'https://nyaa.si/'],
      ['搜索', 'https://example.com/search?q=test'],
    ]) {
      const link = page.getByRole('link', { name, exact: true });
      await link.focus();
      await link.press('Enter');
      await expect
        .poll(() => page.evaluate(() => (window as any).calls.at(-1)))
        .toMatchObject({
          command: 'plugin:opener|open_url',
          args: { url },
        });
      await expect(page.locator('.file-preview-panel')).toHaveCount(0);
      await expect(link).toBeFocused();
    }
    expect(
      await page.evaluate(() =>
        (window as any).calls.some(
          (call: any) => call.command === 'preview_file',
        ),
      ),
    ).toBe(false);
    await page.screenshot({
      path: `test-results/website-links-${narrow ? 'narrow-dark' : 'wide-light'}.png`,
    });
    const windowsFile = page.getByRole('link', {
      name: 'Windows 文件',
      exact: true,
    });
    await windowsFile.click();
    await expect(page.getByRole('alert')).toContainText('文件暂时无法读取');
    await page.getByRole('button', { name: '重试读取', exact: true }).click();
    await expect(page.locator('.source-line.current')).toContainText(
      '修改后的代码',
    );
    expect(await page.evaluate(() => (window as any).calls.at(-1))).toEqual({
      command: 'preview_file',
      args: {
        project: '/fixture-project',
        path: 'C:/work/说明 a.ts',
        approved: false,
      },
    });
    await page.getByRole('button', { name: '关闭预览' }).press('Escape');
    await expect(windowsFile).toBeFocused();
    const code = page.getByRole('link', { name: 'src/main.ts:2' });
    await code.click();
    await expect(
      page.getByRole('complementary', { name: '文件预览' }),
    ).toBeVisible();
    await expect(page.locator('.source-line.current')).toContainText(
      '修改后的代码',
    );
    await expect(
      page.getByText('磁盘当前内容 · 非历史快照', { exact: false }),
    ).toBeVisible();
    const panel = await page.locator('.file-preview-panel').boundingBox();
    expect(panel!.x).toBeGreaterThanOrEqual(0);
    expect(panel!.x + panel!.width).toBeLessThanOrEqual(narrow ? 480 : 1280);
    const source = await page.locator('.file-source').boundingBox();
    expect(source!.x - panel!.x).toBeGreaterThanOrEqual(16);
    expect(
      panel!.x + panel!.width - source!.x - source!.width,
    ).toBeGreaterThanOrEqual(16);
    await page.screenshot({
      path: `test-results/file-preview-${narrow ? 'narrow-dark' : 'wide-light'}.png`,
    });
    await page.getByRole('button', { name: '关闭预览' }).press('Escape');
    await expect(code).toBeFocused();
    await expect(page.getByRole('textbox', { name: '底部草稿' })).toHaveValue(
      '保留草稿',
    );
    await page.getByRole('link', { name: '报告', exact: true }).click();
    await page.getByRole('button', { name: '使用系统默认应用打开' }).click();
    expect(await page.evaluate(() => (window as any).calls.at(-1))).toEqual({
      command: 'open_message_file',
      args: {
        project: '/fixture-project',
        path: 'docs/报告.pdf',
        approved: false,
      },
    });
    // 打开所在目录：失败时保留当前预览并就地反馈，再次点击即可重试成功。
    const reveal = page.getByRole('button', { name: '打开所在目录' });
    await reveal.click();
    await expect(page.getByRole('alert')).toContainText(
      '无法打开所在目录：文件管理器不可用',
    );
    await expect(
      page.getByText('此格式暂不提供内嵌预览', { exact: false }),
    ).toBeVisible();
    expect(await page.evaluate(() => (window as any).calls.at(-1))).toEqual({
      command: 'reveal_message_file',
      args: {
        project: '/fixture-project',
        path: 'docs/报告.pdf',
        approved: false,
      },
    });
    await page.screenshot({
      path: `test-results/file-preview-reveal-${narrow ? 'narrow-dark' : 'wide-light'}.png`,
    });
    await reveal.click();
    await expect(page.getByRole('alert')).toHaveCount(0);
    await expect(reveal).toBeFocused();
    // 项目外未授权时不提供打开所在目录；批准后请求携带 approved=true。
    await page.getByRole('button', { name: '关闭预览' }).click();
    await page.getByRole('link', { name: '项目外', exact: true }).click();
    await expect(
      page.getByRole('button', { name: '允许本次访问' }),
    ).toBeVisible();
    await expect(
      page.getByRole('button', { name: '打开所在目录' }),
    ).toHaveCount(0);
    await page.getByRole('button', { name: '允许本次访问' }).click();
    await page.getByRole('button', { name: '打开所在目录' }).click();
    expect(await page.evaluate(() => (window as any).calls.at(-1))).toEqual({
      command: 'reveal_message_file',
      args: {
        project: '/fixture-project',
        path: '../outside.txt',
        approved: true,
      },
    });
    await page.getByRole('button', { name: '关闭预览' }).click();
    await expect(page.locator('dialog')).toHaveCount(0);
    for (const [name, selector] of [
      ['说明', '.file-body > .markdown'],
      ['图片', '.file-image'],
      ['失败', '.file-notice.error-text'],
      ['项目外', '.file-notice'],
      ['长路径', '.file-body > .markdown'],
    ]) {
      if (name !== '说明')
        await page.getByRole('button', { name: '关闭预览' }).click();
      await page.getByRole('link', { name, exact: true }).click();
      await expect(page.locator(selector).first()).toBeVisible();
      const bounds = await page.locator('.file-preview-panel').boundingBox();
      const item = await page.locator(selector).first().boundingBox();
      expect(item!.x - bounds!.x).toBeGreaterThanOrEqual(16);
      expect(
        bounds!.x + bounds!.width - item!.x - item!.width,
      ).toBeGreaterThanOrEqual(16);
      await page.screenshot({
        path: `test-results/file-preview-${name}-${narrow ? 'narrow-dark' : 'wide-light'}.png`,
      });
    }
    await page.evaluate(() => {
      document.documentElement.style.zoom = '1.5';
    });
    await expect(
      page.getByRole('button', { name: '关闭预览' }),
    ).toBeInViewport();
    const overflow = await page
      .locator('.file-preview-panel')
      .evaluate((node) => node.scrollWidth > node.clientWidth);
    expect(overflow).toBe(false);
  });
}
