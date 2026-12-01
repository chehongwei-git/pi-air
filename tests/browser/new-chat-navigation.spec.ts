import { test, expect } from '@playwright/test';

test('returns from a new-chat draft to existing sessions', async ({ page }) => {
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  await page.addInitScript(() => {
    let sessionFile = 'original.jsonl';
    let extensionEvents = [
      {
        type: 'extension',
        request: {
          method: 'setWidget',
          widgetKey: 'plan-todos',
          widgetLines: [
            '☑ 检查项目',
            '☐ 原会话待办：完成方案',
            '☐ 验证最终实现',
            'ℹ 执行停滞，请检查后继续',
          ],
        },
      },
      {
        type: 'extension',
        request: {
          method: 'setStatus',
          statusKey: 'plan-mode',
          statusText: '⏸ plan',
        },
      },
    ];
    // 通过真实事件泵发布计划更新，验证组件与会话可见性规则一起工作。
    (window as any).publishPlan = (lines: string[]) => {
      extensionEvents = [
        {
          type: 'extension',
          request: {
            method: 'setWidget',
            widgetKey: 'plan-todos',
            widgetLines: lines,
          },
        },
      ];
      (window as any).wakeExtensions();
    };
    const cwd = '/workspace/project';
    const sessions = ['original', 'other'].map((id) => ({
      id,
      path: `${id}.jsonl`,
      cwd,
      name: id,
      preview: '',
      timestamp: '',
      modified: 0,
      warning: null,
    }));
    const runtimeSessions = new Map<string, string>();
    const channels = new Map<
      string,
      { callback: (event: unknown) => void; index: number }
    >();
    const callbacks = new Map<number, (event: unknown) => void>();
    const pending = new Map<string, any[]>();
    let serial = 0;
    let callbackId = 0;
    function wake(runtimeId: string) {
      const channel = channels.get(runtimeId)!;
      channel.callback({
        index: channel.index++,
        message: { type: 'available', runtimeId },
      });
    }
    const snapshot = (runtimeId = 'runtime') => ({
      sessionFile: runtimeSessions.get(runtimeId) ?? sessionFile,
      cwd,
      isStreaming: false,
    });
    (window as any).planControls = [];
    (window as any).__TAURI_INTERNALS__ = {
      transformCallback: (callback: (event: unknown) => void) => {
        callbacks.set(++callbackId, callback);
        return callbackId;
      },
      unregisterCallback: () => {},
      async invoke(command: string, args: any = {}) {
        if (command === 'get_settings')
          return { recentProjects: [], extraPath: [] };
        if (command === 'save_settings') return;
        if (command === 'list_sessions') return sessions;
        if (command === 'list_activity') return [];
        if (command === 'submit_new_task') {
          return { desktopTask: 'new-task', runtimeId: 'reserved-new' };
        }
        if (command === 'sync_process_pool') return;
        if (command === 'connect_pi') {
          const runtimeId = args.sessionPath
            ? `runtime-${args.sessionPath}`
            : serial++ === 0
              ? 'runtime'
              : `runtime-new-${serial}`;
          runtimeSessions.set(
            runtimeId,
            args.sessionPath ??
              (runtimeId === 'runtime'
                ? 'original.jsonl'
                : `new-${serial}.jsonl`),
          );
          channels.set(runtimeId, {
            callback: callbacks.get(args.channel.id)!,
            index: 0,
          });
          (window as any).wakeExtensions = () => wake('runtime');
          return {
            runtimeId,
            project: cwd,
            snapshot: snapshot(runtimeId),
            version: '1.4.0',
            verified: true,
          };
        }
        if (command === 'next_events') {
          const events = [
            ...(args.runtimeId === 'runtime' ? extensionEvents : []),
            ...(pending.get(args.runtimeId) ?? []),
          ];
          if (args.runtimeId === 'runtime') extensionEvents = [];
          pending.delete(args.runtimeId);
          return { runtimeId: args.runtimeId, sequence: 1, events };
        }
        if (command === 'perform') {
          sessionFile = runtimeSessions.get(args.runtimeId) ?? sessionFile;
          switch (args.action.type) {
            case 'new_session':
              sessionFile = 'new.jsonl';
              return { cancelled: false };
            case 'prompt':
              if (args.action.message.startsWith('/todos '))
                (window as any).planControls.push(args.action.message);
              else {
                pending.set(args.runtimeId, [
                  {
                    type: 'message',
                    message: {
                      id: `sent-${args.runtimeId}`,
                      role: 'user',
                      text: args.action.message,
                      thinking: '',
                      status: 'done',
                      contentRef: null,
                      name: null,
                    },
                  },
                ]);
                setTimeout(() => wake(args.runtimeId), 0);
              }
              return {};
            case 'switch_session':
              // A switch hook may cancel a redundant restore of the active session.
              if (sessionFile === args.action.path) return { cancelled: true };
              sessionFile = args.action.path;
              runtimeSessions.set(args.runtimeId, sessionFile);
              return { cancelled: false };
            case 'state':
              return snapshot(args.runtimeId);
            case 'history':
              return {
                messages: sessionFile.startsWith('new-')
                  ? []
                  : [
                      {
                        id: sessionFile,
                        role: 'user',
                        text: `History: ${sessionFile}`,
                        thinking: '',
                        status: 'done',
                        contentRef: null,
                        name: null,
                      },
                    ],
                before: 0,
                hasMore: false,
              };
            case 'models':
              return { models: [] };
            case 'thinking_levels':
              return { levels: [] };
            case 'commands':
              return {
                commands: [
                  {
                    name: 'todos',
                    description: 'Show plan',
                    source: 'extension',
                  },
                ],
              };
          }
        }
        throw new Error(`Unexpected command: ${command}`);
      },
    };
  });
  await page.goto('/');
  const input = page.getByRole('textbox', { name: '消息输入', exact: true });
  const recent = page.getByRole('region', { name: '最近', exact: true });
  await expect(page.getByText('已连接', { exact: true })).toBeVisible();
  await page.evaluate(() => (window as any).wakeExtensions());
  const todo = page.getByRole('region', { name: '执行计划', exact: true });
  const status = page.locator('.extension-status');
  await expect(todo).toBeVisible();
  await expect(status).toHaveText('⏸ plan');
  await expect(todo.getByRole('progressbar')).toHaveAttribute('value', '1');
  await todo.getByRole('button', { name: '展开全部' }).click();
  await expect(todo.getByRole('listitem')).toHaveCount(3);
  await expect(todo).toContainText('原会话待办：完成方案');
  await expect(todo.getByRole('status')).toHaveText('执行停滞，请检查后继续');
  await input.fill('Existing draft');
  await todo.getByRole('button', { name: '继续执行', exact: true }).click();
  await expect(input).toHaveValue('Existing draft');
  await todo.getByRole('button', { name: '停止计划', exact: true }).click();
  expect(await page.evaluate(() => (window as any).planControls)).toEqual([
    '/todos continue',
    '/todos stop',
  ]);
  await page.evaluate(() =>
    (window as any).publishPlan(['☑ 检查项目', '☑ 完成方案']),
  );
  await expect(todo).toContainText('全部步骤已完成');
  await input.fill('下一轮任务');
  await input.press('Enter');
  await expect(todo).toHaveCount(0);
  await expect(input).toBeFocused();
  await page.evaluate(() =>
    (window as any).publishPlan(['☑ 检查项目', '☑ 完成方案', 'ℹ 已完成']),
  );
  await expect(todo).toHaveCount(0);
  await page.evaluate(() =>
    (window as any).publishPlan([
      '☑ 检查项目',
      '☐ 原会话待办：完成方案',
      '☐ 验证最终实现',
      'ℹ 执行停滞，请检查后继续',
    ]),
  );
  await expect(todo).toBeVisible();
  await input.fill('Existing draft');
  await page.getByRole('button', { name: /^新对话/ }).click();
  await expect(page.locator('.welcome')).toBeVisible();
  await expect(input).toHaveValue('');
  await expect(todo).toHaveCount(0);
  await expect(status).toHaveCount(0);
  await input.fill('New draft');
  await recent
    .getByRole('button', { name: 'original project', exact: true })
    .click();
  await expect(page.locator('.welcome')).toHaveCount(0);
  await expect(page.locator('.session-title')).toHaveText('original');
  await expect(input).toHaveValue('Existing draft');
  // 返回原会话不能因为准备新草稿而丢失扩展待办。
  await expect(todo).toBeVisible();
  await expect(todo).toContainText('原会话待办：完成方案');
  await expect(status).toHaveText('⏸ plan');
  await page.screenshot({
    path: 'test-results/plan-card-light.png',
    animations: 'disabled',
  });
  await page.setViewportSize({ width: 390, height: 844 });
  await page
    .getByRole('button', { name: '收起侧栏', exact: true })
    .last()
    .click();
  await page.evaluate(() => {
    document.documentElement.dataset.theme = 'dark';
  });
  const cardBounds = await todo.boundingBox();
  expect(cardBounds!.x).toBeGreaterThanOrEqual(0);
  expect(cardBounds!.x + cardBounds!.width).toBeLessThanOrEqual(390);
  await todo.getByRole('button', { name: '展开全部' }).press('Enter');
  const steps = todo.getByRole('group', { name: '计划步骤' });
  await expect(steps).toBeVisible();
  await steps.focus();
  await steps.press('Escape');
  await expect(todo.getByRole('button', { name: '展开全部' })).toBeFocused();
  await page.screenshot({
    path: 'test-results/plan-card-dark-narrow.png',
    animations: 'disabled',
  });
  await page.setViewportSize({ width: 1200, height: 800 });
  await page.getByRole('button', { name: '展开侧栏', exact: true }).click();
  await page.getByRole('button', { name: /^新对话/ }).click();
  await expect(input).toHaveValue('New draft');
  await expect(todo).toHaveCount(0);
  await expect(status).toHaveCount(0);
  await recent
    .getByRole('button', { name: 'other project', exact: true })
    .click();
  await expect(page.locator('.session-title')).toHaveText('other');
  await expect(
    page.getByText('History: other.jsonl', { exact: true }),
  ).toBeVisible();
  await page.getByRole('button', { name: '会话菜单', exact: true }).click();
  await expect(
    page.getByRole('button', { name: '复制会话路径', exact: true }),
  ).toBeVisible();
  await expect(
    page.getByRole('button', { name: '断开 Pi', exact: true }),
  ).toHaveCount(0);
  await page.getByRole('button', { name: '会话菜单', exact: true }).click();
  await page.getByRole('button', { name: /^新对话/ }).click();
  await expect(input).toHaveValue('New draft');
  await input.press('Enter');
  await expect(input).toHaveValue('');
  // mock 尚未发 initialized，提交回执已足以展示首条消息。
  await expect(page.locator('.welcome')).toHaveCount(0);
  await expect(page.locator('.session-transcript:not([hidden])')).toContainText(
    'New draft',
  );
  await expect(page.locator('.session-loading')).toHaveCount(0);
  await page.getByRole('button', { name: /^新对话/ }).click();
  await expect(page.locator('.welcome')).toBeVisible();
  await expect(input).toHaveValue('');
  await recent
    .getByRole('button', { name: 'original project', exact: true })
    .click();
  await expect(input).toHaveValue('Existing draft');

  // 直接重载页面模拟未触发桌面退出保存的重启。
  await input.fill('重启后继续编辑的草稿');
  await page.reload();
  await expect(input).toHaveValue('重启后继续编辑的草稿');
  await input.fill('');
  await page.reload();
  await expect(page.getByText('已连接', { exact: true })).toBeVisible();
  await expect(input).toHaveValue('');
  expect(errors).toEqual([]);
});
