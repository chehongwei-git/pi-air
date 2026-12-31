import { test, expect } from '@playwright/test';

test('会话操作键盘循环、外部关闭与搜索选中', async ({ page }) => {
  const menu = page.getByRole('button', { name: '会话菜单' });
  await menu.press('ArrowDown');
  const actions = page.locator('.session-menu button:enabled');
  await expect(actions.first()).toBeFocused();
  await page.keyboard.press('ArrowUp');
  await expect(actions.last()).toBeFocused();
  await page.keyboard.press('Home');
  await expect(actions.first()).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(menu).toBeFocused();
  await menu.click();
  await page.locator('.session-title').click();
  await expect(menu).toHaveAttribute('aria-expanded', 'false');
  const search = page.getByRole('textbox', { name: '搜索历史会话' });
  await search.fill('会话');
  await search.press('ControlOrMeta+k');
  await expect(search).toHaveValue('会话');
  await page.keyboard.type('02');
  await expect(search).toHaveValue('02');
  await search.press('Escape');
  await expect(search).toHaveValue('');
  await page.screenshot({ path: 'test-results/workspace-focus.png' });
});

test('归档清除搜索保留分类，设置窄窗方向键不自动切页', async ({ page }) => {
  await page.getByRole('button', { name: '已归档', exact: true }).click();
  const category = page
    .getByRole('group', { name: '归档分类' })
    .getByRole('button', { name: /^项目/ });
  await category.click();
  const search = page.getByRole('textbox', { name: '搜索已归档' });
  await search.fill('不存在的项目');
  await search.press('Escape');
  await expect(search).toHaveValue('');
  await expect(category).toHaveAttribute('aria-pressed', 'true');
  await page.getByRole('button', { name: '清除筛选' }).click();
  await expect(search).toBeFocused();
  await page.screenshot({ path: 'test-results/archive-focus.png' });
  await page.getByRole('button', { name: /^设置/ }).click();
  const nav = page.getByRole('navigation', { name: '设置分类' });
  const first = nav.getByRole('button').first();
  await expect(first).toBeVisible();
  await page.setViewportSize({ width: 800, height: 600 });
  await expect(page.locator('.sidebar')).toBeHidden();
  await first.press('End');
  await expect(nav.getByRole('button').last()).toBeFocused();
  await expect(first).toHaveAttribute('aria-current', 'page');
  await page.keyboard.press('ArrowDown');
  await expect(first).toBeFocused();
  await page.screenshot({ path: 'test-results/settings-compact.png' });
  await page.setViewportSize({ width: 480, height: 640 });
  await first.press('ArrowRight');
  await page.keyboard.press('Enter');
  await expect(nav.getByRole('button').nth(1)).toHaveAttribute(
    'aria-current',
    'page',
  );
  const layout = page.locator('.settings-layout');
  expect(
    await layout.evaluate((node) => node.scrollWidth - node.clientWidth),
  ).toBeLessThanOrEqual(1);
  await page.screenshot({ path: 'test-results/settings-small.png' });
});

const longTitle =
  '用 Playwright 检查中文和 English 混排时的会话标题是否完整可读';

/** 使用真实侧栏与异步 IPC，检查导航不会把最近列表挤走。 */
test.beforeEach(async ({ page }) => {
  await page.addInitScript((longTitle) => {
    const sessions = Array.from({ length: 45 }, (_, i) => ({
      id: `s${i}`,
      path: `/sessions/s${i}.jsonl`,
      cwd: `/projects/p${i % 3}`,
      name: i === 0 ? longTitle : `会话 ${String(i).padStart(2, '0')}`,
      preview: '',
      timestamp: new Date(2025, 0, 45 - i).toISOString(),
      modified: 0,
      warning: null,
    }));
    const states = new Map();
    const exports: {
      sessionPath: string;
      outputPath: string;
      format: string;
    }[] = [];
    Object.assign(window, { sessionExports: exports });
    (window as any).__TAURI_INTERNALS__ = {
      transformCallback: () => 1,
      unregisterCallback: () => {},
      async invoke(command: string, args: any = {}) {
        if (command === 'get_settings')
          return {
            recentProjects: ['/projects/p0'],
            pinnedSessions: [sessions[1].path],
          };
        if (command === 'save_settings' || command === 'sync_process_pool')
          return;
        if (command === 'list_sessions') return sessions;
        if (command === 'list_activity') return [];
        if (command === 'export_session') {
          exports.push(args);
          if (args.outputPath === 's2.html')
            throw new Error('该文件已存在，请换一个文件名');
          return `/downloads/${args.outputPath}`;
        }
        if (command === 'connect_pi') {
          const session =
            sessions.find((s) => s.path === args.sessionPath) ?? sessions[0];
          const runtimeId = session.id;
          const snapshot = {
            sessionFile: session.path,
            cwd: session.cwd,
            isStreaming: false,
          };
          states.set(runtimeId, snapshot);
          // 延迟连接以覆盖点击后异步撑开项目的旧行为。
          await new Promise((resolve) => setTimeout(resolve, 80));
          return {
            runtimeId,
            project: session.cwd,
            snapshot,
            version: '1.4.0',
          };
        }
        if (command === 'next_events')
          return { runtimeId: args.runtimeId, sequence: 0, events: [] };
        if (command === 'perform') {
          switch (args.action.type) {
            case 'state':
              return states.get(args.runtimeId);
            case 'history':
              return { messages: [], before: 0, hasMore: false };
            case 'models':
              return { models: [] };
            case 'thinking_levels':
              return { levels: [] };
            case 'commands':
              return { commands: [] };
            case 'changes':
              return [];
            case 'session_stats':
              return {};
          }
        }
        throw new Error(`Unexpected command: ${command}`);
      },
    };
  }, longTitle);
  await page.goto('/');
  await expect(page.getByText('已连接', { exact: true })).toBeVisible();
});

test('截断的会话标题可通过键盘打开现有菜单查看', async ({ page }) => {
  const recent = page.getByRole('region', { name: '最近', exact: true });
  const title = recent.locator('.history-title').filter({ hasText: longTitle });
  expect(
    await title.evaluate((node) => node.scrollWidth > node.clientWidth),
  ).toBe(true);
  const more = recent.getByRole('button', { name: `会话操作 ${longTitle}` });
  await more.focus();
  await more.press('Enter');
  const menu = page.getByRole('menu', { name: '会话操作' });
  const fullTitle = menu.getByText(longTitle, { exact: true });
  await expect(fullTitle).toBeVisible();
  expect(await fullTitle.evaluate((node) => node.scrollWidth)).toBe(
    await fullTitle.evaluate((node) => node.clientWidth),
  );
  await expect(menu.getByRole('menuitem', { name: '重命名' })).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(more).toBeFocused();
});

test('从顶栏取消导出后可直接导出未打开的历史会话', async ({ page }) => {
  const draft = page.locator('[data-composer-input]');
  await draft.fill('当前会话草稿');
  const topMenu = page.getByRole('button', { name: '会话菜单' });
  await topMenu.click();
  await page.getByRole('button', { name: '导出会话…' }).click();
  const panel = page.getByRole('region', { name: '导出会话' });
  const format = panel.getByRole('combobox', { name: '导出格式' });
  const destination = panel.getByRole('textbox', { name: '文件路径' });
  await expect(format).toBeFocused();
  await expect(destination).toHaveValue('s0.html');
  await destination.press('Escape');
  await expect(panel).toHaveCount(0);
  await expect(topMenu).toBeFocused();

  const recent = page.getByRole('region', { name: '最近', exact: true });
  const more = recent.getByRole('button', { name: '会话操作 会话 02' });
  await more.press('Enter');
  await page.keyboard.press('ArrowDown');
  await page.keyboard.press('Enter');
  await expect(destination).toHaveValue('s2.html');
  await destination.press('Enter');
  await expect(panel.getByRole('alert')).toHaveText(
    '该文件已存在，请换一个文件名',
  );
  await expect(destination).toHaveValue('s2.html');
  await destination.fill('历史会话.html');
  await destination.press('Enter');
  await expect(panel.getByRole('status')).toHaveText(
    '已导出到 /downloads/历史会话.html',
  );
  const done = panel.getByRole('button', { name: '完成' });
  await expect(done).toBeFocused();
  await done.press('Enter');
  await expect(more).toBeFocused();
  await expect(draft).toHaveValue('当前会话草稿');
  await expect(page.locator('.session-title')).toHaveText(longTitle);
  expect(await page.evaluate(() => (window as any).sessionExports)).toEqual([
    {
      sessionPath: '/sessions/s2.jsonl',
      outputPath: 's2.html',
      format: 'html',
    },
    {
      sessionPath: '/sessions/s2.jsonl',
      outputPath: '历史会话.html',
      format: 'html',
    },
  ]);
});

test('窄窗切换 JSONL 时保留自定义文件名，按选定格式导出', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 780 });
  await page.evaluate(() => {
    document.documentElement.dataset.theme = 'dark';
  });
  const drawer = page
    .getByRole('button', { name: '收起侧栏', exact: true })
    .last();
  if (await drawer.isVisible()) await drawer.click();
  await page.getByRole('button', { name: '会话菜单' }).click();
  await page.getByRole('button', { name: '导出会话…' }).click();
  const panel = page.getByRole('region', { name: '导出会话' });
  const format = panel.getByRole('combobox', { name: '导出格式' });
  const destination = panel.getByRole('textbox', { name: '文件路径' });
  await expect(format).toHaveValue('html');
  await destination.fill('我的备份.htm');
  await format.selectOption('jsonl');
  await expect(destination).toHaveValue('我的备份.jsonl');
  await format.selectOption('html');
  await expect(destination).toHaveValue('我的备份.html');
  await format.selectOption('jsonl');
  expect(await panel.evaluate((node) => node.scrollWidth)).toBe(
    await panel.evaluate((node) => node.clientWidth),
  );
  await page.screenshot({ path: 'test-results/session-export-jsonl-dark.png' });
  await panel.getByRole('button', { name: '导出', exact: true }).click();
  await expect(panel.getByRole('status')).toHaveText(
    '已导出到 /downloads/我的备份.jsonl',
  );
  expect(await page.evaluate(() => (window as any).sessionExports)).toEqual([
    {
      sessionPath: '/sessions/s0.jsonl',
      outputPath: '我的备份.jsonl',
      format: 'jsonl',
    },
  ]);
});

test('最近跨项目冷加载和缓存切换保留滚动、分页与项目展开偏好', async ({
  page,
}) => {
  const recent = page.getByRole('region', { name: '最近', exact: true });
  const projects = page.locator('.project-current');
  // 用户显式展开一个项目，其余保持折叠；导航不得覆盖该布局。
  if ((await projects.first().getAttribute('aria-expanded')) === 'false')
    await projects.first().click();
  const expanded = await projects.evaluateAll((nodes) =>
    nodes.map((n) => n.getAttribute('aria-expanded')),
  );
  await recent.getByRole('button', { name: /显示更多会话/ }).click();
  await expect(recent.locator('.history-item')).toHaveCount(40);
  for (const id of ['s22', 's23', 's22']) {
    const row = recent.locator(`[data-sidebar-path="/sessions/${id}.jsonl"]`);
    await row.scrollIntoViewIfNeeded();
    const before = await row.boundingBox();
    const top = await page
      .locator('.history-list')
      .evaluate((node) => node.scrollTop);
    await row.click();
    await expect(row).toHaveAttribute('aria-current', 'page');
    await expect(page.getByText('已连接', { exact: true })).toBeVisible();
    expect(
      await projects.evaluateAll((nodes) =>
        nodes.map((n) => n.getAttribute('aria-expanded')),
      ),
    ).toEqual(expanded);
    expect(
      await page.locator('.history-list').evaluate((node) => node.scrollTop),
    ).toBeCloseTo(top, 0);
    expect((await row.boundingBox())!.y).toBeCloseTo(before!.y, 0);
    await expect(recent.locator('.history-item')).toHaveCount(40);
  }
  await page.screenshot({ path: 'test-results/sidebar-context-light.png' });
});

test('置顶与搜索键盘打开不修改普通布局或抢走入口焦点', async ({ page }) => {
  const projects = page.locator('.project-current');
  const expanded = await projects.evaluateAll((nodes) =>
    nodes.map((n) => n.getAttribute('aria-expanded')),
  );
  const pinned = page
    .getByRole('region', { name: '置顶', exact: true })
    .locator('.history-item');
  await pinned.focus();
  await pinned.press('Enter');
  await expect(page.getByText('已连接', { exact: true })).toBeVisible();
  await expect(pinned).toBeFocused();
  expect(
    await projects.evaluateAll((nodes) =>
      nodes.map((n) => n.getAttribute('aria-expanded')),
    ),
  ).toEqual(expanded);
  const search = page.getByRole('textbox', { name: '搜索历史会话' });
  await search.fill('会话 02');
  const row = page
    .getByRole('region', { name: '最近', exact: true })
    .locator('.history-item');
  await row.focus();
  await row.press('Enter');
  await expect(page.getByText('已连接', { exact: true })).toBeVisible();
  await expect(row).toBeFocused();
  await expect(search).toHaveValue('会话 02');
  await search.fill('');
  expect(
    await projects.evaluateAll((nodes) =>
      nodes.map((n) => n.getAttribute('aria-expanded')),
    ),
  ).toEqual(expanded);
  await page.evaluate(() => {
    document.documentElement.dataset.theme = 'dark';
  });
  await page.screenshot({ path: 'test-results/sidebar-context-dark.png' });
});

test('窄窗口收起并重新打开侧栏后仍保留最近入口与项目布局', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const recent = page.getByRole('region', { name: '最近', exact: true });
  const row = recent.locator('[data-sidebar-path="/sessions/s2.jsonl"]');
  await row.click();
  // 窄窗口按设计隐藏连接文案，仍检查真实连接状态而非要求隐藏文字可见。
  await expect(page.locator('.connection.connected')).toHaveText('已连接');
  await expect(page.locator('.app-shell')).toHaveClass(/sidebar-hidden/);
  await page.getByRole('button', { name: '展开侧栏', exact: true }).click();
  await expect(row).toBeVisible();
  await expect(row).toHaveAttribute('aria-current', 'page');
  for (const project of await page.locator('.project-current').all())
    await expect(project).toHaveAttribute('aria-expanded', 'false');
  await page.evaluate(() => {
    document.documentElement.dataset.theme = 'dark';
  });
  await page.screenshot({
    path: 'test-results/sidebar-context-dark-narrow.png',
  });
});
