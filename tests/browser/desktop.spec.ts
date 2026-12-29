/** 浏览器集成夹具绕过原生 IPC，渲染真实主页面；记录未处理异常与长任务。 */
import { test, expect, type Page } from '@playwright/test';

// 主题切换后截图不应混入过渡中的旧颜色，同时覆盖减少动画偏好。
test.use({ reducedMotion: 'reduce' });
/** 安装最小 Tauri 端口；模型、文件系统与网络均不会被调用。 */
async function mock(
  page: Page,
  count = 2,
  workspaces = false,
  projectCount = 2,
  updates = false,
) {
  await page.addInitScript(
    ({ count, workspaces, projectCount, updates }) => {
      let pluginUpdated = false;
      const host = window as any;
      let serial = 0;
      const callbacks = new Map();
      // 每个连接独立保存历史路径、事件队列和 Channel，后台会话不能串用前台状态。
      const runtimes = new Map<string, any>();
      let activeRuntime: any;
      const wake = (runtime: any, message: any) =>
        callbacks.get(runtime.channel.id)?.({
          index: runtime.index++,
          message: { ...message, runtimeId: runtime.id },
        });
      host.ipcCalls = [];
      const settings = {
        schemaVersion: 1,
        piPath: '',
        runtimePath: '',
        extraPath: [],
        sessionDir: '',
        theme: 'light',
        pinnedSessions: [],
        recentProjects: [],
        ...JSON.parse(localStorage.getItem('mock-settings') ?? '{}'),
      };
      const message = (id: string, role: string, text: string) => ({
        id,
        role,
        text,
        thinking: '',
        status: 'done',
        contentRef: null,
        name: null,
      });
      if (updates) host.isTauri = true;
      host.__TAURI_INTERNALS__ = {
        metadata: {
          currentWindow: { label: 'main' },
          currentWebview: { label: 'main' },
        },
        transformCallback(callback: any) {
          const id = ++serial;
          callbacks.set(id, callback);
          return id;
        },
        unregisterCallback(id: number) {
          callbacks.delete(id);
        },
        async invoke(command: string, args: any = {}) {
          host.ipcCalls.push({
            command,
            project: args.project,
            action: args.action,
            sessionPath: args.sessionPath,
          });
          if (updates && command === 'plugin:webview|set_webview_zoom') return;
          if (updates && command === 'plugin:event|listen') return ++serial;
          if (command === 'check_updates')
            return {
              items:
                updates && !args.project && !host.missingPi
                  ? [
                      {
                        source: null,
                        name: 'Pi',
                        installed: '1.5.0',
                        latest: '1.6.0',
                        managed: !!host.managedPi,
                      },
                      ...(!pluginUpdated
                        ? [
                            {
                              source: 'npm:sample-plugin',
                              name: 'sample-plugin',
                              installed: '2.0.0',
                              latest: '2.1.0',
                            },
                          ]
                        : []),
                    ]
                  : [],
              warnings: [],
            };
          if (command === 'plugin_catalog' && updates)
            return {
              revision: '1',
              directory: '/agent',
              items: [],
              warnings: [],
            };
          if (command === 'apply_update' && updates) {
            if (
              args.source !== 'npm:sample-plugin' ||
              args.latest !== '2.1.0' ||
              args.project
            )
              throw new Error('更新目标错误');
            pluginUpdated = true;
            return '插件已更新至 2.1.0。重新连接 Pi 后生效。';
          }
          if (
            command === 'apply_managed_pi_update' &&
            updates &&
            host.managedPi
          ) {
            if (args.installed !== '1.5.0' || args.latest !== '1.6.0')
              throw new Error('受管版本确认错误');
            if (host.deferManaged)
              await new Promise<void>((resolve) => {
                host.finishManaged = resolve;
              });
            host.managedUpdated = true;
            return '已切换到 Pi 1.6.0，保留了 Pi 1.5.0。';
          }
          if (command === 'rollback_managed_pi' && updates && host.managedPi) {
            if (args.expected !== '1.5.0') throw new Error('受管回退版本错误');
            host.managedUpdated = false;
            return '已切换回 Pi 1.5.0。';
          }
          if (command === 'diagnose_pi_environment' && updates) {
            return {
              configured: false,
              entry: null,
              target: null,
              version: null,
              resolutionError: 'PI_NOT_FOUND',
              inheritedPath: false,
              candidateLocations: 0,
              nodeFound: true,
              npmFound: true,
              missingEntryPackages: [
                'C:/用户 目录/私人/npm/node_modules/@earendil-works/pi-coding-agent',
              ],
              incompletePackages: [],
              denied: false,
              partialScan: false,
              rollbackVersion: host.managedUpdated ? '1.5.0' : null,
            };
          }
          if (command === 'get_settings')
            return { ...settings, theme: host.themeOverride ?? settings.theme };
          if (command === 'save_settings') {
            // 延迟落盘，用真实页面验证提交期间的导航和重复提交保护。
            if (host.deferSettingsSave)
              await new Promise<void>((resolve) => {
                host.releaseSettingsSave = resolve;
              });
            if (host.failSaveOnce) {
              host.failSaveOnce = false;
              throw new Error('模拟保存失败');
            }
            Object.assign(settings, args.settings);
            localStorage.setItem('mock-settings', JSON.stringify(settings));
            return;
          }
          if (command === 'read_content') {
            if (host.failContentOnce === args.id) {
              host.failContentOnce = '';
              throw new Error('模拟正文读取失败');
            }
            if (host.deferContent === args.id)
              await new Promise<void>((resolve) => {
                host.releaseContent = resolve;
              });
            if (host.bodies?.[args.id] === undefined)
              throw new Error(`夹具缺少正文 ${args.id}`);
            const text = (host.bodies[args.id] as string).slice(
              args.offset,
              args.offset + 65536,
            );
            return {
              text,
              next: args.offset + text.length,
              done: args.offset + text.length >= host.bodies[args.id].length,
            };
          }
          if (command === 'disconnect_pi') return;
          if (command === 'plugin:dialog|open') return 'C:/mock/project';
          if (command === 'list_sessions' && host.sessionCatalog)
            return host.sessionCatalog;
          if (command === 'list_sessions')
            return host.emptyCatalog
              ? []
              : workspaces
                ? [
                    {
                      path: 'alpha.jsonl',
                      cwd: 'C:/work/alpha',
                      name: '修复登录',
                      preview: '登录问题',
                      modified: 2,
                      timestamp: '',
                      warning: null,
                      id: 'alpha',
                    },
                    {
                      path: 'beta.jsonl',
                      cwd: 'C:/work/beta',
                      name: '添加测试',
                      preview: '测试覆盖率',
                      modified: 1,
                      timestamp: '',
                      warning: null,
                      id: 'beta',
                    },
                    ...Array.from(
                      { length: Math.max(0, projectCount - 2) },
                      (_, i) => ({
                        path: `extra-${i}.jsonl`,
                        cwd: `C:/work/extra-${i}`,
                        name: `额外会话 ${i}`,
                        preview: '',
                        modified: 0,
                        timestamp: '',
                        warning: null,
                        id: `extra-${i}`,
                      }),
                    ),
                  ].map((session) => ({
                    ...session,
                    path: host.windowsPaths
                      ? `C:/sessions/${session.path}`
                      : session.path,
                  }))
                : [];
          // 工作区会轮询任务状态；空闲夹具没有宿主任务，不能把轮询当成 IPC 错误。
          if (command === 'list_activity') return [];
          if (command === 'get_submission') return null;
          if (command === 'sync_process_pool') return;
          if (command === 'submit_new_task') {
            if (host.failPrompt) throw new Error('模拟发送失败');
            const { request, channel } = args;
            const connected = await host.__TAURI_INTERNALS__.invoke(
              'connect_pi',
              {
                project: request.project,
                sessionPath: 'new-project.jsonl',
                channel,
              },
            );
            const runtime = runtimes.get(connected.runtimeId)!;
            // 接受响应先返回，初始化与正文事件在后续轮次通知。
            setTimeout(async () => {
              if (host.deferTaskStart)
                await new Promise<void>((resolve) => {
                  host.releaseTaskStart = resolve;
                });
              wake(runtime, {
                type: 'initialized',
                snapshot: connected.snapshot,
                project: runtime.cwd,
              });
              await host.__TAURI_INTERNALS__.invoke('perform', {
                runtimeId: runtime.id,
                action: request.action,
              });
            }, 0);
            return { desktopTask: 'task-' + runtime.id, runtimeId: runtime.id };
          }
          if (command === 'connect_pi') {
            if (host.failConnectionOnce) {
              host.failConnectionOnce = false;
              throw new Error('找不到 Pi，请检查启动路径');
            }
            if (host.deferConnection)
              await new Promise<void>((resolve) => {
                host.releaseConnection = resolve;
              });
            const runtime = {
              id: '',
              channel: args.channel,
              index: 0,
              sequence: 0,
              pending: [] as any[],
              sessionFile:
                args.sessionPath ||
                (workspaces || host.sessionCatalog ? '' : 'mock.jsonl'),
              cwd: args.project || 'C:/Users/mock',
            };
            runtime.id = 'mock-' + ++serial;
            runtimes.set(runtime.id, runtime);
            activeRuntime = runtime;
            return {
              runtimeId: runtime.id,
              project: runtime.cwd,
              version: '1.4.0',
              verified: true,
              snapshot: {
                sessionFile: runtime.sessionFile,
                model: { provider: 'mock', id: 'model' },
                thinkingLevel: 'off',
                isStreaming: false,
              },
            };
          }
          if (command === 'next_events') {
            const runtime = runtimes.get(args.runtimeId)!;
            const events = runtime.pending.splice(0);
            if (events.length) runtime.sequence++;
            return {
              runtimeId: runtime.id,
              sequence: runtime.sequence,
              events,
            };
          }
          if (command === 'perform') {
            const runtime = runtimes.get(args.runtimeId)!;
            switch (args.action.type) {
              case 'extension_response':
                if (
                  args.action.id === 'plan-stop' &&
                  args.action.value.cancelled
                )
                  host.finishPlanStop?.({});
                return {};
              case 'stop':
                if (host.archiveStopDelay)
                  runtime.archiveStoppingUntil =
                    Date.now() + host.archiveStopDelay;
                if (host.planStop) {
                  return new Promise((resolve) => {
                    host.finishPlanStop = resolve;
                    host.emitEvents([
                      {
                        type: 'extension',
                        request: {
                          type: 'extension_ui_request',
                          id: 'plan-stop',
                          method: 'select',
                          title: 'Plan mode - what next?',
                          options: ['Execute the plan', 'Stay in plan mode'],
                        },
                      },
                    ]);
                  });
                }
                return {};
              case 'new_project_session':
                runtime.cwd = args.action.project || 'C:/Users/mock';
                runtime.sessionFile = 'new-project.jsonl';
                return { cancelled: false };
              case 'new_session':
                runtime.sessionFile = 'new.jsonl';
                return { cancelled: false };
              case 'switch_session':
                runtime.sessionFile = args.action.path;
                return { cancelled: false };
              case 'models':
                if (host.failModels) throw new Error('模型目录暂时不可读');
                return {
                  models: [{ provider: 'mock', id: 'model', name: 'Mock' }],
                };
              case 'set_model':
              case 'set_thinking':
              case 'set_auto_compaction':
              case 'set_steering_mode':
              case 'set_follow_up_mode':
                return {};
              case 'thinking_levels':
                return { levels: ['off'] };
              case 'commands':
                return { commands: host.bridgeCommands ?? [] };
              case 'navigate_tree':
                host.editedSession = {
                  path: runtime.sessionFile,
                  ...args.action,
                };
                return {};
              case 'session_tree':
                if (host.editTree) return host.editTree;
                if (host.fatalTree) {
                  wake(runtime, {
                    type: 'failed',
                    error: {
                      code: 'PROTOCOL',
                      message: 'Pi stdout 不是有效 JSONL',
                      diagnosticId: 'test-tree',
                    },
                  });
                  throw new Error('Pi stdout 不是有效 JSONL');
                }
                if (host.deferTree)
                  await new Promise<void>((resolve) => {
                    host.releaseTree = resolve;
                  });
                if (host.treeError) throw new Error('模拟树加载失败');
                return { nodes: [] };
              case 'history':
                if (host.slowSession === runtime.sessionFile)
                  await new Promise<void>((resolve) => {
                    host.releaseHistory = resolve;
                  });
                if (!host.historyMessages) {
                  const end = args.action.before ?? count;
                  const start = Math.max(0, end - 50);
                  return {
                    messages: Array.from({ length: end - start }, (_, i) =>
                      message(
                        String(start + i),
                        (start + i) % 2 ? 'assistant' : 'user',
                        `消息 ${start + i}：这是模拟正文。`,
                      ),
                    ),
                    before: start,
                    hasMore: start > 0,
                  };
                }
                return {
                  // 真实 IPC 返回独立对象；前端绑定正文句柄不能污染下一次历史响应。
                  messages:
                    structuredClone(host.historyMessages) ??
                    Array.from({ length: count }, (_, i) =>
                      message(
                        String(i),
                        i % 2 ? 'assistant' : 'user',
                        `消息 ${i}：这是模拟正文，用于验证动态列表。\n\n**Markdown** 与中文排版。`,
                      ),
                    ),
                  before: 0,
                  hasMore: false,
                };
              case 'prompt':
                if (host.failPrompt) throw new Error('模拟发送失败');
                if (host.deferPrompt)
                  await new Promise<void>((resolve) => {
                    host.releasePrompt = resolve;
                  });
                if (host.queuePrompts && args.action.mode)
                  return { disposition: 'queued' };
                if (host.editedSession?.path === runtime.sessionFile) {
                  host.historyMessages = [
                    message('edited-user', 'user', args.action.message),
                    message(
                      'edited-assistant',
                      'assistant',
                      '这是重新生成的回答。',
                    ),
                  ];
                  return {};
                }
                runtime.pending = [
                  { type: 'run', state: 'running' },
                  {
                    type: 'message',
                    message: message('new-user', 'user', args.action.message),
                  },
                  {
                    type: 'message',
                    message: message(
                      'new-assistant',
                      'assistant',
                      '这是模拟回答。',
                    ),
                  },
                  ...(!host.holdRun ? [{ type: 'run', state: 'idle' }] : []),
                ];
                setTimeout(() => wake(runtime, { type: 'available' }), 10);
                return {};
              case 'changes':
                return [];
              case 'session_stats':
                // 用量叠在真实统计形状上，浏览器验收同时覆盖折叠读数与展开明细。
                if (host.statsError) throw new Error('模拟统计失败');
                return {
                  sessionFile: runtime.sessionFile,
                  sessionId: 'mock',
                  userMessages: 1,
                  assistantMessages: 1,
                  toolCalls: 0,
                  toolResults: 0,
                  totalMessages: 2,
                  tokens: {
                    input: 50000,
                    output: 10000,
                    cacheRead: 40000,
                    cacheWrite: 5000,
                    total: 105000,
                  },
                  cost: 0.45,
                  contextUsage:
                    host.statsUnknown || host.statsHidden
                      ? host.statsHidden
                        ? undefined
                        : {
                            tokens: null,
                            contextWindow: 200000,
                            percent: null,
                          }
                      : {
                          tokens: 118000,
                          contextWindow: 200000,
                          percent: 59,
                        },
                };
              case 'state':
                return {
                  cwd: runtime.cwd,
                  sessionFile: host.windowsPaths
                    ? runtime.sessionFile.replace(/\//g, '\\').toUpperCase()
                    : runtime.sessionFile,
                  model: { provider: 'mock', id: 'model' },
                  thinkingLevel: 'off',
                  isStreaming: Date.now() < (runtime.archiveStoppingUntil ?? 0),
                };
            }
          }
          throw new Error(`unmocked IPC: ${command}`);
        },
      };
      host.emitEvents = (events: unknown[]) => {
        activeRuntime.pending.push(...events);
        wake(activeRuntime, { type: 'available' });
      };
      host.longTasks = [];
      new PerformanceObserver((list) => {
        host.longTasks.push(...list.getEntries().map((e) => e.duration));
      }).observe({ entryTypes: ['longtask'] });
    },
    { count, workspaces, projectCount, updates },
  );
}
test('slash commands list executable commands, complete with keyboard and execute locally in both themes', async ({
  page,
}) => {
  await page.addInitScript(() => {
    localStorage.setItem('mock-settings', JSON.stringify({ theme: 'system' }));
  });
  await mock(page);
  const startupErrors: string[] = [];
  page.on('pageerror', (error) => startupErrors.push(error.message));
  await page.emulateMedia({ colorScheme: 'light' });
  await page.goto('/');
  const input = page.getByRole('textbox', { name: '消息输入' });
  // 此文件首次加载完整主页面；仅启动阶段预留冷编译预算，不放宽后续交互断言。
  // 页面异常立即中止等待，不能把初始化崩溃当作机器慢。
  await expect
    .poll(
      async () => {
        if (startupErrors.length) throw new Error(startupErrors.join('\n'));
        return (await input.count()) === 1 && (await input.isEnabled());
      },
      { timeout: 15000, message: '主页面应完成初始化且无未处理异常' },
    )
    .toBe(true);
  await input.fill('/');
  const menu = page.getByRole('listbox', { name: 'Pi 命令' });
  await expect(menu.getByRole('option')).toHaveCount(13);
  await expect(menu.getByRole('option', { name: /\/hotkeys/ })).toHaveCount(0);
  await expect(menu.getByRole('option', { name: /\/login/ })).toHaveCount(0);
  await input.press('ArrowUp');
  await expect(menu.getByRole('option', { name: /\/export/ })).toHaveAttribute(
    'aria-selected',
    'true',
  );
  await page.screenshot({ path: 'test-results/slash-commands-light.png' });
  await page.emulateMedia({ colorScheme: 'dark' });
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
  await page.screenshot({ path: 'test-results/slash-commands-dark.png' });
  await input.fill('/model');
  await input.press('Tab');
  await expect(input).toHaveValue('/model ');
  await expect(menu).toHaveCount(0);
  await input.press('Enter');
  const models = page.getByRole('listbox', { name: '/model · 选择模型' });
  await expect(models).toBeVisible();
  await models.getByRole('option', { name: /mock\/model/ }).click();
  await expect(models).toHaveCount(0);
  const dialog = page.getByRole('dialog');
  await input.fill('/login anthropic');
  await input.press('Enter');
  await expect(dialog.getByText(/\/login anthropic/)).toBeVisible();
  const actions = await page.evaluate(() =>
    (window as any).ipcCalls
      .filter((call: any) => call.command === 'perform')
      .map((call: any) => call.action),
  );
  expect(actions.some((action: any) => action.type === 'set_model')).toBe(true);
  expect(actions.some((action: any) => action.type === 'prompt')).toBe(false);
  expect(startupErrors).toEqual([]);
});

test('tree Esc restores input during pending loading and after an error', async ({
  page,
}) => {
  await mock(page);
  await page.addInitScript(() => {
    const host = window as any;
    host.bridgeCommands = [
      { name: 'pi-desktop-navigate-v1', source: 'extension' },
    ];
    host.deferTree = true;
  });
  await page.goto('/');
  let input = page.getByRole('textbox', { name: '消息输入' });
  await expect(input).toBeEnabled();
  await input.fill('/tree');
  await input.press('Enter');
  await expect(page.getByRole('textbox', { name: '搜索菜单' })).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(input).toBeFocused();
  await input.fill('/thinking');
  await page.evaluate(() => {
    const host = window as any;
    host.deferTree = false;
    host.releaseTree();
    host.treeError = true;
  });
  await input.fill('/tree');
  await input.press('Enter');
  await expect(page.getByRole('alert')).toHaveText('模拟树加载失败');
  const back = page.getByRole('button', { name: '← 返回' });
  await back.focus();
  await page.keyboard.press('Escape');
  await expect(input).toBeFocused();
  await input.fill('继续工作');
  await input.press('Enter');
  await expect(page.getByText('这是模拟回答。', { exact: true })).toBeVisible();
});

test('fatal tree protocol failure still allows draft editing after clicking return', async ({
  page,
}) => {
  await mock(page);
  await page.addInitScript(() => {
    const host = window as any;
    host.bridgeCommands = [
      { name: 'pi-desktop-navigate-v1', source: 'extension' },
    ];
    host.fatalTree = true;
  });
  await page.goto('/');
  const input = page.getByRole('textbox', { name: '消息输入' });
  await expect(input).toBeEnabled();
  await input.fill('/tree');
  await input.press('Enter');
  await expect(page.getByRole('listbox')).toContainText('不是有效 JSONL');
  await page.getByRole('button', { name: '← 返回' }).click();
  await expect(input).toBeEnabled();
  await expect(input).toBeFocused();
  await input.fill('连接失败后仍能编辑');
  await expect(input).toHaveValue('连接失败后仍能编辑');
  await expect(
    page.getByRole('button', { name: '发送消息', exact: true }),
  ).toBeEnabled();
  // 失败连接允许显式重连发送，但编辑草稿本身不得自动重发。
  expect(
    await page.evaluate(() =>
      (window as any).ipcCalls.some(
        (call: any) => call.action?.type === 'prompt',
      ),
    ),
  ).toBe(false);
});

test('closing an inline plan choice sends cancellation with its original ID', async ({
  page,
}) => {
  await mock(page);
  await page.goto('/');
  await expect(page.getByRole('textbox', { name: '消息输入' })).toBeEnabled();
  await page.evaluate(() =>
    (window as any).emitEvents([
      {
        type: 'extension',
        request: {
          type: 'extension_ui_request',
          id: 'original-plan-choice',
          method: 'select',
          title: 'Plan mode - what next?',
          options: ['Execute the plan', 'Stay in plan mode'],
        },
      },
    ]),
  );
  const choice = page.getByRole('region', { name: 'Plan mode - what next?' });
  await expect(choice).toBeVisible();
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await expect(page.getByRole('textbox', { name: '消息输入' })).toBeEnabled();
  await choice.getByRole('button', { name: '取消', exact: true }).click();
  await expect(choice).toHaveCount(0);
  await expect
    .poll(() =>
      page.evaluate(
        () =>
          (window as any).ipcCalls.filter(
            (call: any) =>
              call.action?.type === 'extension_response' &&
              call.action.id === 'original-plan-choice' &&
              call.action.value.cancelled,
          ).length,
      ),
    )
    .toBe(1);
});

test('RPC extensions show ordered widgets, notification severity and keyboard choices', async ({
  page,
}) => {
  await mock(page);
  await page.goto('/');
  const input = page.getByRole('textbox', { name: '消息输入' });
  await expect(input).toBeEnabled();
  await input.fill('保留本地草稿');
  await page.evaluate(() => {
    const extension = (request: unknown) => ({ type: 'extension', request });
    (window as any).emitEvents([
      extension({
        id: 'widget-1',
        method: 'setWidget',
        widgetKey: 'loop',
        widgetLines: ['Loop active (turn 2)'],
      }),
      extension({
        id: 'widget-2',
        method: 'setWidget',
        widgetKey: 'footer',
        widgetLines: ['Plugin footer'],
        widgetPlacement: 'belowEditor',
      }),
      extension({
        id: 'warning-1',
        method: 'notify',
        notifyType: 'warning',
        message: 'Loop warning',
      }),
      extension({
        id: 'select-1',
        method: 'select',
        title: 'Choose mode',
        options: ['First', 'Second'],
      }),
    ]);
  });
  const top = page.getByText('Loop active (turn 2)', { exact: true });
  const bottom = page.getByText('Plugin footer', { exact: true });
  await expect(top).toBeVisible();
  await expect(bottom).toBeVisible();
  expect((await top.boundingBox())!.y).toBeLessThan(
    (await input.boundingBox())!.y,
  );
  expect((await bottom.boundingBox())!.y).toBeGreaterThan(
    (await input.boundingBox())!.y,
  );
  const feedback = page.getByRole('button', { name: '查看消息提示' });
  await expect(feedback).toContainText('Loop warning');
  await feedback.click();
  await expect(page.getByRole('group', { name: '扩展提醒' })).toContainText(
    'Loop warning',
  );
  await page.getByRole('button', { name: '返回', exact: true }).click();
  const choice = page.getByRole('region', { name: 'Choose mode' });
  await choice.getByRole('button', { name: 'First' }).press('ArrowDown');
  const second = choice.getByRole('button', { name: 'Second' });
  await expect(second).toBeFocused();
  await second.press('Enter');
  await expect(choice).toHaveCount(0);
  await expect(input).toHaveValue('保留本地草稿');
  expect(
    await page.evaluate(() =>
      (window as any).ipcCalls
        .filter((call: any) => call.action?.type === 'extension_response')
        .map((call: any) => [call.action.id, call.action.value]),
    ),
  ).toEqual([['select-1', { value: 'Second' }]]);
  await page.evaluate(() =>
    (window as any).emitEvents([
      {
        type: 'extension',
        request: { id: 'widget-clear', method: 'setWidget', widgetKey: 'loop' },
      },
      {
        type: 'extension',
        request: {
          id: 'error-1',
          method: 'notify',
          notifyType: 'error',
          message: 'Loop error',
        },
      },
    ]),
  );
  await expect(top).toHaveCount(0);
  await expect(
    page.getByRole('alert').filter({ hasText: 'Loop error' }),
  ).toBeVisible();
});

const loopCommand = {
  name: 'loop',
  source: 'extension',
  description: 'Start a follow-up loop',
  sourceInfo: { source: 'npm:pi-agent-extensions' },
};

for (const [inputText, preset, expected] of [
  ['/loop', 'Until tests pass', '/loop tests'],
  ['/loop goal 你好', 'Self driven (agent decides)', '/loop self'],
] as const) {
  test(`loop preset dispatches once for ${inputText}`, async ({ page }) => {
    await page.addInitScript((command) => {
      (window as any).bridgeCommands = [command];
    }, loopCommand);
    await mock(page);
    await page.goto('/');
    const input = page.getByRole('textbox', { name: '消息输入' });
    await expect(input).toBeEnabled();
    await input.fill(inputText);
    await input.press('Enter');
    const menu = page.getByRole('region', { name: 'Select a loop preset' });
    const options = menu
      .getByRole('button')
      .filter({ hasText: /Until|Self driven/ });
    await expect(options).toHaveText([
      'Until tests pass',
      'Until custom condition',
      'Self driven (agent decides)',
    ]);
    const commands = () =>
      page.evaluate(() =>
        (window as any).ipcCalls
          .filter(
            (c: any) =>
              c.action?.type === 'prompt' ||
              c.action?.type === 'extension_response',
          )
          .map((c: any) => c.action.message ?? c.action.type),
      );
    expect(await commands()).toEqual([]);
    await expect(options.first()).toBeFocused();
    await page.keyboard.press('Escape');
    await expect(menu).toHaveCount(0);
    await expect(input).toBeFocused();
    expect(await commands()).toEqual([]);
    await input.press('Enter');
    if (preset.startsWith('Self')) {
      await page.keyboard.press('ArrowUp');
      await expect(menu.getByRole('button', { name: preset })).toBeFocused();
      await page.keyboard.press('Enter');
    } else await menu.getByRole('button', { name: preset }).click();
    await expect(menu).toHaveCount(0);
    await expect.poll(commands).toEqual([expected]);
    if (inputText.startsWith('/loop goal')) {
      const goal = page.locator('.loop-goal-command');
      await expect(goal).toHaveText(inputText);
      await page.reload();
      await expect(goal).toHaveText(inputText);
      expect(await commands()).toEqual([]);
    }
  });
}

test('loop condition editor preserves retry content and submits the first message in a new session', async ({
  page,
}) => {
  await page.setViewportSize({ width: 480, height: 740 });
  await page.addInitScript((command) => {
    (window as any).bridgeCommands = [command];
    localStorage.setItem('mock-settings', JSON.stringify({ theme: 'dark' }));
  }, loopCommand);
  await mock(page, 2, true);
  await page.goto('/');
  const recent = page.getByRole('region', { name: '最近', exact: true });
  await recent.locator('.history-item').filter({ hasText: '修复登录' }).click();
  await page.getByRole('button', { name: '展开侧栏', exact: true }).click();
  await page
    .getByRole('button', { name: '在 C:/work/beta 中新建会话', exact: true })
    .click();
  await expect(page.getByText('已连接', { exact: true })).toBeAttached();
  await page
    .getByRole('complementary')
    .getByRole('button', { name: '收起侧栏', exact: true })
    .click();
  const input = page.getByRole('textbox', { name: '消息输入' });
  const editor = page.getByRole('region', {
    name: 'Enter loop breakout condition:',
  });
  const goal = page
    .locator('.loop-goal-command')
    .filter({ hasText: '/loop goal 你好' });
  const open = async () => {
    await input.fill('/loop goal 你好');
    await page.getByRole('button', { name: '发送消息' }).click();
    await page.getByRole('button', { name: 'Until custom condition' }).click();
  };
  const commands = () =>
    page.evaluate(() =>
      (window as any).ipcCalls
        .filter((c: any) => c.action?.type === 'prompt')
        .map((c: any) => c.action.message),
    );
  await open();
  const condition = editor.getByRole('textbox', { name: '输入内容' });
  await expect(condition).toBeFocused();
  await expect(condition).toHaveValue('');
  await expect(editor.getByRole('button', { name: '提交' })).toBeDisabled();
  await condition.press('Escape');
  await expect(input).toBeFocused();
  expect(await commands()).toEqual([]);
  await expect(goal).toHaveCount(0);
  await open();
  await condition.fill('检查一');
  await condition.press('End');
  await condition.press('Shift+Enter');
  await page.keyboard.insertText('检查二');
  await page.evaluate(() => {
    (window as any).failPrompt = true;
  });
  await condition.press('Enter');
  await expect(editor.getByRole('alert')).toContainText('模拟发送失败');
  await expect(condition).toHaveValue('检查一\n检查二');
  await expect(goal).toHaveCount(0);
  await page.evaluate(() => {
    (window as any).failPrompt = false;
  });
  await editor.getByRole('button', { name: '提交' }).click();
  await expect(editor).toHaveCount(0);
  await expect(goal).toHaveText('/loop goal 你好');
  await expect
    .poll(commands)
    .toEqual(['/loop custom 检查一\n检查二', '/loop custom 检查一\n检查二']);
});

for (const source of ['npm:pi-agent-loop', undefined] as const) {
  test(`loop remains a normal RPC command for source ${source}`, async ({
    page,
  }) => {
    await page.addInitScript((source) => {
      (window as any).bridgeCommands = [
        {
          name: 'loop',
          source: 'extension',
          sourceInfo: source ? { source } : undefined,
        },
      ];
    }, source);
    await mock(page);
    await page.goto('/');
    const input = page.getByRole('textbox', { name: '消息输入' });
    await expect(input).toBeEnabled();
    await input.fill('/loop goal 你好');
    await input.press('Enter');
    await expect
      .poll(() =>
        page.evaluate(() =>
          (window as any).ipcCalls
            .filter((c: any) => c.action?.type === 'prompt')
            .map((c: any) => c.action.message),
        ),
      )
      .toEqual(['/loop goal 你好']);
    await expect(
      page.getByRole('region', { name: 'Select a loop preset' }),
    ).toHaveCount(0);
  });
}

test('loop cancellation on session switch and explicit arguments keep normal dispatch', async ({
  page,
}) => {
  await page.addInitScript((command) => {
    (window as any).bridgeCommands = [command];
  }, loopCommand);
  await mock(page, 2, true);
  await page.goto('/');
  const recent = page.getByRole('region', { name: '最近', exact: true });
  const input = page.getByRole('textbox', { name: '消息输入' });
  await recent.locator('.history-item').filter({ hasText: '修复登录' }).click();
  await expect(input).toBeEnabled();
  await input.fill('/loop goal 你好');
  await input.press('Enter');
  const menu = page.getByRole('region', { name: 'Select a loop preset' });
  await expect(menu).toBeVisible();
  await recent.locator('.history-item').filter({ hasText: '添加测试' }).click();
  await expect(menu).toHaveCount(0);
  const commands = () =>
    page.evaluate(() =>
      (window as any).ipcCalls
        .filter((c: any) => c.action?.type === 'prompt')
        .map((c: any) => c.action.message),
    );
  expect(await commands()).toEqual([]);
  await recent.locator('.history-item').filter({ hasText: '修复登录' }).click();
  await expect(input).toHaveValue('/loop goal 你好');
  await expect(menu).toHaveCount(0);
  await input.fill('/loop custom 验证结果');
  await input.press('Enter');
  await expect.poll(commands).toEqual(['/loop custom 验证结果']);
  await expect(menu).toHaveCount(0);
});

test('inline plan execution preserves the original selection value', async ({
  page,
}) => {
  await mock(page);
  await page.goto('/');
  await expect(page.getByRole('textbox', { name: '消息输入' })).toBeEnabled();
  await page.evaluate(() =>
    (window as any).emitEvents([
      {
        type: 'extension',
        request: {
          type: 'extension_ui_request',
          id: 'plan-execute',
          method: 'select',
          title: 'Plan mode - what next?',
          options: [
            'Execute the plan (track progress)',
            'Stay in plan mode',
            'Refine the plan',
          ],
        },
      },
    ]),
  );
  const choice = page.getByRole('region', { name: 'Plan mode - what next?' });
  await expect(choice).toBeVisible();
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await choice
    .getByRole('button', {
      name: 'Execute the plan (track progress)',
      exact: true,
    })
    .click();
  await expect(choice).toHaveCount(0);
  await expect
    .poll(() =>
      page.evaluate(() =>
        (window as any).ipcCalls.some(
          (call: any) =>
            call.action?.type === 'extension_response' &&
            call.action.id === 'plan-execute' &&
            call.action.value.value === 'Execute the plan (track progress)',
        ),
      ),
    )
    .toBe(true);
});

for (const method of ['input', 'editor', 'confirm', 'select']) {
  test(`extension ${method} questions stay inline and preserve the chat draft`, async ({
    page,
  }) => {
    await mock(page);
    await page.goto('/');
    const draft = page.getByRole('textbox', { name: '消息输入' });
    await expect(draft).toBeEnabled();
    await draft.fill('保留消息草稿');
    await page.evaluate(
      (method) =>
        (window as any).emitEvents([
          {
            type: 'extension',
            request: {
              type: 'extension_ui_request',
              id: `question-${method}`,
              method,
              title: '补充方案细节',
              message: '请提供你的偏好',
              prefill: '初始内容',
              options: ['选项一', '选项二'],
            },
          },
        ]),
      method,
    );
    const question = page.getByRole('region', { name: '补充方案细节' });
    await expect(question).toBeVisible();
    await expect(page.getByRole('dialog')).toHaveCount(0);
    await expect(draft).toHaveValue('保留消息草稿');
    if (method === 'input' || method === 'editor') {
      const answer = question.getByRole('textbox', { name: '输入内容' });
      await expect(answer).toHaveValue('初始内容');
      await answer.fill('补充回答');
      await question.getByRole('button', { name: '提交', exact: true }).click();
    } else if (method === 'confirm') {
      await question.getByRole('button', { name: '确认', exact: true }).click();
    } else {
      await question
        .getByRole('button', { name: '选项二', exact: true })
        .click();
    }
    await expect(question).toHaveCount(0);
    await expect(draft).toHaveValue('保留消息草稿');
    await expect
      .poll(() =>
        page.evaluate(
          ({ method }) =>
            (window as any).ipcCalls.some(
              (call: any) =>
                call.action?.type === 'extension_response' &&
                call.action.id === `question-${method}` &&
                (method === 'confirm'
                  ? call.action.value.confirmed === true
                  : call.action.value.value ===
                    (method === 'select' ? '选项二' : '补充回答')),
            ),
          { method },
        ),
      )
      .toBe(true);
  });
}

// 提示必须位于正文之外，避免首条消息被遮挡而误判发送失败。
for (const { width, theme, zoom } of [
  { width: 1200, theme: 'light', zoom: 1 },
  { width: 480, theme: 'light', zoom: 1 },
  { width: 1200, theme: 'dark', zoom: 1 },
  { width: 1200, theme: 'dark', zoom: 2 },
]) {
  test(`inline feedback leaves the first plan message visible at width ${width} ${theme} zoom ${zoom}`, async ({
    page,
  }) => {
    await page.setViewportSize({ width, height: 800 * zoom });
    await mock(page, 0);
    await page.addInitScript((theme) => {
      localStorage.setItem('mock-settings', JSON.stringify({ theme }));
      localStorage.setItem(
        'pi-desktop-sidebar',
        JSON.stringify({ sidebar: false }),
      );
    }, theme);
    await page.goto('/');
    if (zoom !== 1)
      await page.evaluate((zoom) => {
        document.documentElement.style.zoom = String(zoom);
        document.documentElement.style.setProperty(
          '--preview-zoom',
          String(zoom),
        );
      }, zoom);
    const input = page.getByRole('textbox', { name: '消息输入' });
    await expect(input).toBeEnabled();
    await input.fill('第一条计划消息');
    await input.press('Enter');
    await expect(
      page
        .getByRole('region', { name: '对话消息' })
        .getByText('第一条计划消息', { exact: true }),
    ).toBeVisible();
    await input.focus();
    await page.evaluate(() =>
      (window as any).emitEvents([
        {
          type: 'extension',
          request: {
            method: 'setStatus',
            statusKey: 'plan-mode',
            statusText: '⏸ plan',
          },
        },
      ]),
    );
    await expect(page.locator('.extension-status')).toHaveText('⏸ plan');
    const originalViewport = await page
      .locator('.transcript:visible')
      .boundingBox();
    const originalInput = await input.boundingBox();
    await page.evaluate(() =>
      (window as any).emitEvents([
        {
          type: 'extension',
          request: {
            method: 'notify',
            message: 'Plan mode enabled. Built-in write tools disabled.',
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
      ]),
    );
    const notice = page.locator('.notice-stack:visible');
    await expect(notice).toContainText('Plan mode enabled');
    await expect(input).toBeFocused();
    const feedback = await notice.boundingBox();
    const message = await page
      .getByRole('region', { name: '对话消息' })
      .getByText('第一条计划消息', { exact: true })
      .boundingBox();
    expect(feedback!.y + feedback!.height).toBeLessThanOrEqual(message!.y);
    expect(feedback!.height / zoom).toBeLessThan(85);
    expect(await page.locator('.transcript:visible').boundingBox()).toEqual(
      originalViewport,
    );
    expect(await input.boundingBox()).toEqual(originalInput);
    await page.getByRole('button', { name: '查看消息提示' }).click();
    expect(await page.locator('.transcript:visible').boundingBox()).toEqual(
      originalViewport,
    );
    expect(await input.boundingBox()).toEqual(originalInput);
    await page
      .getByRole('button', { name: '返回', exact: true })
      .press('Escape');
    await expect(
      page.getByRole('button', { name: '查看消息提示' }),
    ).toBeFocused();
    await input.fill('继续分析');
    await input.press('Enter');
    await expect(
      page.getByText('Plan mode enabled. Built-in write tools disabled.', {
        exact: true,
      }),
    ).toHaveCount(0);
    await expect(page.locator('.extension-status')).toHaveText('⏸ plan');
    await expect(page.getByText('继续分析', { exact: true })).toBeVisible();
  });
}

test('inline feedback prioritizes errors and expands other messages without losing details', async ({
  page,
}) => {
  await mock(page);
  await page.goto('/');
  const input = page.getByRole('textbox', { name: '消息输入' });
  await expect(input).toBeEnabled();
  await page.evaluate(() => {
    const host = window as any;
    host.emitEvents([
      {
        type: 'extension',
        request: {
          method: 'notify',
          message: '计划提示\n' + '长内容'.repeat(100),
        },
      },
    ]);
    host.failPrompt = true;
  });
  // 空提交不清除普通提示；失败反馈与新扩展通知共同验证优先级。
  await input.fill('保留失败草稿');
  await input.press('Enter');
  await expect(page.getByRole('alert')).toContainText('模拟发送失败');
  await page.getByRole('button', { name: '查看消息提示' }).click();
  await page.evaluate(() =>
    (window as any).emitEvents([
      {
        type: 'extension',
        request: {
          method: 'notify',
          message: '计划提示\n' + '长内容'.repeat(100),
        },
      },
    ]),
  );
  await expect(
    page.getByRole('button', { name: '还有 1 条提示' }),
  ).toBeVisible();
  await expect(page.getByText(/^计划提示/)).toBeHidden();
  await page.getByRole('button', { name: '还有 1 条提示' }).click();
  await expect(page.getByText(/^计划提示/)).toBeVisible();
  await page.getByRole('button', { name: '展开详情' }).click();
  await expect(page.getByRole('button', { name: '收起详情' })).toHaveAttribute(
    'aria-expanded',
    'true',
  );
  await expect(input).toHaveValue('保留失败草稿');
  await page.getByRole('button', { name: '收起其他提示' }).click();
  await expect(page.getByRole('alert')).toBeVisible();
  await expect(page.getByText(/^计划提示/)).toBeHidden();
});

test('inline feedback preserves the reading anchor when it appears and disappears', async ({
  page,
}) => {
  await mock(page, 60);
  await page.goto('/');
  const transcript = page.getByRole('region', { name: '对话消息' });
  await expect(transcript).toBeVisible();
  await transcript.hover();
  await page.mouse.wheel(0, -900);
  await expect(page.getByRole('button', { name: '回到底部' })).toBeVisible();
  const anchor = await transcript.evaluate((node) => {
    const top = node.getBoundingClientRect().top;
    const item = [
      ...node.querySelectorAll<HTMLElement>('[data-message-id]'),
    ].find((item) => item.getBoundingClientRect().top >= top)!;
    return {
      id: item.dataset.messageId!,
      top: item.getBoundingClientRect().top,
    };
  });
  await page.evaluate(() =>
    (window as any).emitEvents([
      {
        type: 'extension',
        request: { method: 'notify', message: '计划模式已开启' },
      },
    ]),
  );
  const item = page.locator('[data-message-id="' + anchor.id + '"]');
  await expect
    .poll(async () => (await item.boundingBox())!.y)
    .toBeCloseTo(anchor.top, 0);
  await page.getByRole('button', { name: '关闭提示', exact: true }).click();
  await expect
    .poll(async () => (await item.boundingBox())!.y)
    .toBeCloseTo(anchor.top, 0);
});

for (const [width, theme] of [
  [1200, 'light'],
  [480, 'dark'],
] as const) {
  test(`SSE retry keeps the draft and exposes stop at ${width} ${theme}`, async ({
    page,
  }) => {
    await page.setViewportSize({ width, height: 800 });
    await mock(page);
    await page.addInitScript((theme) => {
      localStorage.setItem('mock-settings', JSON.stringify({ theme }));
      localStorage.setItem(
        'pi-desktop-sidebar',
        JSON.stringify({ sidebar: false }),
      );
    }, theme);
    await page.goto('/');
    const input = page.getByRole('textbox', { name: '消息输入' });
    await expect(input).toBeEnabled();
    await input.fill('保留的后续草稿');
    await page.evaluate((theme) => {
      document.documentElement.dataset.theme = theme;
    }, theme);
    await expect(page.locator('html')).toHaveAttribute('data-theme', theme);
    await input.focus();
    await page.evaluate(() => {
      const host = window as any;
      host.holdRun = true;
      host.emitEvents([
        { type: 'run', state: 'retrying' },
        {
          type: 'extension',
          request: {
            method: 'setStatus',
            statusKey: 'pi-desktop-sse-retry-v1',
            statusText: '响应读取失败，2 秒后重试（1/3）',
          },
        },
      ]);
    });
    await expect(page.locator('.extension-status')).toHaveText(
      '响应读取失败，2 秒后重试（1/3）',
    );
    await expect(page.getByText('正在重试', { exact: true })).toBeVisible();
    await expect(input).toHaveValue('保留的后续草稿');
    await expect(input).toBeFocused();
    await expect(page.getByRole('dialog')).toHaveCount(0);
    await page.screenshot({
      path: `test-results/sse-retry-${width}-${theme}.png`,
    });
    await page.getByRole('button', { name: '停止任务', exact: true }).click();
    await expect
      .poll(() =>
        page.evaluate(() =>
          (window as any).ipcCalls.some(
            (call: any) => call.action?.type === 'stop',
          ),
        ),
      )
      .toBe(true);
    // 模拟桥接清理及最终结算，等待过程不能自行吞掉用户输入。
    await page.evaluate(() =>
      (window as any).emitEvents([
        {
          type: 'extension',
          request: {
            method: 'setStatus',
            statusKey: 'pi-desktop-sse-retry-v1',
          },
        },
        { type: 'run', state: 'idle' },
      ]),
    );
    await expect(page.locator('.extension-status')).toHaveCount(0);
    await expect(input).toHaveValue('保留的后续草稿');
    await expect(
      page.getByRole('button', { name: '发送消息', exact: true }),
    ).toBeVisible();
  });
}

test('plan status is readable and stop cancels the extension choice without hanging', async ({
  page,
}) => {
  await mock(page);
  await page.goto('/');
  const input = page.getByRole('textbox', { name: '消息输入' });
  await expect(input).toBeEnabled();
  await page.evaluate(() => {
    const host = window as any;
    host.planStop = true;
    host.holdRun = true;
    host.emitEvents([
      {
        type: 'extension',
        request: {
          type: 'extension_ui_request',
          method: 'setStatus',
          statusKey: 'plan-mode',
          statusText: '\x1b[38;2;205;154;34m⏸ plan\x1b[39m',
        },
      },
    ]);
  });
  await expect(page.locator('.extension-status')).toHaveText('⏸ plan');
  await input.fill('检查方案');
  await input.press('Enter');
  await page.getByRole('button', { name: '停止任务', exact: true }).click();
  await expect(
    page.getByRole('button', { name: '发送消息', exact: true }),
  ).toBeVisible();
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await expect
    .poll(() =>
      page.evaluate(() =>
        (window as any).ipcCalls.some(
          (call: any) =>
            call.action?.type === 'extension_response' &&
            call.action.id === 'plan-stop' &&
            call.action.value.cancelled,
        ),
      ),
    )
    .toBe(true);
});

test('update notices lead to an inline confirmation and refresh the sidebar count', async ({
  page,
}) => {
  await mock(page, 2, false, 2, true);
  await page.goto('/');
  await page.getByRole('button', { name: '插件 2 项更新' }).click();
  const panel = page.getByRole('region', { name: '更新检查' });
  await expect(panel).toContainText('1.5.0 → 1.6.0');
  await expect(panel).toContainText('由原安装工具管理');
  await expect(
    panel.getByRole('button', { name: '更新 Pi', exact: true }),
  ).toHaveCount(0);
  const updatePlugin = panel.getByRole('button', {
    name: '更新 sample-plugin',
  });
  await updatePlugin.click();
  await expect(panel.getByRole('button', { name: '取消' })).toBeFocused();
  await panel.getByRole('button', { name: '取消' }).click();
  await expect(updatePlugin).toBeFocused();
  expect(
    await page.evaluate(() =>
      (window as any).ipcCalls.filter(
        (call: any) => call.command === 'apply_update',
      ),
    ),
  ).toHaveLength(0);
  await updatePlugin.click();
  await panel.getByRole('button', { name: '确认更新' }).click();
  await expect(panel).toContainText('插件已更新至 2.1.0');
  await expect(
    page.getByRole('button', { name: '插件 1 项更新' }),
  ).toBeVisible();
  await panel.getByRole('button', { name: '检查更新' }).click();
  await expect(panel).not.toContainText('sample-plugin');
  await expect(panel).toContainText('由原安装工具管理');
});

for (const [theme, width] of [
  ['light', 1100],
  ['dark', 740],
] as const) {
  test(`Pi diagnosis works without a command (${theme})`, async ({
    page,
  }, testInfo) => {
    await page.setViewportSize({ width, height: 900 });
    await mock(page, 2, false, 2, true);
    await page.addInitScript((theme) => {
      const host = window as any;
      host.missingPi = true;
      host.themeOverride = theme;
      localStorage.setItem(
        'pi-desktop-sidebar',
        JSON.stringify({ sidebar: false }),
      );
      Object.defineProperty(navigator, 'clipboard', {
        value: {
          writeText: async (value: string) => {
            host.copiedDiagnostic = value;
          },
        },
      });
    }, theme);
    await page.goto('/');
    await page.getByRole('button', { name: '展开侧栏', exact: true }).click();
    await page.getByRole('button', { name: '插件', exact: true }).click();
    await page.getByRole('button', { name: '更新', exact: true }).click();
    const panel = page.getByRole('region', { name: '更新检查' });
    const detect = panel.getByRole('button', { name: '检测 Pi 环境' });
    await detect.focus();
    await detect.press('Enter');
    await expect(panel).toContainText('桌面未找到可解析的 Pi 入口');
    await expect(panel).toContainText('发现 Pi 包目录');
    await expect(panel.getByRole('button', { name: '重新检测' })).toBeFocused();
    await panel.getByText('查看诊断详情', { exact: true }).click();
    await expect(panel).toContainText('私人/npm');
    await panel.getByRole('button', { name: '复制脱敏摘要' }).click();
    await expect(panel).toContainText('已复制诊断摘要');
    const copied: string = await page.evaluate(
      () => (window as any).copiedDiagnostic,
    );
    expect(JSON.parse(copied)).toMatchObject({
      resolutionError: 'PI_NOT_FOUND',
      missingEntryPackages: 1,
    });
    expect(copied).not.toContain('私人');
    await panel.getByText('手动修复指引', { exact: true }).click();
    await page.screenshot({
      path: testInfo.outputPath(`pi-environment-${theme}.png`),
    });
    expect(
      await panel.evaluate((node) => node.scrollWidth <= node.clientWidth),
    ).toBe(true);
    await panel.getByRole('button', { name: '打开 Pi 连接设置' }).click();
    await expect(
      page.getByRole('textbox', { name: 'Pi 入口路径' }),
    ).toBeVisible();
    expect(
      await page.evaluate(() =>
        (window as any).ipcCalls.filter(
          (call: any) => call.command === 'apply_update',
        ),
      ),
    ).toHaveLength(0);
  });
}

test('managed Pi updates through its own IPC and offers verified local rollback', async ({
  page,
}, testInfo) => {
  await mock(page, 2, false, 2, true);
  await page.addInitScript(() => {
    (window as any).managedPi = true;
    (window as any).deferManaged = true;
  });
  await page.goto('/');
  await page.getByRole('button', { name: '插件 2 项更新' }).click();
  const panel = page.getByRole('region', { name: '更新检查' });
  await panel.getByRole('button', { name: '更新 Pi', exact: true }).click();
  await expect(panel).toContainText('PowerShell');
  await page.screenshot({
    path: testInfo.outputPath('managed-pi-confirm.png'),
  });
  await panel.getByRole('button', { name: '确认更新' }).click();
  await expect(panel).toContainText('你可以返回对话');
  await page.getByRole('button', { name: '返回对话' }).click();
  await expect(panel).toHaveCount(0);
  await page.evaluate(() => (window as any).finishManaged());
  await page.getByRole('button', { name: '插件 1 项更新' }).click();
  await expect(panel).toContainText('已切换到 Pi 1.6.0');
  await panel.getByRole('button', { name: '检测 Pi 环境' }).click();
  await panel.getByRole('button', { name: '回退到 Pi 1.5.0' }).click();
  await expect(panel.getByRole('button', { name: '取消回退' })).toBeFocused();
  await panel.getByRole('button', { name: '确认回退' }).click();
  await expect(panel).toContainText('已切换回 Pi 1.5.0');
  await expect(
    panel.getByRole('button', { name: '回退到 Pi 1.5.0' }),
  ).toHaveCount(0);
  expect(
    await page.evaluate(() =>
      (window as any).ipcCalls.filter((c: any) => c.command === 'apply_update'),
    ),
  ).toHaveLength(0);
});

test('settings use native nested menus and remain inside the viewport', async ({
  page,
}) => {
  await mock(page);
  await page.goto('/');
  const input = page.getByRole('textbox', { name: '消息输入' });
  await expect(input).toBeEnabled();
  await input.fill('/settings');
  await input.press('Enter');
  await page.getByRole('option', { name: /自动压缩/ }).click();
  const menu = page.getByRole('listbox', { name: 'Pi 设置 / 自动压缩' });
  await expect(menu).toBeVisible();
  const bounds = await menu.boundingBox();
  expect(bounds!.y).toBeGreaterThanOrEqual(0);
  expect(bounds!.y + bounds!.height).toBeLessThanOrEqual(800);
  await page.screenshot({ path: 'test-results/inline-settings.png' });
  await menu.getByRole('option', { name: '关闭', exact: true }).click();
  await expect(
    page.getByRole('listbox', { name: '/settings · Pi 设置' }),
  ).toBeVisible();
  await page.getByRole('textbox', { name: '搜索菜单' }).press('Escape');
  await expect(input).toHaveValue('/settings');
  expect(
    await page.evaluate(() =>
      (window as any).ipcCalls.some(
        (call: any) =>
          call.action?.type === 'set_auto_compaction' &&
          call.action.enabled === false,
      ),
    ),
  ).toBe(true);
});

test('settings preserve conversation, retain failed edits and save across categories', async ({
  page,
}) => {
  await mock(page, 100);
  await page.goto('/');
  const input = page.getByRole('textbox', { name: '消息输入', exact: true });
  await expect(input).toBeEnabled();
  await input.fill('保留设置前的草稿');
  await page.locator('.transcript:visible').evaluate((node) => {
    (window as any).savedTranscript = node;
    node.scrollTop = 100;
  });
  await page.keyboard.press('Control+,');
  const settings = page.getByRole('region', { name: '应用设置' });
  await expect(
    settings.getByRole('heading', { name: '设置', exact: true }),
  ).toBeFocused();
  await settings.getByRole('radio', { name: '深色', exact: true }).check();
  await page.screenshot({ path: 'test-results/settings-appearance-light.png' });
  await settings.getByRole('button', { name: 'Pi 连接', exact: true }).click();
  await settings
    .getByRole('textbox', { name: /Pi 入口路径/ })
    .fill('/custom/pi');
  await settings
    .getByRole('textbox', { name: /额外 PATH/ })
    .fill('/custom/bin\n\n/other/bin');
  await settings.getByRole('button', { name: '检测 Pi', exact: true }).click();
  await expect(settings.locator('.diagnostic-result')).toContainText(
    'unmocked IPC',
  );
  await settings
    .getByRole('button', { name: '会话与存储', exact: true })
    .click();
  await settings.getByRole('textbox', { name: /会话目录/ }).fill('/sessions');
  await settings.getByRole('button', { name: '返回对话', exact: true }).click();
  await expect(settings).toContainText('有未保存的更改');
  await settings.getByRole('button', { name: '继续编辑', exact: true }).click();
  await page.evaluate(() => {
    (window as any).failSaveOnce = true;
  });
  await settings.getByRole('button', { name: 'Pi 连接', exact: true }).click();
  await settings.getByRole('textbox', { name: /额外 PATH/ }).press('Enter');
  await expect(settings).toContainText('模拟保存失败');
  await settings
    .getByRole('button', { name: '会话与存储', exact: true })
    .click();
  await expect(settings.getByRole('textbox', { name: /会话目录/ })).toHaveValue(
    '/sessions',
  );
  await settings.getByRole('button', { name: '保存设置', exact: true }).click();
  await expect(settings).toHaveCount(0);
  await expect(input).toHaveValue('保留设置前的草稿');
  await expect(input).toBeFocused();
  expect(
    await page
      .locator('.transcript:visible')
      .evaluate((node) => node === (window as any).savedTranscript),
  ).toBe(true);
  const saved = await page.evaluate(() =>
    JSON.parse(localStorage.getItem('mock-settings')!),
  );
  expect(saved).toMatchObject({
    theme: 'dark',
    piPath: '/custom/pi',
    sessionDir: '/sessions',
    extraPath: ['/custom/bin', '/other/bin'],
  });
  await page.reload();
  await page.keyboard.press('Control+,');
  await expect(
    settings.getByRole('radio', { name: '深色', exact: true }),
  ).toBeChecked();
  await page.screenshot({ path: 'test-results/settings-appearance-dark.png' });
  await page.setViewportSize({ width: 480, height: 720 });
  await expect(
    settings.getByRole('button', { name: '保存设置', exact: true }),
  ).toBeInViewport();
  expect(
    await page.evaluate(
      () => document.documentElement.scrollWidth <= window.innerWidth,
    ),
  ).toBe(true);
  await page.screenshot({ path: 'test-results/settings-narrow.png' });
});

test('desktop zoom shortcuts invoke native WebView scaling', async ({
  page,
}) => {
  await mock(page);
  await page.addInitScript(() => {
    const host = window as any;
    host.isTauri = true;
    host.__TAURI_INTERNALS__.metadata = {
      currentWindow: { label: 'main' },
      currentWebview: { label: 'main' },
    };
    host.zoomCalls = [];
    const invoke = host.__TAURI_INTERNALS__.invoke;
    host.__TAURI_INTERNALS__.invoke = async (command: string, args: any) => {
      if (command === 'plugin:webview|set_webview_zoom') {
        host.zoomCalls.push(args);
        return;
      }
      return invoke(command, args);
    };
  });
  await page.goto('/');
  await expect
    .poll(() => page.evaluate(() => (window as any).zoomCalls.at(-1)))
    .toEqual({ label: 'main', value: 1 });
  await page.keyboard.press('Control+=');
  await expect
    .poll(() => page.evaluate(() => (window as any).zoomCalls.at(-1)))
    .toEqual({ label: 'main', value: 1.1 });
  await page.keyboard.press('Control+0');
  await expect
    .poll(() => page.evaluate(() => (window as any).zoomCalls.at(-1)))
    .toEqual({ label: 'main', value: 1 });
});

test('interface zoom shortcuts persist, respect limits and work inside settings', async ({
  page,
}) => {
  await mock(page);
  await page.goto('/');
  const zoom = () =>
    page.evaluate(() => Number(document.documentElement.style.zoom));
  await expect.poll(zoom).toBe(1);
  await page.keyboard.press('Control+=');
  await expect.poll(zoom).toBe(1.1);
  await page.keyboard.press('Control+Shift+=');
  await expect.poll(zoom).toBe(1.2);
  await page.reload();
  await expect.poll(zoom).toBe(1.2);
  await page.keyboard.press('Control+,');
  await expect(page.getByRole('region', { name: '应用设置' })).toBeVisible();
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await expect(page.getByRole('combobox', { name: '界面缩放' })).toHaveCount(0);
  await page.keyboard.press('Control+-');
  await expect.poll(zoom).toBe(1.1);
  await page.getByRole('button', { name: '保存设置', exact: true }).click();
  await expect.poll(zoom).toBe(1.1);
  for (let i = 0; i < 5; i++) {
    await page.keyboard.press('Control+-');
    await expect.poll(zoom).toBe(Math.max(0.8, 1 - i / 10));
  }
  for (let i = 0; i < 9; i++) {
    await page.keyboard.press('Control+=');
    await expect.poll(zoom).toBe(Math.min(1.5, (90 + i * 10) / 100));
  }
  await page.screenshot({ path: 'test-results/interface-zoom-150.png' });
  const shell = await page.locator('.app-shell').boundingBox();
  expect(shell!.height).toBeCloseTo(800, 0);
  await page.keyboard.press('Control+0');
  await expect.poll(zoom).toBe(1);
  await page.keyboard.press('Meta+=');
  await expect.poll(zoom).toBe(1.1);
  await page.keyboard.press('Meta+0');
  await expect.poll(zoom).toBe(1);
});

test('loaded conversation keeps its name when Windows state paths differ and the catalog refresh is empty', async ({
  page,
}) => {
  await mock(page, 2, true);
  await page.addInitScript(() => {
    (window as any).windowsPaths = true;
  });
  await page.goto('/');
  const recent = page.getByRole('region', { name: '最近', exact: true });
  await recent.locator('.history-item').filter({ hasText: '修复登录' }).click();
  await expect(page.locator('.session-loading')).toHaveCount(0);
  await expect(page.locator('.session-title')).toHaveText('修复登录');
  await page.evaluate(() => {
    (window as any).emptyCatalog = true;
  });
  await recent.locator('.history-item').filter({ hasText: '添加测试' }).click();
  await expect(page.locator('.session-loading')).toHaveCount(0);
  await expect(page.locator('.message:visible')).toHaveCount(2);
  // 索引暂时为空仍保留已打开的会话入口。
  await expect(recent.locator('.history-item')).toHaveCount(2);
  await expect(page.locator('.session-title')).toHaveText('添加测试');
  await page.locator('.nav-new').click();
  await expect(page.locator('.session-title')).toHaveText('新对话');
});
test('session title updates before slow cross-project loading completes', async ({
  page,
}) => {
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  await mock(page, 2, true);
  await page.goto('/');
  const recent = page.getByRole('region', { name: '最近', exact: true });
  await recent.locator('.history-item').filter({ hasText: '修复登录' }).click();
  await expect(page.locator('.session-title')).toHaveText('修复登录');
  await expect(page.locator('.message:visible')).toHaveCount(2);
  await page.evaluate(() => {
    (window as any).deferConnection = true;
    (window as any).slowSession = 'beta.jsonl';
  });
  await recent.locator('.history-item').filter({ hasText: '添加测试' }).click();
  await expect(page.locator('.session-title')).toHaveText('添加测试');
  await expect(
    page.getByRole('status', { name: '正在加载会话' }),
  ).toBeVisible();
  await expect(page.locator('.session-loading')).toHaveText('');
  await expect(page.locator('.session-loading svg')).toBeVisible();
  await expect(page.locator('.conversation')).toHaveAttribute(
    'aria-busy',
    'true',
  );
  await expect(page.locator('.message:visible')).toHaveCount(0);
  await expect(
    page.getByRole('textbox', { name: '消息输入', exact: true }),
  ).toBeDisabled();
  expect(
    await page.evaluate(
      () =>
        (window as any).ipcCalls.filter((c: any) => c.command === 'connect_pi')
          .length,
    ),
  ).toBe(3);
  await page.evaluate(() => {
    (window as any).deferConnection = false;
    (window as any).releaseConnection();
  });
  await expect
    .poll(() => page.evaluate(() => typeof (window as any).releaseHistory))
    .toBe('function');
  await expect(page.locator('.session-title')).toHaveText('添加测试');
  await expect(page.locator('.session-loading')).toBeVisible();
  await expect(page.locator('.message:visible')).toHaveCount(0);
  await page.screenshot({ path: 'test-results/session-loading.png' });
  await page.evaluate(() => {
    (window as any).releaseHistory();
  });
  await expect(page.locator('.session-loading')).toHaveCount(0);
  await expect(page.locator('.session-title')).toHaveText('添加测试');
  await expect(page.locator('.message:visible')).toHaveCount(2);
  await expect(page.locator('.conversation')).toHaveAttribute(
    'aria-busy',
    'false',
  );
  await expect(
    page.getByRole('textbox', { name: '消息输入', exact: true }),
  ).toBeEnabled();
  expect(errors).toEqual([]);
});
test('creating a session in another project never remounts the old long transcript', async ({
  page,
}) => {
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  await mock(page, 300, true);
  await page.goto('/');
  const recent = page.getByRole('region', { name: '最近', exact: true });
  await recent.locator('.history-item').filter({ hasText: '修复登录' }).click();
  const transcript = page.locator('.transcript:visible');
  await expect(transcript).toBeVisible();
  await transcript.evaluate((node) => {
    (window as any).originalTranscript = node;
  });
  await page.evaluate(() => {
    (window as any).deferPrompt = true;
    (window as any).historyMessages = [];
  });
  await page
    .getByRole('button', { name: '在 C:/work/beta 中新建会话', exact: true })
    .click();
  await expect(page.locator('.welcome p')).toHaveText('C:/work/beta');
  await expect(transcript).toHaveCount(0);
  const input = page.getByRole('textbox', { name: '消息输入', exact: true });
  await expect(page.getByText('已连接', { exact: true })).toBeVisible();
  await input.fill('首条消息');
  await input.press('Enter');
  await expect
    .poll(() => page.evaluate(() => typeof (window as any).releasePrompt))
    .toBe('function');
  // 等待提交期间仍隐藏原会话，保持它的 DOM 身份和阅读窗口。
  await expect(page.locator('.transcript:visible')).toHaveCount(0);
  await page.evaluate(() => (window as any).releasePrompt());
  await expect(
    page
      .getByRole('region', { name: '对话消息' })
      .getByText('首条消息', { exact: true }),
  ).toBeVisible();
  await expect(
    page.getByRole('region', { name: '对话消息' }),
  ).not.toContainText('这是模拟正文');
  await expect(
    page
      .getByRole('region', { name: '对话消息' })
      .getByText('这是模拟回答。', { exact: true }),
  ).toBeVisible();
  expect(
    await page.evaluate(
      () =>
        (window as any).ipcCalls.filter(
          (call: any) => call.command === 'submit_new_task',
        ).length,
    ),
  ).toBe(0);
  await recent.locator('.history-item').filter({ hasText: '修复登录' }).click();
  await expect(transcript).toBeVisible();
  expect(
    await transcript.evaluate(
      (node) => node === (window as any).originalTranscript,
    ),
  ).toBe(true);
  expect(errors).toEqual([]);
});
test('new conversation without a project starts in the user directory', async ({
  page,
}) => {
  await mock(page, 0);
  await page.goto('/');
  await page.locator('.nav-new').click();
  // 已知用户目录的新对话同样自动准备，重访未发送草稿复用实例。
  await expect(page.getByText('已连接', { exact: true })).toBeVisible();
  await expect(page.locator('.welcome p')).toHaveText('C:/Users/mock');
  await expect(
    page.getByRole('textbox', { name: '消息输入', exact: true }),
  ).toBeEnabled();
  await page.locator('.nav-new').click();
  await expect
    .poll(() =>
      page.evaluate(
        () =>
          (window as any).ipcCalls.filter(
            (c: any) => c.action?.type === 'new_session',
          ).length,
      ),
    )
    .toBe(0);
  const calls = await page.evaluate(() => (window as any).ipcCalls);
  expect(
    calls
      .filter((c: any) => c.command === 'connect_pi')
      .map((c: any) => c.project),
  ).toEqual(['', 'C:/Users/mock']);
  expect(
    calls.filter((c: any) => c.command === 'plugin:dialog|open'),
  ).toHaveLength(0);
});
test('sidebar sections limit projects and persist pinned conversations', async ({
  page,
}) => {
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  await mock(page, 2, true, 8);
  await page.goto('/');
  const projects = page.getByRole('region', { name: '工作项目', exact: true });
  const recent = page.getByRole('region', { name: '最近', exact: true });
  const pinned = page.getByRole('region', { name: '置顶', exact: true });
  await expect(projects.locator('.project-current')).toHaveCount(5);
  await projects.getByRole('button', { name: '显示全部 9 个项目' }).click();
  await expect(projects.locator('.project-current')).toHaveCount(9);
  await projects.locator('.section-toggle').click();
  await expect(projects.locator('.project-current')).toHaveCount(0);
  await projects.locator('.section-toggle').click();
  await expect(projects.locator('.project-current')).toHaveCount(5);
  await expect(recent.locator('.history-item')).toHaveCount(8);
  await expect(recent.locator('.history-item').first()).toContainText(
    '修复登录',
  );
  await recent.locator('.section-toggle').click();
  await expect(recent.locator('.history-item')).toHaveCount(0);
  await recent.locator('.section-toggle').click();
  await recent
    .getByRole('button', { name: '置顶 修复登录', exact: true })
    .click();
  await expect(pinned.locator('.history-item')).toHaveCount(1);
  await expect(pinned.locator('.history-item')).toContainText('修复登录');
  await pinned.locator('.section-toggle').click();
  await expect(pinned.locator('.history-item')).toHaveCount(0);
  await pinned.locator('.section-toggle').click();
  await page.reload();
  await expect(pinned.locator('.history-item')).toContainText('修复登录');
  await pinned.locator('.history-item').click();
  await expect(pinned.locator('.history-item')).toHaveAttribute(
    'aria-current',
    'page',
  );
  await pinned
    .getByRole('button', { name: '取消置顶 修复登录', exact: true })
    .click();
  await expect(pinned.locator('.history-item')).toHaveCount(0);
  await page.reload();
  await expect(pinned.locator('.history-item')).toHaveCount(0);
  await page.getByRole('textbox', { name: '搜索历史会话' }).fill('额外会话 5');
  await expect(projects.locator('.project-current')).toHaveCount(1);
  await expect(projects.locator('.history-item')).toHaveText('额外会话 5');
  await page.screenshot({ path: 'test-results/sidebar-sections.png' });
  expect(errors).toEqual([]);
});
test('workspace tree discovers, expands, searches and restores across projects', async ({
  page,
}) => {
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  await mock(page, 2, true);
  await page.emulateMedia({ colorScheme: 'light' });
  await page.goto('/');
  const projectTree = page.getByRole('region', {
    name: '工作项目',
    exact: true,
  });
  const alpha = page.getByRole('button', { name: 'alpha 1', exact: true });
  const beta = page.getByRole('button', { name: 'beta 1', exact: true });
  await expect(alpha).toHaveAttribute('aria-expanded', 'false');
  await expect(beta).toBeVisible();
  const originalOrder = await projectTree
    .locator('.project-name')
    .allTextContents();
  await expect(
    projectTree.getByRole('button', { name: '修复登录', exact: true }),
  ).toHaveCount(0);
  await alpha.click();
  await beta.click();
  await expect(
    projectTree.getByRole('button', { name: '修复登录', exact: true }),
  ).toBeVisible();
  await expect(
    projectTree.getByRole('button', { name: '添加测试', exact: true }),
  ).toBeVisible();
  expect(
    await page.evaluate(() =>
      (window as any).ipcCalls.filter((c: any) => c.command === 'connect_pi'),
    ),
  ).toHaveLength(1);
  await page.screenshot({ path: 'test-results/workspaces-light.png' });
  await page.getByRole('textbox', { name: '搜索历史会话' }).fill('覆盖率');
  await expect(alpha).toHaveCount(0);
  await expect(
    projectTree.getByRole('button', { name: '添加测试', exact: true }),
  ).toBeVisible();
  await page.getByRole('textbox', { name: '搜索历史会话' }).fill('');
  await projectTree
    .getByRole('button', { name: '修复登录', exact: true })
    .click();
  await expect(
    projectTree.getByRole('button', { name: '修复登录', exact: true }),
  ).toHaveAttribute('aria-current', 'page');
  await projectTree
    .getByRole('button', { name: '添加测试', exact: true })
    .click();
  await expect(
    projectTree.getByRole('button', { name: '添加测试', exact: true }),
  ).toHaveAttribute('aria-current', 'page');
  const calls = await page.evaluate(() =>
    (window as any).ipcCalls
      .filter((c: any) => c.command === 'connect_pi')
      .map((c: any) => c.project),
  );
  // 每个历史会话拥有独立连接，展开项目本身不启动连接。
  expect(calls).toEqual(['', 'C:/work/alpha', 'C:/work/beta']);
  expect(await projectTree.locator('.project-name').allTextContents()).toEqual(
    originalOrder,
  );
  await page.keyboard.press('Control+,');
  await page.getByRole('radio', { name: '跟随系统', exact: true }).check();
  await page.getByRole('button', { name: '保存设置', exact: true }).click();
  await page.emulateMedia({ colorScheme: 'dark' });
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
  await page.screenshot({ path: 'test-results/workspaces-dark.png' });
  await page.emulateMedia({ colorScheme: 'light' });
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'light');
  await beta.focus();
  await expect(beta).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(beta).toHaveAttribute('aria-expanded', 'false');
  expect(errors).toEqual([]);
});
test('recent and project sessions advance only after sending a message', async ({
  page,
}) => {
  await mock(page);
  await page.addInitScript(() => {
    (window as any).sessionCatalog = [
      {
        path: 'older.jsonl',
        id: 'older',
        cwd: 'C:/work/alpha',
        name: '较早发送',
        preview: '',
        timestamp: '2025-01-01',
        lastPromptAt: '2025-01-02T00:00:00.000Z',
        modified: 999,
        warning: null,
      },
      {
        path: 'newer.jsonl',
        id: 'newer',
        cwd: 'C:/work/alpha',
        name: '较近发送',
        preview: '',
        timestamp: '2025-01-01',
        lastPromptAt: '2025-02-01T00:00:00.000Z',
        modified: 1,
        warning: null,
      },
    ];
  });
  await page.goto('/');
  const recent = page.getByRole('region', { name: '最近', exact: true });
  const projects = page.getByRole('region', { name: '工作项目', exact: true });
  await projects.getByRole('button', { name: 'alpha 2', exact: true }).click();
  const recentRows = recent.locator('.history-item');
  const projectRows = projects.locator('.history-item');
  await expect(recentRows.first()).toHaveText('较近发送 alpha');
  await expect(projectRows.first()).toHaveText('较近发送');
  await projects.getByRole('button', { name: '较早发送', exact: true }).click();
  await expect(page.locator('.session-title')).toHaveText('较早发送');
  await expect(recentRows.first()).toHaveText('较近发送 alpha');
  await expect(projectRows.first()).toHaveText('较近发送');
  await page
    .getByRole('textbox', { name: '消息输入', exact: true })
    .fill('新的消息');
  await page
    .getByRole('textbox', { name: '消息输入', exact: true })
    .press('Enter');
  await expect(projectRows.first()).toHaveText('较早发送');
  await expect(recentRows.first()).toHaveText('较早发送 alpha');
});

test('projects support drag and keyboard reordering and retain order after reload', async ({
  page,
}) => {
  await mock(page, 2, true);
  await page.goto('/');
  const tree = page.getByRole('region', { name: '工作项目', exact: true });
  const alpha = tree.getByRole('button', { name: 'alpha 1', exact: true });
  const beta = tree.getByRole('button', { name: 'beta 1', exact: true });
  await expect(alpha).not.toHaveAttribute('draggable', 'true');
  const original = await tree.locator('.project-name').allTextContents();
  await beta.hover();
  await page.mouse.down();
  await alpha.hover({ position: { x: 40, y: 4 } });
  await page.mouse.up();
  await expect
    .poll(() => tree.locator('.project-name').allTextContents())
    .toEqual(['mock', 'beta', 'alpha']);
  await page.reload();
  await expect
    .poll(() => tree.locator('.project-name').allTextContents())
    .toEqual(['mock', 'beta', 'alpha']);
  await beta.focus();
  await page.keyboard.press('Alt+ArrowDown');
  await expect
    .poll(() => tree.locator('.project-name').allTextContents())
    .toEqual(original);
  await expect(beta).toBeFocused();
  await page.screenshot({ path: 'test-results/project-order-light.png' });
  await page.evaluate(() => {
    document.documentElement.dataset.theme = 'dark';
  });
  await page.screenshot({ path: 'test-results/project-order-dark.png' });
  await page.reload();
  await expect
    .poll(() => tree.locator('.project-name').allTextContents())
    .toEqual(original);
});

test('new conversation project picker searches all projects and supports new directories and home', async ({
  page,
}) => {
  await mock(page, 0, true, 8);
  await page.goto('/');
  await page.locator('.nav-new').click();
  const picker = page.getByRole('button', {
    name: '选择新对话项目',
    exact: true,
  });
  await expect(picker).toBeEnabled();
  const callsBefore = await page.evaluate(
    () =>
      (window as any).ipcCalls.filter((c: any) => c.command === 'connect_pi')
        .length,
  );
  await picker.click();
  const panel = page.getByRole('region', { name: '新对话项目', exact: true });
  await expect(
    panel.getByRole('button', { name: /C:\/work\/extra-5/ }),
  ).toBeVisible();
  await page
    .getByRole('textbox', { name: '搜索项目', exact: true })
    .fill('BETA');
  await expect(
    panel.getByRole('button', { name: /C:\/work\/beta/ }),
  ).toBeVisible();
  await expect(
    panel.getByRole('button', { name: /C:\/work\/alpha/ }),
  ).toHaveCount(0);
  expect(
    await page.evaluate(
      () =>
        (window as any).ipcCalls.filter((c: any) => c.command === 'connect_pi')
          .length,
    ),
  ).toBe(callsBefore);
  await page
    .getByRole('textbox', { name: '消息输入', exact: true })
    .fill('保留项目选择前的草稿');
  await picker.click();
  await panel.getByRole('button', { name: /C:\/work\/beta/ }).click();
  await expect(picker).toHaveText('beta');
  await expect(
    page.getByRole('textbox', { name: '消息输入', exact: true }),
  ).toHaveValue('保留项目选择前的草稿');
  await picker.click();
  await page.keyboard.press('Escape');
  await expect(panel).toHaveCount(0);
  await expect(picker).toBeFocused();
  await picker.click();
  await panel.getByRole('button', { name: /新建项目/ }).click();
  await expect(picker).toHaveText('project');
  await picker.click();
  await panel.getByRole('button', { name: /不在此项目工作/ }).click();
  await expect(picker).toHaveText('不在此项目工作');
  const calls = await page.evaluate(() => (window as any).ipcCalls);
  expect(
    calls
      .filter((c: any) => c.command === 'connect_pi')
      .map((c: any) => c.project),
  ).toEqual(['', 'C:/Users/mock', 'C:/work/beta', 'C:/mock/project']);
  await picker.click();
  await page.screenshot({ path: 'test-results/project-picker-light.png' });
  await page.evaluate(() => {
    document.documentElement.dataset.theme = 'dark';
  });
  await page.screenshot({ path: 'test-results/project-picker-dark.png' });
});

test('冷启动直接新建项目会自动准备，慢连接期间保留输入和布局', async ({
  page,
}) => {
  await mock(page, 0, true);
  await page.addInitScript(() => {
    (window as any).failConnectionOnce = true;
    (window as any).deferConnection = true;
  });
  await page.goto('/');
  await expect(page.getByText('连接失败', { exact: true })).toBeVisible();
  await page.locator('.nav-new').click();
  const picker = page.getByRole('button', {
    name: '选择新对话项目',
    exact: true,
  });
  await picker.click();
  await page.getByRole('button', { name: /新建项目/ }).click();
  const input = page.getByRole('textbox', { name: '消息输入', exact: true });
  await expect(page.getByText('正在准备 Pi', { exact: true })).toBeVisible();
  // 准备期间不显示连接入口，避免异步窗口闪现。
  await expect(
    page.getByRole('button', { name: '连接 Pi', exact: true }),
  ).toHaveCount(0);
  await expect(
    page.getByRole('button', { name: '重试连接', exact: true }),
  ).toHaveCount(0);
  await expect(
    page.getByRole('button', { name: 'Pi 连接设置', exact: true }),
  ).toHaveCount(0);
  await expect(input).toBeEnabled();
  await input.fill('连接期间继续编辑');
  await expect(
    page.getByRole('button', { name: '添加文件', exact: true }),
  ).toBeEnabled();
  await expect(
    page.getByRole('button', { name: '发送消息', exact: true }),
  ).toBeDisabled();
  await expect(
    page.getByRole('button', { name: '模型', exact: true }),
  ).toBeDisabled();
  const before = await input.boundingBox();
  await input.press('Enter');
  await expect(input).toHaveValue('连接期间继续编辑');
  await expect
    .poll(() => page.evaluate(() => typeof (window as any).releaseConnection))
    .toBe('function');
  await page.screenshot({
    path: 'test-results/new-project-preparing-light.png',
  });
  await page.evaluate(() => {
    (window as any).deferConnection = false;
    (window as any).releaseConnection();
  });
  await expect(page.getByText('已连接', { exact: true })).toBeVisible();
  await expect(
    page.getByRole('button', { name: '连接 Pi', exact: true }),
  ).toHaveCount(0);
  await expect(
    page.getByRole('button', { name: '重试连接', exact: true }),
  ).toHaveCount(0);
  await expect(
    page.getByRole('button', { name: 'Pi 连接设置', exact: true }),
  ).toHaveCount(0);
  await expect(input).toHaveValue('连接期间继续编辑');
  const after = await input.boundingBox();
  expect(after?.y).toBeCloseTo(before!.y, 0);
  await page.getByRole('button', { name: '模型', exact: true }).click();
  await expect(
    page.getByRole('region', { name: '选择模型', exact: true }),
  ).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(
    page.getByRole('button', { name: '模型', exact: true }),
  ).toBeFocused();
  const calls = await page.evaluate(() => (window as any).ipcCalls);
  expect(
    calls.filter(
      (call: any) =>
        call.command === 'submit_new_task' || call.action?.type === 'prompt',
    ),
  ).toHaveLength(0);
  await page.setViewportSize({ width: 520, height: 800 });
  await page.evaluate(() => {
    document.documentElement.dataset.theme = 'dark';
  });
  await page.screenshot({ path: 'test-results/new-project-ready-dark.png' });
  await input.press('Enter');
  await expect(input).toHaveValue('');
  const sent = await page.evaluate(() => (window as any).ipcCalls);
  expect(
    sent.filter((call: any) => call.command === 'submit_new_task'),
  ).toHaveLength(0);
  expect(
    sent.filter((call: any) => call.action?.type === 'prompt'),
  ).toHaveLength(1);
});

test('新项目目录读取失败可就地重试，连接成功且草稿不丢失', async ({ page }) => {
  await mock(page, 0, true);
  await page.addInitScript(() => {
    (window as any).failConnectionOnce = true;
  });
  await page.goto('/');
  await expect(page.getByText('连接失败', { exact: true })).toBeVisible();
  // 未选择项目时只显示选择项目文件夹，不出现连接入口。
  await expect(
    page.getByRole('button', { name: '选择项目文件夹', exact: true }).last(),
  ).toBeVisible();
  await expect(
    page.getByRole('button', { name: '连接 Pi', exact: true }),
  ).toHaveCount(0);
  await expect(
    page.getByRole('button', { name: '重试连接', exact: true }),
  ).toHaveCount(0);
  await expect(
    page.getByRole('button', { name: 'Pi 连接设置', exact: true }),
  ).toHaveCount(0);
  await page.evaluate(() => {
    (window as any).failModels = true;
  });
  await page.locator('.nav-new').click();
  await page
    .getByRole('button', { name: '选择新对话项目', exact: true })
    .click();
  await page.getByRole('button', { name: /新建项目/ }).click();
  await expect(page.getByText('已连接', { exact: true })).toBeVisible();
  await expect(
    page.getByRole('button', { name: '连接 Pi', exact: true }),
  ).toHaveCount(0);
  await expect(
    page.getByRole('button', { name: '重试连接', exact: true }),
  ).toHaveCount(0);
  await expect(
    page.getByRole('button', { name: 'Pi 连接设置', exact: true }),
  ).toHaveCount(0);
  const input = page.getByRole('textbox', { name: '消息输入', exact: true });
  await input.fill('目录错误仍保留');
  await page.getByRole('button', { name: '模型', exact: true }).click();
  await expect(
    page.getByRole('alert').filter({ hasText: '模型目录暂时不可读' }),
  ).toBeVisible();
  const before = await page.evaluate(
    () =>
      (window as any).ipcCalls.filter(
        (call: any) => call.command === 'connect_pi',
      ).length,
  );
  await page.evaluate(() => {
    (window as any).failModels = false;
  });
  await page.getByRole('button', { name: '重试加载模型', exact: true }).click();
  await expect(
    page.getByRole('textbox', { name: '搜索模型', exact: true }),
  ).toBeFocused();
  await expect(page.getByText('1 个模型', { exact: true })).toBeVisible();
  await expect(input).toHaveValue('目录错误仍保留');
  expect(
    await page.evaluate(
      () =>
        (window as any).ipcCalls.filter(
          (call: any) => call.command === 'connect_pi',
        ).length,
    ),
  ).toBe(before);
});

test('新建项目准备失败结算后保留原因与重试入口，重试成功且草稿不丢', async ({
  page,
}) => {
  await mock(page, 0, true);
  await page.addInitScript(() => {
    (window as any).failConnectionOnce = true;
  });
  await page.goto('/');
  await expect(page.getByText('连接失败', { exact: true })).toBeVisible();
  // 冷启动失败已消耗一次失败，再让新建项目的准备失败一次。
  await page.evaluate(() => {
    (window as any).failConnectionOnce = true;
  });
  await page.locator('.nav-new').click();
  await page
    .getByRole('button', { name: '选择新对话项目', exact: true })
    .click();
  await page.getByRole('button', { name: /新建项目/ }).click();
  await expect(
    page.locator('.project-connection-actions p[role="alert"]'),
  ).toContainText('找不到 Pi，请检查启动路径');
  await expect(
    page.getByRole('button', { name: '重试连接', exact: true }),
  ).toBeVisible();
  await expect(
    page.getByRole('button', { name: '连接 Pi', exact: true }),
  ).toHaveCount(0);
  await expect(
    page.getByRole('button', { name: 'Pi 连接设置', exact: true }),
  ).toHaveCount(0);
  const input = page.getByRole('textbox', { name: '消息输入', exact: true });
  await input.fill('失败后保留的草稿');
  await page.getByRole('button', { name: '重试连接', exact: true }).click();
  await expect(page.getByText('已连接', { exact: true })).toBeVisible();
  await expect(input).toHaveValue('失败后保留的草稿');
  await expect(
    page.getByRole('button', { name: '重试连接', exact: true }),
  ).toHaveCount(0);
  await expect(
    page.getByRole('button', { name: 'Pi 连接设置', exact: true }),
  ).toHaveCount(0);
  expect(
    await page.evaluate(() =>
      (window as any).ipcCalls.some(
        (call: any) =>
          call.command === 'submit_new_task' || call.action?.type === 'prompt',
      ),
    ),
  ).toBe(false);
});

test('welcome, project, conversation, send and shortcuts', async ({ page }) => {
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  await mock(page);
  await page.goto('/');
  await expect(page.getByText('已连接', { exact: true })).toBeVisible();
  await page
    .getByRole('button', { name: '选择项目文件夹', exact: true })
    .last()
    .click();
  await expect(page.getByText('已连接', { exact: true })).toBeVisible();
  await expect(page.locator('.message:visible')).toHaveCount(2);
  await page
    .getByRole('textbox', { name: '消息输入', exact: true })
    .fill('测试发送');
  await page
    .getByRole('textbox', { name: '消息输入', exact: true })
    .press('Enter');
  await expect(page.getByText('这是模拟回答。', { exact: true })).toBeVisible();
  await page.keyboard.press('Control+,');
  await expect(page.getByRole('region', { name: '应用设置' })).toBeVisible();
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await page.keyboard.press('Escape');
  await expect(page.getByRole('region', { name: '应用设置' })).toHaveCount(0);
  await page.screenshot({ path: 'test-results/conversation.png' });
  expect(errors).toEqual([]);
});
test('full-content actions only appear for truncated messages and still open the remaining text', async ({
  page,
}) => {
  await mock(page);
  await page.addInitScript(() => {
    const message = (id: string, role: string, truncated: boolean) => ({
      id,
      role,
      text: `正文 ${id}`,
      thinking: '',
      status: 'done',
      contentRef: id,
      name: '工具',
      truncated,
    });
    (window as any).historyMessages = [
      message('short-answer', 'assistant', false),
      message('short-tool', 'toolResult', false),
      message('long-tool', 'toolResult', true),
      message('long-answer', 'assistant', true),
    ];
    (window as any).bodies = {
      'long-answer': 'a'.repeat(65536) + '剩余正文',
      'short-tool': '正文 short-tool',
      'long-tool': '正文 long-tool\n末尾工具正文',
    };
  });
  await page.goto('/');
  await page
    .getByRole('button', { name: '选择项目文件夹', exact: true })
    .last()
    .click();
  await page.locator('.process-heading:visible').click();
  const messages = page.locator('.message:visible');
  await expect(messages).toHaveCount(4);
  await expect(
    messages
      .filter({ hasText: '正文 short-answer' })
      .getByRole('button', { name: '查看完整正文' }),
  ).toHaveCount(0);
  // 折叠工具不展示正文，用消息标识定位，避免依赖尚未展开的内容。
  const shortTool = page.locator('[data-message-id="short-tool"]');
  await shortTool.locator('.tool-heading').click();
  await expect(
    shortTool.getByRole('button', { name: '分块查看完整输出' }),
  ).toHaveCount(0);
  const longTool = page.locator('[data-message-id="long-tool"]');
  await longTool.locator('.tool-heading').click();
  await expect(
    longTool.getByText('末尾工具正文', { exact: true }),
  ).toBeVisible();
  await expect(
    longTool.getByRole('button', { name: '分块查看完整输出' }),
  ).toHaveCount(0);
  await page.getByRole('button', { name: '查看完整正文', exact: true }).click();
  const dialog = page.getByRole('dialog');
  await expect(dialog).toBeVisible();
  await dialog.getByRole('button', { name: '下一块', exact: true }).click();
  await expect(dialog.locator('.full-content')).toHaveText('剩余正文');
  await expect(
    dialog.getByRole('button', { name: '已到末尾', exact: true }),
  ).toBeDisabled();
});
test('tool summaries expand inline with code, edit diff, parameters and truncation notices', async ({
  page,
}) => {
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  await mock(page, 0);
  await page.addInitScript(() => {
    const host = window as any;
    const diff = [
      ' 1 const keep = true;',
      '-2 const value = "old";',
      '+2 const value = "new";',
      ' 3 // context',
      ...Array.from(
        { length: 15 },
        (_, i) => `+${i + 3} const added${i} = true;`,
      ),
    ].join('\n');
    const shell = Array.from({ length: 12 }, (_, i) => `shell line ${i}`).join(
      '\n',
    );
    host.bodies = {
      read: 'const answer: number = 42;\n<script>alert("unsafe")</script>',
      diff,
      shell,
      write: '写入成功',
      written: 'const written = true;',
      args: '{"path":"src/new.ts"}',
    };
    const message = (id: string, name: string, text: string, tool: object) => ({
      id,
      role: 'toolResult',
      name,
      text,
      thinking: '',
      status: 'done',
      contentRef: id,
      truncated: false,
      tool: { callId: id, name, ...tool },
    });
    host.historyMessages = [
      message('read', 'read', host.bodies.read, {
        path: 'src/read.ts',
        offset: 10,
        limit: 2,
        outputLines: 2,
      }),
      message('edit', 'edit', '编辑成功', {
        path: 'src/edit.ts',
        diffRef: 'diff',
        diffPreview: diff.split('\n').slice(0, 10).join('\n'),
        diffLines: 19,
        addedLines: 16,
        removedLines: 1,
        outputLines: 1,
      }),
      message('shell', 'bash', shell, {
        command: 'echo "hello"',
        tail: shell.split('\n').slice(-5).join('\n'),
        outputLines: 12,
        truncation: {
          truncated: true,
          truncatedBy: 'lines',
          outputLines: 12,
          totalLines: 99,
        },
        fullOutputPath: 'C:/tmp/full.txt',
      }),
      message('write', 'write', '写入成功', {
        path: 'src/new.ts',
        writeRef: 'written',
        addedLines: 1,
        removedLines: 0,
        argsRef: 'args',
        outputLines: 1,
      }),
    ];
  });
  await page.goto('/');
  await page
    .getByRole('button', { name: '选择项目文件夹', exact: true })
    .last()
    .click();
  await page.locator('.process-heading:visible').click();
  const read = page
    .locator('.tool-step')
    .filter({ has: page.locator('.tool-path', { hasText: 'src/read.ts' }) });
  await expect(read.locator('.tool-code')).toHaveCount(0);
  // 先模拟用户上滚退出底部跟随，避免 WebKit 的自动滚入与跟随帧争夺位置。
  await page.locator('.transcript:visible').hover();
  await page.mouse.wheel(0, -240);
  await page.locator('.transcript:visible').evaluate((node) => {
    node.scrollTop = 0;
  });
  await read.locator('.tool-heading').click();
  await expect(read.locator('.hljs-keyword').first()).toBeVisible();
  await expect(read.locator('.tool-code')).toContainText(
    '<script>alert("unsafe")</script>',
  );
  expect(
    await page.evaluate(
      () => document.querySelectorAll('.tool-step script').length,
    ),
  ).toBe(0);
  const edit = page
    .locator('.tool-step')
    .filter({ has: page.locator('.tool-path', { hasText: 'src/edit.ts' }) });
  await expect(edit.locator('.tool-code')).toHaveCount(0);
  await expect(edit.locator('.change-added')).toHaveText('+16');
  await expect(edit.locator('.change-removed')).toHaveText('−1');
  const view = edit.getByRole('button', { name: '查看变更', exact: true });
  await view.click();
  const panel = page.getByRole('complementary', { name: '变更' });
  await expect(panel.locator('.diff-removed mark')).toHaveText('old');
  await expect(panel.locator('.diff-added mark')).toHaveText('new');
  await expect(panel).toContainText('+17 const added14 = true;');
  await panel.getByRole('button', { name: '关闭变更' }).click();
  await expect(view).toBeFocused();
  const shell = page
    .locator('.tool-step')
    .filter({ has: page.locator('.tool-name', { hasText: /^bash$/ }) });
  await expect(shell.locator('.tool-code')).toHaveCount(0);
  await expect(shell.locator('.tool-command')).toHaveText('echo "hello"');
  await expect(shell.locator('.tool-warning')).toHaveCount(0);
  await shell.locator('.tool-heading').click();
  await expect(shell.getByText('shell line 0', { exact: true })).toBeVisible();
  await expect(shell.locator('.tool-warning').first()).toContainText('12 / 99');
  const write = page
    .locator('.tool-step')
    .filter({ has: page.locator('.tool-path', { hasText: 'src/new.ts' }) });
  await expect(write.locator('.tool-toggle-label')).toHaveCount(0);
  await write.getByRole('button', { name: '查看变更', exact: true }).click();
  await expect(write.locator('.change-added')).toHaveText('+1');
  await expect(write.locator('.change-removed')).toHaveText('−0');
  await expect(panel).toContainText('新增内容');
  await expect(panel).not.toContainText('缺少修改前版本');
  await expect(panel.locator('.language-typescript .hljs-keyword')).toHaveText(
    'const',
  );
  await panel.getByRole('button', { name: '关闭变更' }).click();
  await expect(write.locator('.tool-expanded')).toHaveCount(0);
  await page.screenshot({ path: 'test-results/tools-light.png' });
  await page.evaluate(() => {
    document.documentElement.dataset.theme = 'dark';
  });
  await page.screenshot({ path: 'test-results/tools-dark.png' });
  expect(errors).toEqual([]);
});

test('large tool output retries and reads explicit chunks in its own scroll box', async ({
  page,
}) => {
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  await mock(page, 0);
  await page.addInitScript(() => {
    const host = window as any;
    const text =
      Array.from({ length: 1200 }, (_, i) => `${i}: ${'x'.repeat(160)}`).join(
        '\n',
      ) + '\n最后一行';
    host.bodies = { large: text };
    host.failContentOnce = 'large';
    host.historyMessages = [
      {
        id: 'large',
        role: 'toolResult',
        name: 'custom',
        text: text.slice(0, 65536),
        thinking: '',
        status: 'done',
        contentRef: 'large',
        truncated: true,
        tool: { callId: 'large', name: 'custom', outputLines: 1201 },
      },
    ];
  });
  await page.goto('/');
  await page
    .getByRole('button', { name: '选择项目文件夹', exact: true })
    .last()
    .click();
  await page.locator('.process-heading:visible').click();
  const tool = page.locator('.tool-step');
  await tool.locator('.tool-heading').click();
  await expect(tool.getByRole('alert')).toContainText('模拟正文读取失败');
  await tool.getByRole('button', { name: '重试读取', exact: true }).click();
  await expect(tool.locator('.tool-expanded .tool-code')).toBeVisible();
  while (
    await tool
      .getByRole('button', { name: '继续加载输出', exact: true })
      .count()
  ) {
    await tool
      .getByRole('button', { name: '继续加载输出', exact: true })
      .click();
  }
  await expect(tool).toContainText('已到末尾');
  await page.locator('.transcript:visible').evaluate((node) => {
    node.scrollTop = node.scrollHeight;
  });
  await expect(tool.getByText('最后一行', { exact: true })).toBeVisible();
  await tool.locator('.tool-expanded .tool-code').evaluate((node) => {
    node.scrollTop = node.scrollHeight;
  });
  expect(await tool.locator('.tool-code-line').count()).toBe(1201);
  await tool.locator('.tool-heading').click();
  await expect(tool.locator('.tool-expanded')).toHaveCount(0);
  await expect(page.getByRole('dialog')).toHaveCount(0);
  expect(errors).toEqual([]);
});

test('tool expansion survives scrolling and updates from running to complete', async ({
  page,
}) => {
  await mock(page, 0);
  await page.addInitScript(() => {
    const host = window as any;
    const tool = {
      id: 'live-tool',
      role: 'toolResult',
      name: 'bash',
      text: 'partial',
      thinking: '',
      status: 'running',
      contentRef: null,
      tool: {
        callId: 'live-tool',
        name: 'bash',
        command: 'echo output',
        tail: 'partial',
        outputLines: 1,
      },
    };
    host.liveTool = tool;
    host.bodies = { finished: 'completed output' };
    host.historyMessages = [
      ...Array.from({ length: 80 }, (_, i) => ({
        id: `m${i}`,
        role: 'user',
        text: `previous ${i}`,
        thinking: '',
        status: 'done',
        contentRef: null,
        name: null,
      })),
      tool,
    ];
  });
  await page.goto('/');
  await page
    .getByRole('button', { name: '选择项目文件夹', exact: true })
    .last()
    .click();
  await page.locator('.process-heading:visible').click();
  const tool = page.locator('.tool-step');
  await expect(tool.locator('.tool-state')).toHaveText('执行中');
  await tool.locator('.tool-heading').click();
  await page.evaluate(() => {
    const host = window as any;
    host.emitEvents([
      {
        type: 'message',
        message: {
          ...host.liveTool,
          status: 'done',
          text: 'completed output',
          contentRef: 'finished',
          tool: { ...host.liveTool.tool, tail: 'completed output' },
        },
      },
    ]);
  });
  await expect(tool.locator('.tool-state')).toHaveText('已完成');
  await expect(
    tool.getByRole('region', { name: '工具正文', exact: true }),
  ).toContainText('completed output');
  const transcript = page.getByRole('region', {
    name: '对话消息',
    exact: true,
  });
  await transcript.hover();
  await page.mouse.wheel(0, -1000);
  await transcript.evaluate((node) => {
    node.scrollTop = 0;
  });
  await expect(tool).toHaveCount(1);
  await expect(
    page.getByRole('button', { name: '回到底部', exact: true }),
  ).toBeVisible();
  await transcript.evaluate((node) => {
    node.scrollTop = node.scrollHeight;
  });
  await expect(tool.locator('.tool-heading')).toHaveAttribute(
    'aria-expanded',
    'true',
  );
  await expect(
    tool.getByRole('region', { name: '工具正文', exact: true }),
  ).toContainText('completed output');
});

test('queued guidance is visible immediately and is replaced when Pi consumes it, with a filled stop button', async ({
  page,
}) => {
  await mock(page, 0);
  await page.goto('/');
  await page
    .getByRole('button', { name: '选择项目文件夹', exact: true })
    .last()
    .click();
  await page.evaluate(() => {
    const host = window as any;
    host.holdRun = true;
    host.queuePrompts = true;
  });
  const input = page.getByRole('textbox', { name: '消息输入', exact: true });
  await input.fill('开始长任务');
  await input.press('Enter');
  const stop = page.getByRole('button', { name: '停止任务', exact: true });
  await expect(stop).toBeVisible();
  expect(
    await stop.evaluate((node) => getComputedStyle(node).backgroundColor),
  ).not.toBe('rgba(0, 0, 0, 0)');
  await input.fill('先修复登录，再处理样式');
  await input.press('Enter');
  const row = page
    .locator('.message.user:visible')
    .filter({ hasText: '先修复登录，再处理样式' });
  await expect(row).toHaveCount(1);
  await expect(row.locator('.delivery-status')).toHaveText(
    '引导消息 · 等待处理',
  );
  await page.evaluate(() => {
    (window as any).emitEvents([
      {
        type: 'message',
        message: {
          id: 'consumed-guidance',
          role: 'user',
          text: '先修复登录，再处理样式',
          thinking: '',
          status: 'done',
          contentRef: null,
          name: null,
        },
      },
    ]);
  });
  await expect(row).toHaveCount(1);
  await expect(row.locator('.delivery-status')).toHaveCount(0);
  await expect(stop).toBeVisible();
});

test('running tasks accept direct steering and follow-up messages without stopping', async ({
  page,
}) => {
  await mock(page, 0);
  await page.goto('/');
  await page
    .getByRole('button', { name: '选择项目文件夹', exact: true })
    .last()
    .click();
  await page.evaluate(() => {
    (window as any).holdRun = true;
  });
  const input = page.getByRole('textbox', { name: '消息输入', exact: true });
  await input.fill('开始长任务');
  await input.press('Enter');
  await expect(
    page.getByRole('button', { name: '停止任务', exact: true }),
  ).toBeVisible();
  await expect(input).toBeEnabled();
  await input.fill('先处理登录问题');
  await input.press('Enter');
  await expect(input).toHaveValue('');
  await expect(
    page.getByRole('status').filter({ hasText: '引导消息已提交' }),
  ).toBeVisible();
  await input.fill('增加测试覆盖');
  await page.getByRole('button', { name: '发送引导', exact: true }).click();
  await expect(input).toHaveValue('');
  await input.fill('完成后检查文档');
  await page.getByRole('button', { name: '完成后发送', exact: true }).click();
  await expect(input).toHaveValue('');
  await expect(
    page.getByRole('button', { name: '停止任务', exact: true }),
  ).toBeVisible();
  const actions = await page.evaluate(() =>
    (window as any).ipcCalls
      .filter((call: any) => call.command === 'perform')
      .map((call: any) => call.action),
  );
  expect(
    actions
      .filter((action: any) => action.type === 'prompt')
      .map((action: any) => action.mode),
  ).toEqual([undefined, 'steer', 'steer', 'followUp']);
  expect(actions.some((action: any) => action.type === 'stop')).toBe(false);
});

test('long tool output scrolls independently and contains boundary gestures', async ({
  page,
}) => {
  await mock(page, 0);
  await page.addInitScript(() => {
    (window as any).historyMessages = Array.from({ length: 40 }, (_, i) => ({
      id: String(i),
      role: 'toolResult',
      name: 'bash',
      thinking: '',
      status: 'done',
      contentRef: null,
      text: 'line\n'.repeat(600),
      tool: {
        callId: String(i),
        name: 'bash',
        command: 'echo output',
        tail: 'line',
        outputLines: 600,
      },
    }));
  });
  await page.goto('/');
  await page.locator('.process-heading:visible').click();
  const tool = page.locator('.tool-step').last();
  await tool.locator('.tool-heading').click();
  const code = tool.locator('.tool-expanded .tool-code');
  await code.hover();
  const root = page.locator('.transcript:visible');
  const top = await root.evaluate((node) => node.scrollTop);
  await page.mouse.wheel(0, 240);
  await expect
    .poll(() => code.evaluate((node) => node.scrollTop))
    .toBeGreaterThan(100);
  expect(await root.evaluate((node) => node.scrollTop)).toBe(top);
  await code.evaluate((node) => {
    node.scrollTop = 0;
  });
  await page.mouse.wheel(0, -240);
  await page.waitForTimeout(150);
  expect(await root.evaluate((node) => node.scrollTop)).toBe(top);
});

for (const kind of ['many lines', 'few wrapped lines', 'virtual rows']) {
  test(`expanded code keeps collapse accessible with ${kind}`, async ({
    page,
  }) => {
    await mock(page, 0);
    await page.addInitScript((kind) => {
      const host = window as any;
      const text =
        kind === 'few wrapped lines'
          ? Array.from(
              { length: 3 },
              (_, i) => `${i}: ${'长文本abcdef'.repeat(800)}`,
            ).join('\n')
          : Array.from(
              { length: kind === 'virtual rows' ? 600 : 180 },
              (_, i) => `const line${i} = ${i};`,
            ).join('\n');
      host.bodies = { sticky: text };
      host.historyMessages = [
        // 工具位于真实对话后段，必须覆盖虚拟消息项的非零纵向偏移。
        ...Array.from({ length: 40 }, (_, i) => ({
          id: `before-sticky-${i}`,
          role: 'user',
          text: `之前的消息 ${i}`,
          thinking: '',
          status: 'done',
          contentRef: null,
          name: null,
        })),
        {
          id: 'sticky',
          role: 'toolResult',
          name: 'read',
          text,
          thinking: '',
          status: 'done',
          contentRef: 'sticky',
          tool: {
            callId: 'sticky',
            name: 'read',
            path: 'src/sticky.ts',
            outputLines:
              kind === 'few wrapped lines'
                ? 3
                : kind === 'virtual rows'
                  ? 600
                  : 180,
          },
        },
      ];
    }, kind);
    await page.goto('/');
    await page
      .getByRole('button', { name: '选择项目文件夹', exact: true })
      .last()
      .click();
    const transcript = page.getByRole('region', {
      name: '对话消息',
      exact: true,
    });
    await page.locator('.process-heading:visible').click();
    const heading = page.locator('.tool-heading');
    await heading.click();
    await expect(page.locator('.tool-code-line')).toHaveCount(
      kind === 'few wrapped lines' ? 3 : kind === 'virtual rows' ? 600 : 180,
    );
    const code = page.locator('.tool-expanded .tool-code');
    for (const width of [1200, 480]) {
      await page.setViewportSize({ width, height: 900 });
      const backdrop = page.getByRole('button', {
        name: '收起侧栏',
        exact: true,
      });
      if (await backdrop.isVisible()) await backdrop.click();
      // 按真实几何位置滚到正文中段，禁止测试自动寻找标题掩盖吸顶失效。
      await code.evaluate((node) => {
        node.scrollTop = (node.scrollHeight - node.clientHeight) / 2;
        const area = node.closest('.transcript')!;
        area.scrollTop = area.scrollHeight;
      });
      await expect
        .poll(() => code.evaluate((node) => node.scrollTop))
        .toBeGreaterThan(0);
      await expect(heading).toBeInViewport({ ratio: 1 });
      await expect
        .poll(() =>
          heading.evaluate((node) => {
            const rect = node.getBoundingClientRect();
            const hit = document.elementFromPoint(
              rect.right - 20,
              rect.top + rect.height / 2,
            );
            return node.contains(hit);
          }),
        )
        .toBe(true);
    }
    await expect(heading).toBeInViewport();
    await expect(heading.locator('.tool-toggle-label')).toHaveText('收起详情');
    await heading.click();
    await expect(heading).toHaveAttribute('aria-expanded', 'false');
    await expect(page.locator('.tool-expanded')).toHaveCount(0);
    await expect(heading).toBeFocused();
    await expect(heading).toBeInViewport();
    await heading.click();
    const collapse = page.getByRole('button', {
      name: '收起输出',
      exact: true,
    });
    // 末尾按钮保持普通布局，仅在真正读到末尾时出现。
    await transcript.evaluate((node) => {
      node.scrollTop = node.scrollHeight;
    });
    await expect(collapse).toBeInViewport({ ratio: 1 });
    // 命中测试确保按钮没有被正文或输入区覆盖，也不让 click 自动滚动掩盖问题。
    await expect
      .poll(() =>
        collapse.evaluate((node) => {
          const rect = node.getBoundingClientRect();
          return node.contains(
            document.elementFromPoint(
              rect.x + rect.width / 2,
              rect.y + rect.height / 2,
            ),
          );
        }),
      )
      .toBe(true);
    await collapse.click({ trial: true });
    await collapse.focus();
    await collapse.press('Enter');
    await expect(heading).toHaveAttribute('aria-expanded', 'false');
    await expect(heading).toBeFocused();
    await expect(heading).toBeInViewport();
  });
}

test('successful sends resume bottom follow while failures preserve reading position', async ({
  page,
}) => {
  await mock(page, 100);
  await page.goto('/');
  const transcript = page.locator('.transcript:visible');
  const input = page.getByRole('textbox', { name: '消息输入', exact: true });
  const distance = () =>
    transcript.evaluate(
      (node) => node.scrollHeight - node.clientHeight - node.scrollTop,
    );
  const pause = async () => {
    await transcript.hover();
    await page.mouse.wheel(0, -360);
    await expect.poll(distance).toBeGreaterThan(200);
  };
  await expect.poll(distance).toBeLessThan(3);
  await pause();
  await input.fill('失败时保留阅读位置');
  await page.evaluate(() => {
    (window as any).failPrompt = true;
  });
  const before = await transcript.evaluate((node) => node.scrollTop);
  await input.press('Enter');
  await expect(
    page.getByRole('alert').filter({ hasText: '模拟发送失败' }),
  ).toBeVisible();
  await expect(input).toHaveValue('失败时保留阅读位置');
  await expect
    .poll(() => transcript.evaluate((node) => node.scrollTop))
    .toBe(before);
  await page.evaluate(() => {
    (window as any).failPrompt = false;
  });
  await input.press('Enter');
  await expect(input).toHaveValue('');
  await expect.poll(distance).toBeLessThan(3);
  const append = () =>
    page.evaluate(() =>
      (window as any).emitEvents([
        {
          type: 'message',
          message: {
            id: 'new-assistant',
            role: 'assistant',
            text: '持续回复\\n'.repeat(100),
            presentation: 'answer',
            thinking: '',
            status: 'streaming',
            contentRef: null,
            name: null,
          },
        },
      ]),
    );
  await append();
  await expect.poll(distance).toBeLessThan(3);
  await pause();
  const reading = await transcript.evaluate((node) => node.scrollTop);
  await append();
  await expect
    .poll(() => transcript.evaluate((node) => node.scrollTop))
    .toBe(reading);
  // 引导与后续消息排队成功，也应回到底部；延迟期间保持阅读位置。
  for (const mode of ['steer', 'followUp']) {
    await page.evaluate(() => {
      const host = window as any;
      host.queuePrompts = true;
      host.deferPrompt = true;
      host.emitEvents([{ type: 'run', state: 'running' }]);
    });
    await input.fill(`发送 ${mode}`);
    if (mode === 'steer') await input.press('Enter');
    else
      await page
        .getByRole('button', { name: '完成后发送', exact: true })
        .click();
    await expect
      .poll(() => page.evaluate(() => typeof (window as any).releasePrompt))
      .toBe('function');
    await expect.poll(distance).toBeGreaterThan(100);
    await page.evaluate(() => {
      const host = window as any;
      host.releasePrompt();
      delete host.releasePrompt;
    });
    await expect(input).toHaveValue('');
    await expect.poll(distance).toBeLessThan(3);
    await pause();
  }
});

for (const { width, theme, zoom } of [
  { width: 1280, theme: 'light', zoom: 1 },
  { width: 480, theme: 'dark', zoom: 1 },
  { width: 1200, theme: 'dark', zoom: 2 },
]) {
  test(`answer typography keeps mixed prose and wide blocks readable at ${width} ${theme} ${zoom}x`, async ({
    page,
  }, testInfo) => {
    const paragraph =
      '「中英混排」需要为中文标点、English words 与行内 `TypeScript` 留出自然的换行位置。'.repeat(
        3,
      );
    const longPath =
      'src/components/' + 'mixedTypography/'.repeat(18) + 'index.ts';
    const heading = '中文排版与 English Typography';
    const answer = [
      `# ${heading}`,
      paragraph,
      '## 标题和列表',
      '- 第一项\n  - 子项（保留缩进）\n- 检查 `npm run build`',
      '#### 小节标题',
      '> 段落、引用和列表沿同一条正文左边线排列。',
      `| 路径 | 内容 |\n| --- | --- |\n| \`${longPath}\` | 表格可以横向滚动 |`,
      `\`\`\`text\n${longPath}\n\`\`\``,
    ].join('\n\n');
    await page.setViewportSize({ width, height: zoom === 2 ? 1400 : 900 });
    await mock(page, 0);
    await page.addInitScript(
      ({ theme, answer }) => {
        const host = window as any;
        host.themeOverride = theme;
        host.typographyMessage = {
          id: 'typography',
          role: 'assistant',
          presentation: 'answer',
          status: 'streaming',
          text: answer,
          thinking: '',
          contentRef: null,
          name: null,
        };
        host.historyMessages = [host.typographyMessage];
      },
      { theme, answer },
    );
    await page.goto('/');
    if (zoom !== 1)
      await page.evaluate((zoom) => {
        document.documentElement.style.zoom = String(zoom);
        document.documentElement.style.setProperty(
          '--preview-zoom',
          String(zoom),
        );
      }, zoom);
    await expect(page.locator('html')).toHaveAttribute('data-theme', theme);
    if (width < 900 || zoom === 2)
      await page
        .locator('.sidebar-brand')
        .getByRole('button', { name: '收起侧栏' })
        .click();
    const transcript = page.locator('.transcript:visible');
    const streaming = transcript.locator('.streaming-text');
    const prose = transcript.locator('.answer-prose');
    await expect(streaming).toHaveCSS('line-break', 'strict');
    const streamWidth = (await streaming.boundingBox())!.width;
    await page.evaluate(() => {
      const host = window as any;
      host.emitEvents([
        {
          type: 'message',
          message: { ...host.typographyMessage, status: 'done' },
        },
      ]);
    });
    const firstLine = prose.getByRole('heading', { name: heading });
    await expect(firstLine).toHaveCSS('margin-block-start', '0px');
    await expect(prose.locator(':scope > p')).toHaveCSS(
      'margin-block-start',
      '6px',
    );
    await expect(prose.getByRole('heading', { name: '标题和列表' })).toHaveCSS(
      'margin-block-start',
      '22px',
    );
    await expect(prose.locator('pre code')).toHaveCSS('font-size', '13px');
    const content = (await prose.boundingBox())!;
    const headingBox = (await firstLine.boundingBox())!;
    expect(headingBox.x).toBeCloseTo(content.x, 0);
    expect(headingBox.width).toBeCloseTo(streamWidth, 0);
    expect(headingBox.width).toBeCloseTo(
      Math.min(content.width, 672 * zoom),
      0,
    );
    for (const selector of ['table', 'pre']) {
      const block = prose.locator(selector);
      expect((await block.boundingBox())!.width).toBeCloseTo(content.width, 0);
      expect(
        await block.evaluate((node) => node.scrollWidth > node.clientWidth),
      ).toBe(true);
    }
    expect(
      await transcript.evaluate((node) => node.scrollWidth - node.clientWidth),
    ).toBeLessThan(2);
    await firstLine.evaluate((node) => node.scrollIntoView({ block: 'start' }));
    await page.screenshot({ path: testInfo.outputPath('typography.png') });
  });
}

test('manual bottom scrolling resumes streaming follow and blank clicks keep it active', async ({
  page,
}) => {
  await mock(page, 0);
  await page.addInitScript(() => {
    const host = window as any;
    host.followMessage = {
      id: 'follow-stream',
      role: 'assistant',
      presentation: 'answer',
      status: 'streaming',
      text: Array.from({ length: 100 }, (_, i) => `流式正文 ${i}`).join('\n'),
      thinking: '',
      contentRef: null,
      name: null,
    };
    host.historyMessages = [host.followMessage];
  });
  await page.goto('/');
  const transcript = page.locator('.transcript:visible');
  const arrow = page.getByRole('button', { name: '回到底部', exact: true });
  const distance = () =>
    transcript.evaluate(
      (node) => node.scrollHeight - node.clientHeight - node.scrollTop,
    );
  await expect.poll(distance).toBeLessThan(3);
  await transcript.hover();
  await page.mouse.wheel(0, -240);
  await expect.poll(distance).toBeGreaterThan(200);
  await expect(arrow).toBeVisible();
  // 暂停期间追加正文仍保持阅读位置。
  const top = await transcript.evaluate((node) => node.scrollTop);
  const append = () =>
    page.evaluate(() => {
      const host = window as any;
      host.followMessage.text += '\n' + '新增流式正文\n'.repeat(12);
      host.emitEvents([
        { type: 'run', state: 'running' },
        { type: 'message', message: { ...host.followMessage } },
      ]);
    });
  await append();
  await expect
    .poll(() => transcript.evaluate((node) => node.scrollTop))
    .toBe(top);
  await transcript.evaluate((node) => {
    node.scrollTop = node.scrollHeight;
  });
  await expect(arrow).toHaveCount(0);
  // 空白处点击不代表上翻，也不能使跟随静默暂停。
  await transcript.click({ position: { x: 4, y: 20 } });
  for (let i = 0; i < 3; i++) {
    await append();
    await expect.poll(distance).toBeLessThan(3);
    await expect(arrow).toHaveCount(0);
  }
});

for (const width of [1200, 600]) {
  test(`plan choices preserve reading space and keyboard focus at width ${width}`, async ({
    page,
  }) => {
    await page.setViewportSize({ width, height: 700 });
    await mock(page, 100);
    await page.goto('/');
    if (width < 900) await page.locator('.sidebar-brand button').click();
    const input = page.getByRole('textbox', { name: '消息输入', exact: true });
    await expect(input).toBeEnabled();
    await input.fill('保留计划修改草稿');
    await input.focus();
    await page.evaluate(() => {
      const host = window as any;
      host.savedTranscript = document.querySelector('.transcript');
      host.emitEvents([
        {
          type: 'extension',
          request: {
            type: 'extension_ui_request',
            id: 'compact-plan',
            method: 'select',
            title: 'Plan mode - what next?',
            message: '详细执行说明。'.repeat(100),
            options: [
              'Execute the plan (track progress)',
              'Stay in plan mode',
              'Refine the plan',
            ],
          },
        },
      ]);
    });
    const choice = page.getByRole('region', { name: 'Plan mode - what next?' });
    await expect(choice).toBeVisible();
    await expect(input).toBeFocused();
    const transcript = page.locator('.transcript:visible');
    const before = (await transcript.boundingBox())!;
    // 窄屏输入器本身会换行；按操作区实际占用约束，避免混入输入器高度。
    expect(before.height).toBeGreaterThan(240);
    expect((await choice.boundingBox())!.height).toBeLessThan(170);
    const execute = choice.getByRole('button', {
      name: 'Execute the plan (track progress)',
      exact: true,
    });
    await expect(execute).toBeInViewport({ ratio: 1 });
    await execute.click({ trial: true });
    await execute.focus();
    await execute.press('Escape');
    const expand = choice.getByRole('button', {
      name: '展开操作（待选择）',
      exact: true,
    });
    await expect(expand).toBeFocused();
    await expect(execute).toBeHidden();
    expect((await transcript.boundingBox())!.height).toBeGreaterThan(
      before.height,
    );
    await expand.press('Enter');
    await expect(execute).toBeVisible();
    await expect(input).toHaveValue('保留计划修改草稿');
    expect(
      await transcript.evaluate(
        (node) => node === (window as any).savedTranscript,
      ),
    ).toBe(true);
    const distance = () =>
      transcript.evaluate(
        (node) => node.scrollHeight - node.scrollTop - node.clientHeight,
      );
    if (width === 600) {
      // 阅读计划时上翻，确认执行后也应主动恢复跟随。
      await transcript.hover();
      await page.mouse.wheel(0, -240);
      await expect.poll(distance).toBeGreaterThan(200);
    }
    await execute.click();
    await expect(choice).toHaveCount(0);
    await expect.poll(distance).toBeLessThan(3);
    const appendExecution = (step: number) =>
      page.evaluate((step) => {
        (window as any).emitEvents([
          {
            type: 'extension',
            request: {
              type: 'extension_ui_request',
              method: 'setWidget',
              widgetKey: 'plan-todos',
              widgetLines: ['[x] 检查方案', '[ ] 执行修改'],
            },
          },
          {
            type: 'message',
            message: {
              id: `execution-${step}`,
              role: 'assistant',
              text: '执行进度\n'.repeat(40),
              thinking: '',
              status: 'done',
              contentRef: null,
              name: null,
            },
          },
        ]);
      }, step);
    for (let step = 0; step < 3; step++) {
      await appendExecution(step);
      await expect(
        transcript.locator(`[data-message-id="execution-${step}"]`),
      ).toBeVisible();
      await expect.poll(distance).toBeLessThan(3);
      await expect(
        page.getByRole('button', { name: '回到底部', exact: true }),
      ).toHaveCount(0);
    }
    await transcript.hover();
    await page.mouse.wheel(0, -240);
    await expect.poll(distance).toBeGreaterThan(200);
    const top = await transcript.evaluate((node) => node.scrollTop);
    await appendExecution(3);
    await expect(
      transcript.locator('[data-message-id="execution-3"]'),
    ).toHaveCount(1);
    // 等待布局观察器与后续帧，确保流式追加不会把阅读位置拉回去。
    await transcript.evaluate(
      () =>
        new Promise<void>((resolve) => {
          let frames = 0;
          const sample = () =>
            ++frames === 12 ? resolve() : requestAnimationFrame(sample);
          requestAnimationFrame(sample);
        }),
    );
    expect(await transcript.evaluate((node) => node.scrollTop)).toBeCloseTo(
      top,
      0,
    );
    await expect(input).toHaveValue('保留计划修改草稿');
    expect(
      await transcript.evaluate(
        (node) => node === (window as any).savedTranscript,
      ),
    ).toBe(true);
    await expect
      .poll(() =>
        page.evaluate(
          () =>
            (window as any).ipcCalls.filter(
              (call: any) =>
                call.action?.type === 'extension_response' &&
                call.action.id === 'compact-plan' &&
                call.action.value.value === 'Execute the plan (track progress)',
            ).length,
        ),
      )
      .toBe(1);
    expect(
      await page.evaluate(
        () => document.documentElement.scrollWidth <= innerWidth,
      ),
    ).toBe(true);
  });
}

test('the first small upward wheel gesture leaves the bottom without snapping back', async ({
  page,
}) => {
  await mock(page, 300);
  await page.goto('/');
  await page
    .getByRole('button', { name: '选择项目文件夹', exact: true })
    .last()
    .click();
  const transcript = page.getByRole('region', {
    name: '对话消息',
    exact: true,
  });
  const distanceFromBottom = () =>
    transcript.evaluate(
      (node) => node.scrollHeight - node.clientHeight - node.scrollTop,
    );
  await expect.poll(distanceFromBottom).toBeLessThan(3);
  await transcript.hover();
  await page.mouse.wheel(0, -24);
  // 等待滚动、动态测量及跟随帧结束，确认第一次手势没有被拉回底部。
  await page.waitForTimeout(400);
  expect(await distanceFromBottom()).toBeGreaterThan(10);
  await expect(
    page.getByRole('button', { name: '回到底部', exact: true }),
  ).toBeVisible();
  await page.getByRole('button', { name: '回到底部', exact: true }).click();
  await expect.poll(distanceFromBottom).toBeLessThan(3);
});
for (const deferred of [false, true]) {
  test(`switching sessions keeps reading anchors stable with ${deferred ? 'deferred' : 'inline'} history`, async ({
    page,
  }) => {
    await mock(page, 2, true);
    await page.goto('/');
    const recent = page.getByRole('region', { name: '最近', exact: true });
    await recent.locator('[data-sidebar-path="alpha.jsonl"]').click();
    await page.evaluate((deferred) => {
      const host = window as any;
      host.bodies = {};
      // 模拟正文缓存淘汰后的按需重载，让高度变化确实发生在向上滚动期间。
      const invoke = host.__TAURI_INTERNALS__.invoke;
      host.__TAURI_INTERNALS__.invoke = async (command: string, args: any) => {
        if (command === 'read_content')
          await new Promise((resolve) => setTimeout(resolve, 80));
        return invoke(command, args);
      };
      host.historyMessages = Array.from({ length: 160 }, (_, i) => ({
        id: `variable-${i}`,
        role: i % 3 !== 0 ? 'toolResult' : 'assistant',
        presentation: i % 3 !== 0 ? 'process' : 'answer',
        text:
          i % 3 !== 0
            ? `输出 ${i}\nline 2\nline 3`
            : `回答 ${i}\n\n` +
              Array.from(
                { length: 1 + (i % 4) },
                (_, j) =>
                  `段落 ${j}：${'这是用于检查历史阅读锚点的中文正文。'.repeat(2)}`,
              ).join('\n\n'),
        tool:
          i % 3 !== 0
            ? {
                callId: `variable-${i}`,
                name: 'bash',
                command: `echo ${i}`,
                tail: `输出 ${i}\nline 2\nline 3`,
                outputLines: 3,
              }
            : undefined,
        thinking: '',
        status: 'done',
        contentRef: null,
        name: null,
      })).map((message: any) => {
        if (deferred && message.role === 'assistant') {
          host.bodies[message.id] = message.text;
          message.contentRef = message.id;
          message.text = '';
        }
        return message;
      });
    }, deferred);
    await recent.locator('[data-sidebar-path="beta.jsonl"]').click();
    await expect(page.locator('.session-title')).toHaveText('添加测试');
    const transcript = page.locator('.transcript:visible');
    await expect
      .poll(() =>
        transcript.evaluate(
          (node) => node.scrollHeight - node.scrollTop - node.clientHeight,
        ),
      )
      .toBeLessThan(3);
    await expect(
      page.locator('.message-item[data-message-id="variable-159"]'),
    ).toContainText('回答 159');
    await expect
      .poll(() =>
        transcript.evaluate(
          (node) => node.scrollHeight - node.scrollTop - node.clientHeight,
        ),
      )
      .toBeLessThan(3);
    const area = (await transcript.boundingBox())!;
    await page.mouse.move(area.x + 4, area.y + area.height / 2);
    // 检查每帧正文坐标，而非只检查最终 scrollTop；否则一帧跳动后恢复会被漏掉。
    for (let step = 0; step < 16; step++) {
      await transcript.evaluate((node) => {
        const host = window as any;
        const edge = node.getBoundingClientRect().top;
        const anchor = Array.from(
          node.querySelectorAll<HTMLElement>('.message-item'),
        ).find((item) => item.getBoundingClientRect().bottom > edge + 40)!;
        const top = anchor.getBoundingClientRect().top;
        host.anchorSamples = [];
        host.anchorDone = false;
        let frames = 0;
        const sample = () => {
          host.anchorSamples.push({
            index: anchor.dataset.index,
            shift: anchor.getBoundingClientRect().top - top,
            scroll: node.scrollTop,
          });
          if (++frames < 20) requestAnimationFrame(sample);
          else host.anchorDone = true;
        };
        requestAnimationFrame(sample);
      });
      await page.mouse.wheel(0, -240);
      await page.waitForFunction(() => (window as any).anchorDone);
      const samples = await page.evaluate(
        () =>
          (window as any).anchorSamples as {
            index: string;
            shift: number;
            scroll: number;
          }[],
      );
      expect(
        Math.max(...samples.map((s) => s.shift)),
        JSON.stringify({ step, samples }),
      ).toBeLessThanOrEqual(242);
      expect(
        Math.min(...samples.map((s) => s.shift)),
        JSON.stringify({ step, samples }),
      ).toBeGreaterThanOrEqual(-2);
      expect(
        samples.at(-1)!.shift,
        JSON.stringify({ step, samples }),
      ).toBeCloseTo(240, 0);
    }
    await expect(
      page.getByRole('button', { name: '回到底部', exact: true }),
    ).toBeVisible();
  });
}

test('growing a message across the viewport edge preserves its reading position', async ({
  page,
}) => {
  await mock(page, 0);
  await page.addInitScript(() => {
    const host = window as any;
    host.growingMessage = {
      id: 'growing',
      role: 'assistant',
      presentation: 'answer',
      status: 'streaming',
      text: Array.from({ length: 100 }, (_, i) => `正在阅读的第 ${i} 行`).join(
        '\n',
      ),
      thinking: '',
      contentRef: null,
      name: null,
    };
    host.historyMessages = [host.growingMessage];
  });
  await page.goto('/');
  const transcript = page.locator('.transcript:visible');
  await expect
    .poll(() =>
      transcript.evaluate(
        (node) => node.scrollHeight - node.scrollTop - node.clientHeight,
      ),
    )
    .toBeLessThan(3);
  await transcript.hover();
  await page.mouse.wheel(0, -240);
  await expect(
    page.getByRole('button', { name: '回到底部', exact: true }),
  ).toBeVisible();
  // wheel 返回时原生滚动可能尚未执行；先等手势落地，再记录追加正文前的锚点。
  await expect
    .poll(() =>
      transcript.evaluate(
        (node) => node.scrollHeight - node.scrollTop - node.clientHeight,
      ),
    )
    .toBeGreaterThan(230);
  const content = page.locator('.streaming-text');
  const before = await content.evaluate((node) => ({
    top: node.getBoundingClientRect().top,
    height: node.getBoundingClientRect().height,
  }));
  expect(before.top).toBeLessThan((await transcript.boundingBox())!.y);
  await page.evaluate(() => {
    const host = window as any;
    host.emitEvents([
      {
        type: 'message',
        message: {
          ...host.growingMessage,
          text: host.growingMessage.text + '\n' + '追加正文\n'.repeat(50),
        },
      },
    ]);
  });
  await expect
    .poll(() => content.evaluate((node) => node.getBoundingClientRect().height))
    .toBeGreaterThan(before.height + 500);
  // 覆盖 ResizeObserver 交付和后续跟随帧，不能只在正文刚更新时断言。
  await content.evaluate(
    () =>
      new Promise<void>((resolve) => {
        let frames = 0;
        const sample = () =>
          ++frames === 12 ? resolve() : requestAnimationFrame(sample);
        requestAnimationFrame(sample);
      }),
  );
  expect(
    await content.evaluate((node) => node.getBoundingClientRect().top),
  ).toBeCloseTo(before.top, 0);
});

test('large histories initially mount only the latest server page', async ({
  page,
}) => {
  await mock(page, 10000);
  await page.goto('/');
  await expect(page.locator('.message-item')).toHaveCount(50);
  await expect(page.locator('.message-item').last()).toContainText('消息 9999');
  await expect(page.locator('.virtual-item, .virtual-space')).toHaveCount(0);
});

test('archiving a running session stops it, hides its rows and keeps its history recoverable', async ({
  page,
}, testInfo) => {
  await mock(page, 2, true);
  await page.goto('/');
  const rows = page.locator(
    '[data-sidebar-kind="session"][data-sidebar-path="alpha.jsonl"]',
  );
  await rows.first().click();
  await page.locator('.transcript:visible').evaluate((node) => {
    (window as any).archivedTranscript = node;
  });
  await page.evaluate(() =>
    (window as any).emitEvents([{ type: 'run', state: 'running' }]),
  );
  await expect(
    page.getByRole('button', { name: '停止任务', exact: true }),
  ).toBeVisible();
  await page.locator('.composer textarea').fill('归档后保留的草稿');
  await page.evaluate(() => {
    (window as any).archiveStopDelay = 300;
  });
  await rows.first().click({ button: 'right' });
  await page.getByRole('menuitem', { name: '归档', exact: true }).click();
  await expect(rows).toHaveCount(0);
  await expect(
    page.getByRole('button', { name: '停止任务', exact: true }),
  ).toHaveCount(0);
  expect(
    await page.evaluate(
      () =>
        (window as any).ipcCalls.filter(
          (call: any) =>
            call.command === 'perform' && call.action?.type === 'stop',
        ).length,
    ),
  ).toBe(1);
  await expect(page.locator('.composer textarea')).toHaveValue('');
  await expect(page.locator('.transcript:visible')).toHaveCount(0);
  expect(
    await page.evaluate(() => (window as any).archivedTranscript.isConnected),
  ).toBe(false);
  await page.getByRole('button', { name: '已归档', exact: true }).click();
  const archive = page.getByRole('region', { name: '已归档', exact: true });
  await expect(
    archive.getByRole('button', { name: '恢复会话 修复登录', exact: true }),
  ).toBeVisible();
  await page.screenshot({
    path: testInfo.outputPath('running-session-archived.png'),
  });
  await archive
    .getByRole('button', { name: '恢复会话 修复登录', exact: true })
    .click();
  await archive.getByRole('button', { name: '返回对话', exact: true }).click();
  await rows.first().click();
  await expect(page.locator('.composer textarea')).toHaveValue(
    '归档后保留的草稿',
  );
});

test('sidebar context menus rename, archive and restore projects and sessions across reload', async ({
  page,
}) => {
  await mock(page, 2, true);
  await page.goto('/');
  const tree = page.getByRole('region', { name: '工作项目', exact: true });
  let alpha = tree.locator(
    '[data-sidebar-kind="project"][data-sidebar-path="C:/work/alpha"]',
  );
  await alpha.click({ button: 'right' });
  await page.getByRole('menuitem', { name: '重命名', exact: true }).click();
  await page
    .getByRole('textbox', { name: '重命名项目', exact: true })
    .fill('核心项目');
  await page.getByRole('button', { name: '保存', exact: true }).click();
  await expect(alpha).toContainText('核心项目');
  if ((await alpha.getAttribute('aria-expanded')) === 'false')
    await alpha.click();
  const session = tree.locator(
    '[data-sidebar-kind="session"][data-sidebar-path="alpha.jsonl"]',
  );
  await session.click({ button: 'right' });
  await page.getByRole('menuitem', { name: '重命名', exact: true }).click();
  await page
    .getByRole('textbox', { name: '重命名会话', exact: true })
    .fill('排查登录');
  await page.getByRole('button', { name: '保存', exact: true }).click();
  await expect(session).toContainText('排查登录');
  await session.click({ button: 'right' });
  await page.getByRole('menuitem', { name: '归档', exact: true }).click();
  await expect(session).toHaveCount(0);
  await page.reload();
  await page.getByRole('button', { name: '已归档', exact: true }).click();
  await expect(page.getByRole('dialog')).toHaveCount(0);
  const archive = page.getByRole('region', { name: '已归档', exact: true });
  await expect(archive).toContainText('排查登录');
  await archive
    .getByRole('button', { name: '恢复会话 排查登录', exact: true })
    .click();
  await page.getByRole('button', { name: '返回对话', exact: true }).click();
  await alpha.click({ button: 'right' });
  await expect(
    page.getByRole('menuitem', { name: '移入回收站', exact: true }),
  ).toHaveCount(0);
  await page.getByRole('menuitem', { name: '归档', exact: true }).click();
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await expect(alpha).toHaveCount(0);
  await page.reload();
  await expect(alpha).toHaveCount(0);
  await page.getByRole('button', { name: '已归档', exact: true }).click();
  const trash = page.getByRole('region', { name: '已归档', exact: true });
  await expect(trash).toContainText('核心项目');
  await trash
    .getByRole('button', { name: '恢复项目 核心项目', exact: true })
    .click();
  await page.getByRole('button', { name: '返回对话', exact: true }).click();
  await expect(alpha).toContainText('核心项目');
  await alpha.click({ button: 'right' });
  await page.keyboard.press('Escape');
  await expect(page.getByRole('menu')).toHaveCount(0);
});

test('sidebar navigation selects only the visible page and protects unsaved settings', async ({
  page,
}) => {
  await mock(page, 2, true);
  await page.goto('/');
  const archiveButton = page.getByRole('button', {
    name: '已归档',
    exact: true,
  });
  const settingsButton = page
    .locator('.sidebar-footer')
    .getByRole('button', { name: /设置/ });
  const settings = page.getByRole('region', { name: '应用设置' });
  await archiveButton.click();
  await expect(archiveButton).toHaveAttribute('aria-current', 'page');
  await settingsButton.click();
  await expect(settings).toBeVisible();
  await expect(archiveButton).not.toHaveAttribute('aria-current', 'page');
  await expect(settingsButton).toHaveAttribute('aria-current', 'page');
  await archiveButton.click();
  await expect(settings).toHaveCount(0);
  await expect(archiveButton).toHaveAttribute('aria-current', 'page');
  await settingsButton.click();
  await settings.getByRole('radio', { name: '深色', exact: true }).check();
  await archiveButton.click();
  await expect(settings).toContainText('有未保存的更改');
  await expect(settings).toContainText('将前往：打开「已归档」');
  await expect(settingsButton).toHaveAttribute('aria-current', 'page');
  await expect(archiveButton).not.toHaveAttribute('aria-current', 'page');
  await settings.getByRole('button', { name: '继续编辑', exact: true }).click();
  await expect(
    settings.getByRole('radio', { name: '深色', exact: true }),
  ).toBeChecked();
  await archiveButton.click();
  await settings
    .getByRole('button', { name: '放弃更改并继续', exact: true })
    .click();
  await expect(settings).toHaveCount(0);
  await expect(archiveButton).toHaveAttribute('aria-current', 'page');
  await settingsButton.click();
  await page
    .getByRole('region', { name: '最近', exact: true })
    .locator('[data-sidebar-path="alpha.jsonl"]')
    .click();
  await expect(settings).toHaveCount(0);
  await settingsButton.click();
  await settings.getByRole('radio', { name: '深色', exact: true }).check();
  await page
    .getByRole('region', { name: '最近', exact: true })
    .locator('[data-sidebar-path="alpha.jsonl"]')
    .click();
  await expect(settings).toContainText('打开会话「');
  await settings
    .getByRole('button', { name: '保存并继续', exact: true })
    .click();
  await expect(settings).toHaveCount(0);
  await expect(page.locator('.conversation-workspace')).toBeVisible();
  await settingsButton.click();
  await page
    .getByRole('button', { name: /新对话/ })
    .first()
    .click();
  await expect(settings).toHaveCount(0);
  await expect(
    page.getByRole('textbox', { name: '消息输入', exact: true }),
  ).toBeVisible();
});

test('settings drafts are signalled before navigation is blocked', async ({
  page,
}) => {
  await mock(page, 2, true);
  await page.goto('/');
  const settingsButton = page
    .locator('.sidebar-footer')
    .getByRole('button', { name: /设置/ });
  const settings = page.getByRole('region', { name: '应用设置' });
  await settingsButton.click();
  await expect(settingsButton).not.toContainText('未保存更改');
  await settings.getByRole('radio', { name: '深色', exact: true }).check();
  // 侧栏设置项与分类导航同时标记，未进入拦截也能看到草稿。
  await expect(settingsButton).toContainText('未保存更改');
  await expect(
    settings.getByRole('button', { name: '外观', exact: true }),
  ).toHaveAttribute('title', '外观有未保存的更改');
  await expect(
    settings.getByRole('button', { name: '会话与存储', exact: true }),
  ).not.toHaveAttribute('title', /未保存/);
  await settings.getByRole('button', { name: '外观', exact: true }).focus();
  await settings.getByRole('button', { name: '返回对话', exact: true }).click();
  // 确认条出现后聚焦主按钮；Escape 取消并回到触发控件。
  await expect(
    settings.getByRole('button', { name: '保存并返回', exact: true }),
  ).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(settings).not.toContainText('放弃后这些修改会丢失');
  await expect(
    settings.getByRole('button', { name: '返回对话', exact: true }),
  ).toBeFocused();
  // 保存失败保留确认条与草稿，可重试。
  await page.evaluate(() => {
    (window as any).failSaveOnce = true;
  });
  await settings.getByRole('button', { name: '返回对话', exact: true }).click();
  await settings
    .getByRole('button', { name: '保存并返回', exact: true })
    .click();
  await expect(settings).toContainText('模拟保存失败');
  await expect(
    settings.getByRole('button', { name: '保存并返回', exact: true }),
  ).toBeVisible();
  await settings
    .getByRole('button', { name: '保存并返回', exact: true })
    .click();
  await expect(settings).toHaveCount(0);
  await expect(settingsButton).not.toContainText('未保存更改');
  // 窄窗口下确认条按钮仍完整可见。
  await page.setViewportSize({ width: 480, height: 720 });
  await settingsButton.click();
  await settings.getByRole('radio', { name: '浅色', exact: true }).check();
  await settings.getByRole('button', { name: '返回对话', exact: true }).click();
  await expect(
    settings.getByRole('button', { name: '保存并返回', exact: true }),
  ).toBeInViewport();
  expect(
    await page.evaluate(
      () => document.documentElement.scrollWidth <= window.innerWidth,
    ),
  ).toBe(true);
});

test('settings navigation during save keeps the latest destination and submits once', async ({
  page,
}) => {
  await mock(page, 2, true);
  await page.goto('/');
  const settings = page.getByRole('region', { name: '应用设置' });
  await page
    .locator('.sidebar-footer')
    .getByRole('button', { name: /设置/ })
    .click();
  await settings.getByRole('radio', { name: '深色', exact: true }).check();
  await page.evaluate(() => {
    (window as any).deferSettingsSave = true;
    (window as any).ipcCalls = [];
  });
  await settings.getByRole('button', { name: '保存设置', exact: true }).click();
  await expect
    .poll(() => page.evaluate(() => typeof (window as any).releaseSettingsSave))
    .toBe('function');
  await page.getByRole('button', { name: '已归档', exact: true }).click();
  await expect(settings).toContainText('正在处理设置，完成后可继续');
  await expect(
    settings.getByRole('button', { name: '正在保存…', exact: true }),
  ).toBeDisabled();
  await page
    .getByRole('region', { name: '最近', exact: true })
    .locator('[data-sidebar-path="alpha.jsonl"]')
    .click();
  await expect(settings).toContainText('打开会话「');
  expect(
    await page.evaluate(
      () =>
        (window as any).ipcCalls.filter(
          (call: any) => call.command === 'save_settings',
        ).length,
    ),
  ).toBe(1);
  await page.evaluate(() => {
    // 只延迟本次保存；切换会话也可能持久化工作区偏好。
    (window as any).deferSettingsSave = false;
    (window as any).releaseSettingsSave();
  });
  await expect(settings).toHaveCount(0);
  await expect(page.locator('.conversation-workspace')).toBeVisible();
  expect(
    await page.evaluate(
      () => JSON.parse(localStorage.getItem('mock-settings')!).theme,
    ),
  ).toBe('dark');
});

test('sidebar progressively reveals long recent and project lists', async ({
  page,
}) => {
  await mock(page, 2, true);
  await page.addInitScript(() => {
    (window as any).sessionCatalog = Array.from({ length: 45 }, (_, i) => ({
      path: `long-${i}.jsonl`,
      id: `long-${i}`,
      cwd: 'C:/work/alpha',
      name: `长列表会话 ${i}`,
      preview: '',
      timestamp: '',
      modified: i,
      warning: null,
    }));
  });
  await page.goto('/');
  const recent = page.getByRole('region', { name: '最近', exact: true });
  await expect(recent.locator('.history-item')).toHaveCount(20);
  await recent
    .getByRole('button', { name: '显示更多会话（剩余 25）', exact: true })
    .click();
  await expect(recent.locator('.history-item')).toHaveCount(40);
  const projects = page.getByRole('region', { name: '工作项目', exact: true });
  const alpha = projects.locator(
    '[data-sidebar-kind="project"][data-sidebar-path="C:/work/alpha"]',
  );
  if ((await alpha.getAttribute('aria-expanded')) === 'false')
    await alpha.click();
  await expect(projects.locator('.history-item')).toHaveCount(20);
  await projects
    .getByRole('button', { name: '显示更多会话（剩余 25）', exact: true })
    .click();
  await expect(projects.locator('.history-item')).toHaveCount(40);
});

test('sidebar restores focus when cancelling a pin or closing the drawer', async ({
  page,
}) => {
  await mock(page, 2, true);
  await page.goto('/');
  const recent = page.getByRole('region', { name: '最近', exact: true });
  await recent
    .getByRole('button', { name: '置顶 修复登录', exact: true })
    .click();
  const pinned = page.getByRole('region', { name: '置顶', exact: true });
  const unpin = pinned.getByRole('button', {
    name: '取消置顶 修复登录',
    exact: true,
  });
  await unpin.focus();
  await unpin.press('Enter');
  await expect(pinned.locator('.section-toggle')).toBeFocused();
  await page.setViewportSize({ width: 800, height: 700 });
  await page.getByRole('textbox', { name: '搜索历史会话' }).focus();
  await page.keyboard.press('Escape');
  const open = page.getByRole('button', { name: '展开侧栏', exact: true });
  await expect(open).toBeFocused();
  await open.press('Enter');
  await expect(
    page.getByRole('textbox', { name: '搜索历史会话' }),
  ).toBeFocused();
  await expect(
    page.getByRole('button', { name: '已归档', exact: true }),
  ).toBeVisible();
});

test('sidebar search preserves folds and exposes inline actions with keyboard focus', async ({
  page,
}) => {
  await mock(page, 2, true);
  await page.goto('/');
  const recent = page.getByRole('region', { name: '最近', exact: true });
  const toggle = recent.locator('.section-toggle');
  await toggle.click();
  await expect(toggle).toHaveAttribute('aria-expanded', 'false');
  const search = page.getByRole('textbox', { name: '搜索历史会话' });
  await search.fill('修复');
  await expect(toggle).toHaveAttribute('aria-expanded', 'true');
  await toggle.click();
  await expect(toggle).toHaveAttribute('aria-expanded', 'false');
  await page.getByRole('button', { name: '清除会话搜索' }).click();
  await expect(toggle).toHaveAttribute('aria-expanded', 'false');
  await page.reload();
  await expect(toggle).toHaveAttribute('aria-expanded', 'false');
  await toggle.click();
  const more = recent.getByRole('button', {
    name: '会话操作 修复登录',
    exact: true,
  });
  await more.click();
  await page.getByRole('menuitem', { name: '重命名', exact: true }).click();
  await expect(page.getByRole('dialog')).toHaveCount(0);
  const rename = page.getByRole('textbox', { name: '重命名会话', exact: true });
  await expect(rename).toBeFocused();
  await rename.press('Escape');
  await expect(
    recent.locator('[data-sidebar-path="alpha.jsonl"]'),
  ).toBeFocused();
  await search.fill('没有这种会话');
  await expect(page.locator('.history-list .history-empty')).toHaveCount(1);
  await expect(
    page.getByRole('button', { name: '已归档', exact: true }),
  ).toBeVisible();
});

test('从最近打开历史会话，编辑重发后仍保留同一条记录', async ({ page }) => {
  await mock(page, 2, true);
  await page.addInitScript(() => {
    (window as any).editTree = {
      nodes: [
        { id: '0', parentId: null, label: 'user' },
        { id: '1', parentId: '0', label: 'assistant' },
      ],
      leafId: '1',
    };
  });
  await page.goto('/');
  const recent = page.getByRole('region', { name: '最近', exact: true });
  const session = recent.locator('[data-sidebar-path="alpha.jsonl"]');
  const rows = recent.locator('[data-sidebar-kind="session"]');
  await expect(rows).toHaveCount(2);
  await session.click();
  await page.getByRole('button', { name: '编辑并重发' }).click();
  await page
    .getByRole('textbox', { name: '编辑消息内容' })
    .fill('修改后的历史消息');
  await page
    .locator('.inline-message-edit')
    .getByRole('button', { name: '发送', exact: true })
    .click();
  await expect(page.getByText('这是重新生成的回答。')).toBeVisible();
  await expect(
    page.getByText('修改后的历史消息', { exact: true }),
  ).toBeVisible();
  await expect(session).toHaveCount(1);
  await expect(rows).toHaveCount(2);
  expect(await page.evaluate(() => (window as any).editedSession)).toEqual({
    path: 'alpha.jsonl',
    type: 'navigate_tree',
    entryId: '0',
    summarize: false,
    beforeUser: true,
  });
});

test('history management preserves transcript and draft, filters and restores keyboard focus with undo', async ({
  page,
}) => {
  await mock(page, 2, true);
  await page.goto('/');
  const recent = page.getByRole('region', { name: '最近', exact: true });
  const session = recent.locator('[data-sidebar-path="alpha.jsonl"]');
  await session.click();
  const input = page.getByRole('textbox', { name: '消息输入', exact: true });
  await input.fill('保留草稿');
  await page.locator('.transcript:visible').evaluate((node) => {
    (window as any).savedTranscript = node;
  });
  await session.click({ button: 'right' });
  await page.getByRole('menuitem', { name: '归档', exact: true }).click();
  await page.getByRole('button', { name: '已归档', exact: true }).click();
  const archive = page.getByRole('region', { name: '已归档', exact: true });
  await expect(archive.getByRole('heading', { level: 1 })).toBeFocused();
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await archive
    .getByRole('textbox', { name: '搜索已归档', exact: true })
    .fill('不存在');
  await expect(archive).toContainText('没有匹配的内容');
  await archive.getByRole('button', { name: '清除筛选', exact: true }).click();
  await archive.getByRole('button', { name: /^项目 \d+$/ }).click();
  await expect(archive).toContainText('没有匹配的内容');
  await archive.getByRole('button', { name: /^会话 \d+$/ }).click();
  const restore = archive.getByRole('button', {
    name: '恢复会话 修复登录',
    exact: true,
  });
  await restore.focus();
  await page.keyboard.press('Enter');
  await expect(archive).toContainText('还没有归档内容');
  await expect(archive.getByRole('heading', { level: 1 })).toBeFocused();
  await page.getByRole('button', { name: '撤销', exact: true }).click();
  await expect(restore).toBeVisible();
  await archive.getByRole('button', { name: '返回对话', exact: true }).click();
  // 当前会话归档后退出正文；恢复并重新打开时仍找回原草稿。
  await expect(input).toHaveValue('');
  await expect(page.locator('.transcript:visible')).toHaveCount(0);
  expect(
    await page.evaluate(() => (window as any).savedTranscript.isConnected),
  ).toBe(false);
  await page.getByRole('button', { name: '已归档', exact: true }).click();
  await restore.click();
  await archive.getByRole('button', { name: '返回对话', exact: true }).click();
  await session.click();
  await expect(input).toHaveValue('保留草稿');
  await page.locator('.transcript:visible').evaluate((node) => {
    (window as any).savedTranscript = node;
  });
  await page.getByRole('button', { name: '已归档', exact: true }).click();
  await archive.getByRole('button', { name: '返回对话', exact: true }).click();
  await expect(input).toHaveValue('保留草稿');
  expect(
    await page
      .locator('.transcript:visible')
      .evaluate((node) => node === (window as any).savedTranscript),
  ).toBe(true);
  await page.getByRole('button', { name: '已归档', exact: true }).click();
  await expect(archive).toContainText('还没有归档内容');
  await page.screenshot({ path: 'test-results/history-management-light.png' });
});

test('history management explains hidden parents and keeps failed restores retryable on narrow screens', async ({
  page,
}) => {
  await mock(page, 2, true);
  await page.goto('/');
  await page.evaluate(() => {
    localStorage.setItem(
      'mock-settings',
      JSON.stringify({
        sidebarItems: [
          { kind: 'project', path: 'C:/work/alpha', state: 'deleted' },
          { kind: 'session', path: 'alpha.jsonl', state: 'archived' },
        ],
      }),
    );
  });
  await page.reload();
  await page.getByRole('button', { name: '已归档', exact: true }).click();
  const archive = page.getByRole('region', { name: '已归档', exact: true });
  await expect(archive).toContainText('所属项目已归档');
  await page.evaluate(() => {
    (window as any).failSaveOnce = true;
  });
  const restore = archive.getByRole('button', {
    name: '恢复会话 修复登录',
    exact: true,
  });
  await restore.click();
  await expect(page.getByRole('alert')).toContainText('模拟保存失败');
  await expect(restore).toBeEnabled();
  await restore.click();
  await expect(
    page.getByRole('status').filter({ hasText: '所属项目仍被隐藏' }),
  ).toBeVisible();
  await page.getByRole('button', { name: '已归档', exact: true }).click();
  await page.setViewportSize({ width: 600, height: 720 });
  await page.locator('.sidebar-brand button').click();
  const trash = page.getByRole('region', { name: '已归档', exact: true });
  await expect(
    trash.getByRole('button', { name: '恢复项目 alpha', exact: true }),
  ).toBeVisible();
  expect(
    await page.evaluate(
      () => document.documentElement.scrollWidth <= window.innerWidth,
    ),
  ).toBe(true);
  await page.evaluate(() => {
    document.documentElement.dataset.theme = 'dark';
  });
  await page.screenshot({
    path: 'test-results/history-management-dark-narrow.png',
  });
  await trash
    .getByRole('button', { name: '恢复项目 alpha', exact: true })
    .click();
  await expect(trash).toContainText('还没有归档内容');
  await page.getByRole('button', { name: '返回对话', exact: true }).click();
  await expect(
    page.getByRole('button', { name: '展开侧栏', exact: true }),
  ).toBeFocused();
});

test('archives classify by type and project, search across pages and bound initial rows', async ({
  page,
}) => {
  await mock(page, 2, true);
  await page.goto('/');
  await page.evaluate(() =>
    localStorage.setItem(
      'mock-settings',
      JSON.stringify({
        sidebarItems: [
          {
            kind: 'project',
            path: 'C:/work/alpha',
            name: '核心项目',
            state: 'archived',
          },
          { kind: 'session', path: 'alpha.jsonl', state: 'archived' },
          { kind: 'session', path: 'beta.jsonl', state: 'deleted' },
          ...Array.from({ length: 70 }, (_, i) => ({
            kind: 'session',
            path: `unknown-${i}.jsonl`,
            name: `历史 ${i}`,
            state: 'archived',
          })),
        ],
      }),
    ),
  );
  await page.reload();
  await expect(
    page.getByRole('button', { name: '回收站', exact: true }),
  ).toHaveCount(0);
  await page.getByRole('button', { name: '已归档', exact: true }).click();
  const archive = page.getByRole('region', { name: '已归档', exact: true });
  await expect(archive.locator('[data-restore]')).toHaveCount(50);
  await archive.getByRole('button', { name: '显示更多（剩余 23 项）' }).click();
  await expect(archive.locator('[data-restore]')).toHaveCount(73);
  await archive
    .getByRole('combobox', { name: '所属项目' })
    .selectOption('c:/work/alpha');
  await expect(archive.locator('[data-restore]')).toHaveCount(2);
  await archive.getByRole('button', { name: '会话 72', exact: true }).click();
  await expect(archive.locator('[data-restore]')).toHaveCount(1);
  await archive.getByRole('textbox', { name: '搜索已归档' }).fill('核心项目');
  await expect(
    archive.getByRole('button', { name: '恢复会话 修复登录', exact: true }),
  ).toBeVisible();
  await archive.getByRole('button', { name: '清除筛选', exact: true }).click();
  await expect(archive.locator('[data-restore]')).toHaveCount(50);
  await archive.getByRole('textbox', { name: '搜索已归档' }).fill('历史 69');
  await expect(archive.locator('[data-restore]')).toHaveCount(1);
  await expect(archive).toContainText('未识别项目');
  await archive
    .getByRole('button', { name: '恢复会话 历史 69', exact: true })
    .click();
  await expect(archive).toContainText('没有匹配的内容');
  const saved = await page.evaluate(
    () => JSON.parse(localStorage.getItem('mock-settings')!).sidebarItems,
  );
  expect(saved.some((item: any) => item.state === 'deleted')).toBe(false);
});

test('context usage stays in the bottom-right footer and expands details in place', async ({
  page,
}) => {
  await mock(page);
  await page.goto('/');
  const meter = page.getByRole('button', { name: /上下文使用率/ });
  await expect(meter).toBeVisible();
  await expect(meter).toContainText('59.0% · 118k/200k');
  // 指标整体在输入区下方右侧，不与输入器抢占空间。
  const box = await meter.boundingBox();
  const footnote = await page.locator('.composer-footnote').boundingBox();
  expect(box!.y).toBeGreaterThan(footnote!.y - 1);
  expect(box!.x + box!.width).toBeGreaterThan(
    footnote!.x + footnote!.width - 80,
  );
  await meter.click();
  const panel = page.getByRole('group', { name: '上下文用量明细' });
  await expect(panel).toBeVisible();
  await expect(panel).toContainText('50k');
  await expect(panel).toContainText('42.1%');
  await expect(panel).toContainText('$0.450');
  await page.screenshot({ path: 'test-results/context-usage.png' });
  await page.keyboard.press('Escape');
  await expect(panel).toHaveCount(0);
  await expect(meter).toBeFocused();
  // 统计失败不应打断会话：指标保留，也不弹出全局错误。
  await page.evaluate(() => {
    (window as any).statsError = true;
  });
  await meter.click();
  await expect(panel).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(page.getByRole('alert')).toHaveCount(0);
});

test('context usage explains unknown tokens right after compaction', async ({
  page,
}) => {
  await mock(page);
  await page.addInitScript(() => {
    (window as any).statsUnknown = true;
  });
  await page.goto('/');
  const meter = page.getByRole('button', { name: /上下文使用率/ });
  await expect(meter).toContainText('?% · ?/200k');
  await meter.click();
  await expect(
    page.getByRole('group', { name: '上下文用量明细' }),
  ).toContainText('压缩后需要等待下一次回答');
});
