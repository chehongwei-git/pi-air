<!-- 主工作区：可排序项目侧栏、会话、输入与状态；业务副作用经过 Desktop 门面。 -->
<script lang="ts">
  import { onMount, tick } from 'svelte';
  import { open } from '@tauri-apps/plugin-dialog';
  import { getCurrentWebview } from '@tauri-apps/api/webview';
  import { isTauri } from '@tauri-apps/api/core';
  import { Workspace } from './lib/state/workspace.svelte';
  import { listen } from '@tauri-apps/api/event';
  import { errorMessage } from './lib/client';
  import type { Message, SidebarSessionEntry } from './lib/types';
  import ProjectLocationPage from './lib/components/ProjectLocationPage.svelte';
  import ProjectPicker from './lib/components/ProjectPicker.svelte';
  import CommandComposer from './lib/components/CommandComposer.svelte';
  import { pointerReorder } from './lib/pointer-reorder';
  import Icon from './lib/components/Icon.svelte';
  import Transcript from './lib/components/Transcript.svelte';
  import { conversationActivity } from './lib/conversation-activity';
  import Modal from './lib/components/Modal.svelte';
  import type SettingsDialog from './lib/components/SettingsDialog.svelte';
  import type PluginsPage from './lib/components/PluginsPage.svelte';
  import { Updates, UPDATE_INTERVAL } from './lib/updates.svelte';
  import LazyPage from './lib/components/LazyPage.svelte';
  // 低频管理功能不进入启动依赖图；类型引用不产生同步加载。
  const loadSettings = () => import('./lib/components/SettingsDialog.svelte');
  const loadPlugins = () => import('./lib/components/PluginsPage.svelte');
  import ExtensionDialog from './lib/components/ExtensionDialog.svelte';
  import { loopPresets } from './lib/commands';
  import BuiltinCommandDialog from './lib/components/BuiltinCommandDialog.svelte';
  import SidebarSession from './lib/components/SidebarSession.svelte';
  import SidebarRename from './lib/components/SidebarRename.svelte';
  import type { SidebarItem } from './lib/types';
  import SidebarContextMenu from './lib/components/SidebarContextMenu.svelte';
  import SessionExport from './lib/components/SessionExport.svelte';
  import SidebarCollection from './lib/components/SidebarCollection.svelte';
  import MessageNotice from './lib/components/MessageNotice.svelte';
  import ContextUsage from './lib/components/ContextUsage.svelte';
  import PlanTodos from './lib/components/PlanTodos.svelte';
  import TurnChanges from './lib/components/TurnChanges.svelte';
  import ReviewLayout from './lib/components/ReviewLayout.svelte';
  import type { OpenFile } from './lib/file-links';
  // 按会话实例注册详情入口，保证预览使用对应会话的项目目录。
  const changeOpeners = new Map<
    object,
    (message: Message, trigger: HTMLButtonElement) => void
  >();
  const fileOpeners = new Map<object, OpenFile>();
  const workspace = new Workspace();
  let desktop = $derived(workspace.active);
  let locationProject = $state<string | null>(null);
  let locationTrigger: HTMLElement | null = null;
  function openProjectLocation(path: string, origin: HTMLElement): void {
    const record = desktop.settings.projects?.find(
      (p) => desktop.projectKey(p.currentPath) === desktop.projectKey(path),
    );
    if (!record) return;
    leaveSettings(() => {
      hideSettings();
      pluginsOpen = false;
      sidebarCollection = null;
      locationTrigger = origin;
      locationProject = record.id;
      sidebar = window.innerWidth > 900;
    });
  }
  async function closeProjectLocation(): Promise<void> {
    const project = desktop.settings.projects?.find(
      (p) => p.id === locationProject,
    );
    locationProject = null;
    await tick();
    const origin =
      locationTrigger?.isConnected &&
      (sidebar || !locationTrigger.closest('.sidebar'))
        ? locationTrigger
        : null;
    const row =
      sidebar && project
        ? [
            ...document.querySelectorAll<HTMLElement>(
              '[data-sidebar-kind="project"]',
            ),
          ].find((node) => node.dataset.sidebarPath === project.currentPath)
        : null;
    (
      origin ??
      row ??
      document.querySelector<HTMLElement>('[data-composer-input]')
    )?.focus({ preventScroll: true });
  }
  $effect(() => {
    if (workspace.error) {
      desktop.error = workspace.error;
      workspace.error = '';
    }
  });
  let exitPrimary = $state<HTMLButtonElement>();
  let exitReturn: HTMLElement | null = null;
  $effect(() => {
    if (workspace.exitRequested) {
      exitReturn =
        document.activeElement instanceof HTMLElement
          ? document.activeElement
          : null;
      void tick().then(() => exitPrimary?.focus({ preventScroll: true }));
    } else if (exitReturn?.isConnected) {
      exitReturn.focus({ preventScroll: true });
      exitReturn = null;
    }
  });
  let noticesExpanded = $state(false);
  let noticeCount = $derived(
    Number(!!desktop.error) +
      Number(!!(desktop.sidebarError || desktop.sidebarFeedback)) +
      Number(!!desktop.notice),
  );
  // 需要操作的故障优先展示，普通提示折叠后暂停计时，避免未读即消失。
  let primaryNotice = $derived(
    desktop.error
      ? 'error'
      : desktop.sidebarError
        ? 'sidebar'
        : desktop.notice &&
            (desktop.run === 'aborting' || desktop.noticeTone === 'error')
          ? 'notice'
          : desktop.sidebarFeedback
            ? 'sidebar'
            : 'notice',
  );
  $effect(() => {
    if (noticeCount === 0) noticesExpanded = false;
  });
  let feedbackOpen = $state(false);
  let feedbackTrigger = $state<HTMLButtonElement>();
  let feedbackBack = $state<HTMLButtonElement>();
  let feedbackHovered = $state(false);
  let feedbackFocused = $state(false);
  let feedbackIsError = $derived(
    primaryNotice === 'error' ||
      (primaryNotice === 'notice' && desktop.noticeTone === 'error'),
  );
  let feedbackIsWarning = $derived(
    primaryNotice === 'notice' &&
      (desktop.noticeTone === 'warning' || desktop.run === 'aborting'),
  );
  let feedbackText = $derived(
    primaryNotice === 'error'
      ? desktop.error
      : primaryNotice === 'sidebar'
        ? desktop.sidebarError || desktop.sidebarFeedback
        : desktop.notice,
  );
  $effect(() => {
    if (!noticeCount) feedbackOpen = false;
  });
  /** 详情仅替换顶栏内容，返回时恢复入口，不干预正文与输入焦点。 */
  async function toggleFeedback(open: boolean): Promise<void> {
    feedbackOpen = open;
    await tick();
    if (open) feedbackBack?.focus({ preventScroll: true });
    else feedbackTrigger?.focus({ preventScroll: true });
  }
  function dismissFeedback(): void {
    if (primaryNotice === 'error') desktop.error = '';
    else if (primaryNotice === 'sidebar') {
      desktop.sidebarError = '';
      desktop.sidebarFeedback = '';
      desktop.sidebarUndo = null;
    } else desktop.notice = '';
  }
  let displayProject = $derived(desktop.newChatProject ?? desktop.project);
  let sidebar = $state(true);
  const updates = new Updates();
  const updateCount = $derived(updates.scopes['']?.report?.items.length ?? 0);
  let pluginsOpen = $state(false);
  let pluginsPage = $state<PluginsPage>();
  let pluginsTrigger: HTMLElement | null = null;
  /** 插件与设置分别保护草稿，导航共用同一入口，保留后台对话挂载。 */
  function openPlugins(): void {
    if (pluginsOpen) return;
    leaveSettings(() => {
      hideSettings();
      pluginsTrigger =
        document.activeElement instanceof HTMLElement
          ? document.activeElement
          : null;
      pluginsOpen = true;
      sidebarCollection = null;
      sidebar = window.innerWidth > 900;
    });
  }
  async function closePlugins(): Promise<void> {
    pluginsOpen = false;
    await tick();
    (sidebar && pluginsTrigger?.isConnected
      ? pluginsTrigger
      : document.querySelector<HTMLElement>('[data-composer-input]')
    )?.focus({ preventScroll: true });
  }
  let settingsOpen = $state(false);
  let settingsSection = $state<'appearance' | 'connection' | 'models'>(
    'appearance',
  );
  let settingsVisible = $derived(
    settingsOpen || desktop.builtinRequest?.name === 'settings',
  );
  let settingsPage = $state<SettingsDialog>();
  /** 侧栏设置项常驻未保存标记，避免必须先踩坑才发现草稿。 */
  let settingsUnsaved = $state(false);
  /** 管理视图切换先经过设置草稿保护，成功导航时再清理页面状态。 */
  function leaveSettings(action: () => void, target = ''): void {
    if (locationProject) locationProject = null;
    if (settingsVisible && settingsPage)
      settingsPage.requestLeave(action, target);
    else if (pluginsOpen && pluginsPage)
      pluginsPage.requestLeave(() => {
        pluginsOpen = false;
        action();
      });
    else action();
  }
  function hideSettings(): void {
    settingsOpen = false;
    settingsUnsaved = false;
    if (desktop.builtinRequest?.name === 'settings')
      desktop.builtinRequest = null;
  }
  let settingsTrigger: HTMLElement | null = null;
  function openSettings(section: typeof settingsSection = 'appearance'): void {
    if (pluginsOpen && pluginsPage) {
      pluginsPage.requestLeave(() => {
        pluginsOpen = false;
        openSettings(section);
      });
      return;
    }
    if (settingsVisible) return;
    settingsTrigger =
      document.activeElement instanceof HTMLElement
        ? document.activeElement
        : null;
    sidebarCollection = null;
    settingsSection = section;
    settingsOpen = true;
    sidebar = window.innerWidth > 900;
  }
  async function closeSettings(): Promise<void> {
    settingsOpen = false;
    settingsUnsaved = false;
    sidebarCollection = null;
    if (desktop.builtinRequest?.name === 'settings')
      desktop.builtinRequest = null;
    await tick();
    const target =
      settingsTrigger?.isConnected &&
      (sidebar || !settingsTrigger.closest('.sidebar'))
        ? settingsTrigger
        : document.querySelector<HTMLElement>('[data-composer-input]');
    target?.focus({ preventScroll: true });
  }
  let search = $state('');
  let editing = $state<{
    kind: SidebarItem['kind'];
    path: string;
    label: string;
    entry: string;
    origin: HTMLElement;
  } | null>(null);
  let searchCollapsed = $state<string[]>([]);
  let recentLimit = $state(20);
  let projectLimits = $state<Record<string, number>>({});
  let preferencesReady = $state(false);
  let preferenceError = $state('');
  /** 搜索折叠独立于普通浏览偏好。 */
  function isSectionExpanded(key: string, normal: boolean): boolean {
    return searching ? !searchCollapsed.includes(key) : normal;
  }
  function toggleSearch(key: string): void {
    searchCollapsed = searchCollapsed.includes(key)
      ? searchCollapsed.filter((item) => item !== key)
      : [...searchCollapsed, key];
  }
  function toggleSection(
    key: 'pinned' | 'projects' | 'recent',
    event: MouseEvent,
  ): void {
    (event.currentTarget as HTMLElement).focus({ preventScroll: true });
    if (editing) {
      document
        .querySelector<HTMLInputElement>('.sidebar-rename input')
        ?.focus();
      return;
    }
    if (searching) {
      toggleSearch(key);
      return;
    }
    if (key === 'pinned') pinnedOpen = !pinnedOpen;
    if (key === 'projects') {
      projectsOpen = !projectsOpen;
      showAllProjects = false;
    }
    if (key === 'recent') recentOpen = !recentOpen;
  }
  let drawerOrigin: HTMLElement | null = null;
  async function setSidebar(open: boolean): Promise<void> {
    if (!open && editing) {
      document
        .querySelector<HTMLInputElement>('.sidebar-rename input')
        ?.focus();
      return;
    }
    // 管理页没有常驻的展开按钮，快捷键打开抽屉时记住当前编辑位置。
    const origin = document.activeElement;
    if (open && !sidebar) {
      drawerOrigin =
        origin instanceof HTMLElement && origin.closest('.main-pane')
          ? origin
          : null;
    }
    sidebar = open;
    await tick();
    if (open) {
      searchInput?.focus({ preventScroll: true });
      return;
    }
    const trigger = document.querySelector<HTMLElement>(
      '.main-pane [aria-label="展开侧栏"]',
    );
    // 隐藏的对话仍保留布局尺寸，不能用几何信息判断入口能否获得焦点。
    const target =
      trigger && !trigger.closest('[inert]') ? trigger : drawerOrigin;
    drawerOrigin = null;
    target?.focus({ preventScroll: true });
  }
  async function finishRename(): Promise<void> {
    const origin = editing?.origin;
    const host = origin?.closest<HTMLElement>('[data-entry]');
    const entry = editing?.entry;
    editing = null;
    await tick();
    const replacement = [
      ...document.querySelectorAll<HTMLElement>('[data-entry]'),
    ].find((node) => node.dataset.entry === entry);
    (origin?.isConnected
      ? origin
      : ((host?.isConnected ? host : replacement)?.querySelector<HTMLElement>(
          '[data-sidebar-kind]',
        ) ?? searchInput)
    )?.focus({ preventScroll: true });
  }
  $effect(() => {
    search;
    searchCollapsed = [];
    recentLimit = 20;
    projectLimits = {};
  });
  /** 界面偏好采用独立存储，搜索不会覆盖正常展开状态。 */
  $effect(() => {
    if (!preferencesReady) return;
    try {
      localStorage.setItem(
        'pi-desktop-sidebar',
        JSON.stringify({
          sidebar,
          pinnedOpen,
          projectsOpen,
          recentOpen,
          expandedProjects: desktop.expandedProjects,
        }),
      );
    } catch {
      preferenceError = '侧栏布局暂时无法保存。';
    }
  });
  let pinnedOpen = $state(true);
  let projectsOpen = $state(true);
  let recentOpen = $state(true);
  let sidebarCollection = $state<'archived' | null>(null);
  let collectionTrigger: HTMLElement | null = null;
  function openCollection(event: MouseEvent, collection: 'archived'): void {
    const trigger = event.currentTarget as HTMLElement;
    leaveSettings(() => {
      hideSettings();
      collectionTrigger = trigger;
      sidebarCollection = collection;
      sidebar = window.innerWidth > 900;
    }, '打开「已归档」');
  }
  async function closeCollection(): Promise<void> {
    sidebarCollection = null;
    await tick();
    if (sidebar) collectionTrigger?.focus({ preventScroll: true });
    else
      document
        .querySelector<HTMLButtonElement>(
          '.conversation-workspace [aria-label="展开侧栏"]',
        )
        ?.focus({ preventScroll: true });
  }
  let showAllProjects = $state(false);
  let draggingProject = $state('');
  let dropProject = $state('');
  let dropAfter = $state(false);
  function clearProjectDrag(): void {
    draggingProject = '';
    dropProject = '';
    dropAfter = false;
  }
  function projectDrop(target: string): void {
    const source = draggingProject;
    const after = dropAfter;
    clearProjectDrag();
    if (source)
      void desktop.guard(() => workspace.moveProject(source, target, after));
  }
  function projectReorderKey(event: KeyboardEvent, path: string): void {
    if (!event.altKey || !['ArrowUp', 'ArrowDown'].includes(event.key)) return;
    event.preventDefault();
    const order = workspace.projects;
    const index = order.findIndex(
      (project) =>
        desktop.projectKey(project.path) === desktop.projectKey(path),
    );
    const after = event.key === 'ArrowDown';
    const target = order[index + (after ? 1 : -1)];
    if (target) {
      const button = event.currentTarget as HTMLButtonElement;
      void desktop.guard(async () => {
        await workspace.moveProject(path, target.path, after);
        await tick();
        button.focus({ preventScroll: true });
      });
    }
  }
  let searching = $derived(!!search.trim());
  function matchesSession(session: SidebarSessionEntry): boolean {
    return `${session.name} ${session.preview} ${desktop.projectName(session.cwd)} ${session.cwd}`
      .toLowerCase()
      .includes(search.trim().toLowerCase());
  }
  let pinnedSessions = $derived(
    workspace.pinnedSessions.filter(matchesSession),
  );
  let recentSessions = $derived(
    workspace.sidebarSessions.filter(matchesSession),
  );
  let searchInput: HTMLInputElement;
  let renameOpen = $state(false);
  let renameValue = $state('');
  let sessionMenu = $state(false);
  let sessionMenuTrigger: HTMLButtonElement;
  const mac = /Mac/i.test(navigator.platform);
  const shortcut = mac ? '⌘' : 'Ctrl+';

  // 保留普通按钮的 Tab 顺序，方向键只在会话操作区内循环，跳过不可用项。
  async function navigateSessionMenu(event: KeyboardEvent) {
    const { key, target } = event;
    const wrap = sessionMenuTrigger?.parentElement;
    if (!wrap || !(target instanceof Node) || !wrap.contains(target)) return;
    if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey)
      return;
    if (!sessionMenu && (key === 'Home' || key === 'End')) return;
    event.preventDefault();
    sessionMenu = true;
    await tick();
    const buttons = Array.from(
      wrap.querySelectorAll<HTMLButtonElement>('.session-menu button:enabled'),
    );
    if (!sessionMenu || !buttons.length) return;
    const index = buttons.findIndex((button) => button === target);
    const last = buttons.length - 1;
    const next =
      key === 'Home'
        ? 0
        : key === 'End'
          ? last
          : key === 'ArrowUp'
            ? index <= 0
              ? last
              : index - 1
            : (index + 1) % buttons.length;
    buttons[next].focus();
  }

  // 点击不可聚焦的空白处也应收起菜单；不抢走外部操作的焦点。
  function dismissSessionMenu(event: Event) {
    if (
      sessionMenu &&
      event.target instanceof Node &&
      !sessionMenuTrigger?.parentElement?.contains(event.target)
    ) {
      sessionMenu = false;
    }
  }
  let exportTarget = $state.raw<{
    path: string;
    title: string;
  } | null>(null);
  let exportBusy = $state(false);
  let exportTrigger: HTMLElement | null = null;
  let restoreExportSidebar = false;
  let exportablePath = $derived(
    desktop.newChatProject === null && !desktop.openingSession
      ? (desktop.snapshot.sessionFile ?? '')
      : '',
  );

  // 固定发起时的会话，之后切换对话也会导出原来的文件。
  function openExport(path: string, title: string, origin: HTMLElement): void {
    if (exportBusy) return;
    sessionMenu = false;
    if (sidebar && window.innerWidth <= 900 && origin.closest('.sidebar')) {
      sidebar = false;
      restoreExportSidebar = true;
    } else {
      restoreExportSidebar = false;
    }
    exportTrigger = origin;
    exportTarget = { path, title };
  }

  async function closeExport(): Promise<void> {
    exportTarget = null;
    if (restoreExportSidebar) sidebar = true;
    await tick();
    const origin =
      exportTrigger?.isConnected &&
      !exportTrigger.closest('[inert]') &&
      (sidebar || !exportTrigger.closest('.sidebar'))
        ? exportTrigger
        : document.querySelector<HTMLElement>('[data-composer-input]');
    origin?.focus({ preventScroll: true });
  }

  let full = $state<{
    message: Message;
    text: string;
    next: number;
    done: boolean;
  } | null>(null);
  let contentLoading = $state(false);
  let themeDark = $state(false);
  let projects = $derived.by(() => {
    const query = search.trim().toLowerCase();
    return workspace.projects
      .map((project) => ({
        ...project,
        sessions: query
          ? project.sessions.filter((session) =>
              `${session.name} ${session.preview} ${desktop.projectName(session.cwd)} ${session.cwd}`
                .toLowerCase()
                .includes(query),
            )
          : project.sessions,
      }))
      .filter((project) => !query || project.sessions.length > 0);
  });
  let visibleProjects = $derived(
    searching || showAllProjects ? projects : projects.slice(0, 5),
  );
  let lastFocus = 0;
  let empty = $derived(
    !desktop.openingSession &&
      (desktop.newChatProject !== null ||
        desktop.transcriptMessages.length === 0),
  );
  // 本地新草稿与会话加载期间不显示后台旧会话的活动。
  let activity = $derived(
    desktop.newChatProject === null && !desktop.openingSession
      ? conversationActivity(
          desktop.run,
          desktop.messages,
          desktop.extensions.length > 0,
        )
      : null,
  );
  // 随输入变化保存草稿，复用退出时的恢复格式。
  $effect(() => {
    workspace.persist();
  });
  onMount(() => {
    try {
      const saved = JSON.parse(
        localStorage.getItem('pi-desktop-sidebar') || 'null',
      );
      if (saved && typeof saved === 'object') {
        if (typeof saved.sidebar === 'boolean') sidebar = saved.sidebar;
        if (typeof saved.pinnedOpen === 'boolean')
          pinnedOpen = saved.pinnedOpen;
        if (typeof saved.projectsOpen === 'boolean')
          projectsOpen = saved.projectsOpen;
        if (typeof saved.recentOpen === 'boolean')
          recentOpen = saved.recentOpen;
        if (Array.isArray(saved.expandedProjects))
          desktop.expandedProjects = saved.expandedProjects.filter(
            (path: unknown) => typeof path === 'string',
          );
      }
    } catch {
      preferenceError = '未能读取侧栏布局，已使用默认布局。';
    }
    preferencesReady = true;
    void workspace.init();
    let updateTimer: number | undefined;
    if (isTauri()) {
      void updates.check();
      updateTimer = window.setInterval(
        () => void updates.check(),
        UPDATE_INTERVAL,
      );
    }
    const stopClose = isTauri()
      ? listen('desktop-close-requested', () => {
          void workspace.requestExit();
        })
      : Promise.resolve(() => {});
    const media = window.matchMedia('(prefers-color-scheme: dark)');
    themeDark = media.matches;
    const change = () => {
      themeDark = media.matches;
    };
    media.addEventListener('change', change);
    // 管理页从双栏切换到抽屉时，不遮挡正在编辑的表单，也不打断侧栏操作。
    const compact = window.matchMedia('(max-width: 900px)');
    const keepContentVisible = () => {
      if (
        !compact.matches ||
        !sidebar ||
        editing ||
        document.activeElement?.closest('.sidebar')
      )
        return;
      if (
        settingsVisible ||
        pluginsOpen ||
        sidebarCollection ||
        locationProject
      )
        sidebar = false;
    };
    compact.addEventListener('change', keepContentVisible);
    return () => {
      window.clearInterval(updateTimer);
      media.removeEventListener('change', change);
      compact.removeEventListener('change', keepContentVisible);
      workspace.dispose();
      void stopClose.then((stop) => stop());
    };
  });
  $effect(() => {
    document.documentElement.dataset.theme =
      desktop.settings.theme === 'system'
        ? themeDark
          ? 'dark'
          : 'light'
        : desktop.settings.theme;
  });
  let zoomSaving = false;
  function changeZoom(value: number): void {
    const zoom = Math.max(80, Math.min(150, value));
    if (zoomSaving || zoom === desktop.settings.zoom) return;
    zoomSaving = true;
    void desktop.guard(async () => {
      try {
        await desktop.saveSettings({
          ...$state.snapshot(desktop.settings),
          zoom,
        });
      } finally {
        zoomSaving = false;
      }
    });
  }
  $effect(() => {
    const zoom = desktop.settings.zoom / 100;
    if (isTauri()) {
      void getCurrentWebview()
        .setZoom(zoom)
        .catch((error) => {
          desktop.error = errorMessage(error);
        });
    } else {
      document.documentElement.style.zoom = String(zoom);
      document.documentElement.style.setProperty(
        '--preview-zoom',
        String(zoom),
      );
    }
  });
  /** 项目由原生目录选择器授权，不默认使用应用安装目录。 */
  async function chooseProject(): Promise<void> {
    await desktop.guard(async () => {
      const path = await open({
        directory: true,
        multiple: false,
        title: '选择 Pi 工作项目',
      });
      if (typeof path === 'string')
        desktop.requestSwitch('切换项目', () => desktop.connect(path));
    });
  }
  /** 新对话可在输入框上方重新选择工作目录。 */
  function newChat(project = desktop.project): void {
    leaveSettings(() => {
      desktop.requestSwitch('开始新对话', async () => {
        hideSettings();
        sidebarCollection = null;
        desktop.prepareNewChat(project);
      });
    }, '开始新对话');
  }
  function selectNewProject(project: string): void {
    desktop.requestSwitch('选择新对话项目', async () => {
      desktop.prepareNewChat(project, true);
    });
  }
  async function createNewProject(): Promise<void> {
    await desktop.guard(async () => {
      const path = await open({
        directory: true,
        multiple: false,
        title: '选择 Pi 工作项目',
      });
      if (typeof path === 'string') selectNewProject(path);
    });
  }
  /** 复用 Pi 恢复历史；被扩展取消时门面保持原状态。 */
  function selectSession(session: SidebarSessionEntry): void {
    leaveSettings(
      () => {
        desktop.requestSwitch('打开历史会话', async () => {
          await workspace.openEntry(session);
          hideSettings();
          sidebarCollection = null;
          sidebar = window.innerWidth > 900;
        });
      },
      `打开会话「${session.name || session.preview || '新对话'}」`,
    );
  }
  /** 快捷键与普通输入不冲突；原生 dialog 已处理 Escape/焦点约束。 */
  function keydown(event: KeyboardEvent): void {
    if (event.defaultPrevented || event.isComposing) return;
    // 方向键保留浏览器的默认行为，除非焦点确实位于操作区。
    if (['ArrowUp', 'ArrowDown', 'Home', 'End'].includes(event.key)) {
      void navigateSessionMenu(event);
      if (event.defaultPrevented) return;
    }
    if (event.key === 'Escape' && sessionMenu) {
      event.preventDefault();
      sessionMenu = false;
      sessionMenuTrigger?.focus({ preventScroll: true });
      return;
    }
    if (
      event.key === 'Escape' &&
      workspace.exitRequested &&
      !workspace.exiting
    ) {
      event.preventDefault();
      workspace.exitRequested = false;
      return;
    }
    if (
      event.key === 'Escape' &&
      sidebar &&
      (document.activeElement as Element)?.closest('.sidebar') &&
      !editing
    ) {
      event.preventDefault();
      if (search) {
        search = '';
        searchInput.focus();
      } else if (window.innerWidth <= 900) void setSidebar(false);
      return;
    }
    if (
      (event.ctrlKey || event.metaKey) &&
      !event.altKey &&
      ['+', '=', '-', '0'].includes(event.key)
    ) {
      event.preventDefault();
      changeZoom(
        event.key === '0'
          ? 100
          : desktop.settings.zoom + (event.key === '-' ? -10 : 10),
      );
      return;
    }
    if (
      !(event.ctrlKey || event.metaKey) ||
      event.altKey ||
      document.querySelector('dialog[open]')
    )
      return;
    const key = event.key.toLowerCase();
    if (['n', 'k', 'b', ','].includes(key)) {
      event.preventDefault();
      if (key === 'n') newChat();
      if (key === 'k') {
        void setSidebar(true).then(() => searchInput?.select());
      }
      if (key === 'b') void setSidebar(!sidebar);
      if (key === ',') openSettings();
    }
  }
  /** 窗口重获焦点才增量刷新，不创建常驻轮询。 */
  function focus(): void {
    if (Date.now() - lastFocus < 5000) return;
    lastFocus = Date.now();
    void desktop.guard(() => desktop.refreshSessions());
  }
  /** 正文弹层每次只持有一个 64KiB 分块，不把大输出全部搬进 WebView。 */
  async function showFull(message: Message): Promise<void> {
    if (!message.contentRef) return;
    await desktop.guard(async () => {
      const page = await desktop.readContent(message.contentRef!, 0);
      full = { message, ...page };
    });
  }
  /** 下一页覆盖当前页，确保浏览大型输出时内存有界。 */
  async function nextContent(): Promise<void> {
    if (!full?.message.contentRef || contentLoading) return;
    contentLoading = true;
    try {
      const page = await desktop.readContent(
        full.message.contentRef,
        full.next,
      );
      full = { message: full.message, ...page };
    } catch (error) {
      desktop.error = errorMessage(error);
    } finally {
      contentLoading = false;
    }
  }
  /** 复制会话路径仅复制当前 Pi 返回路径。 */
  async function copyPath(): Promise<void> {
    if (desktop.snapshot.sessionFile) {
      await navigator.clipboard.writeText(desktop.snapshot.sessionFile);
      desktop.notice = '会话路径已复制';
    }
    if (sessionMenu) {
      sessionMenu = false;
      sessionMenuTrigger?.focus({ preventScroll: true });
    }
  }
</script>

<svelte:window
  onkeydown={keydown}
  onfocus={focus}
  onpointerdown={dismissSessionMenu}
  onfocusin={dismissSessionMenu}
/>
<SidebarContextMenu
  onlocate={openProjectLocation}
  onexport={openExport}
  {exportBusy}
  {desktop}
  onrename={(kind, path, label, origin) => {
    if (editing) {
      document
        .querySelector<HTMLInputElement>('.sidebar-rename input')
        ?.focus();
      return;
    }
    editing = {
      kind,
      path,
      label,
      origin,
      entry: origin.closest<HTMLElement>('[data-entry]')?.dataset.entry ?? '',
    };
  }}
/>
{#snippet sessionItem(
  session: SidebarSessionEntry,
  showProject = false,
  location = 'project',
)}
  <div data-entry={`${location}:${session.id}`}>
    {#if session.path && editing?.kind === 'session' && editing.entry === `${location}:${session.id}`}
      <SidebarRename
        {desktop}
        kind="session"
        path={session.path}
        label={editing.label}
        onclose={() => {
          void finishRename();
        }}
      />
    {:else}
      <SidebarSession
        {session}
        {showProject}
        active={workspace.isSelected(session)}
        pinned={workspace.isPinned(session)}
        busy={desktop.pinSaving}
        onopen={() => selectSession(session)}
        onpin={() => desktop.guard(() => workspace.togglePin(session))}
      />
    {/if}
  </div>
{/snippet}
<div class="app-shell" class:sidebar-hidden={!sidebar}>
  {#if sidebar}<button
      class="sidebar-backdrop"
      aria-label="收起侧栏"
      onclick={() => {
        void setSidebar(false);
      }}
    ></button>{/if}
  <aside class="sidebar" class:open={sidebar} aria-label="项目与历史会话">
    <div class="sidebar-brand">
      <div class="brand-mark"><Icon name="pi" size={23} /></div>
      <strong>pi-air</strong><button
        class="icon-button"
        aria-label="收起侧栏"
        title={`收起侧栏 (${shortcut}B)`}
        onclick={() => {
          void setSidebar(false);
        }}><Icon name="panel" /></button
      >
    </div>
    <button class="nav-new" onclick={() => newChat()}
      ><Icon name="plus" size={19} /><span>新对话</span><kbd aria-hidden="true"
        >{shortcut}N</kbd
      ></button
    >
    <div class="search-box">
      <Icon name="search" size={16} /><input
        bind:this={searchInput}
        bind:value={search}
        disabled={!!editing}
        placeholder="搜索会话"
        aria-label="搜索历史会话"
        aria-keyshortcuts={mac ? 'Meta+K' : 'Control+K'}
      />
      {#if search}<button
          class="icon-button"
          disabled={!!editing}
          aria-label="清除会话搜索"
          onclick={() => {
            search = '';
            searchInput.focus();
          }}><Icon name="close" size={16} /></button
        >{:else}<kbd aria-hidden="true">{shortcut}K</kbd>{/if}
    </div>
    {#if searching}<p class="sidebar-search-summary" role="status">
        搜索结果 · {recentSessions.length} 个会话
      </p>{/if}
    {#if preferenceError}<p class="sidebar-search-summary" role="status">
        {preferenceError}
      </p>{/if}
    <nav
      class="history-list"
      aria-label="项目与历史会话"
      aria-busy={desktop.loadingSessions}
    >
      {#if !searching || pinnedSessions.length > 0}
        <section class="sidebar-section" aria-label="置顶">
          <div class="section-label">
            <button
              class="section-toggle"
              aria-expanded={isSectionExpanded('pinned', pinnedOpen)}
              onclick={(event) => toggleSection('pinned', event)}
            >
              <span
                class="project-chevron"
                class:collapsed={!isSectionExpanded('pinned', pinnedOpen)}
                ><Icon name="down" size={13} /></span
              >
              <span>置顶</span><small>{pinnedSessions.length}</small>
            </button>
          </div>
          {#if isSectionExpanded('pinned', pinnedOpen)}
            {#each pinnedSessions as session (session.id)}
              {@render sessionItem(session, true, 'pinned')}
            {:else}<div class="history-empty">
                {searching ? '没有匹配的置顶会话' : '点击会话旁的图钉置顶'}
              </div>{/each}
          {/if}
        </section>
      {/if}
      {#if !searching || projects.length > 0}
        <section class="sidebar-section" aria-label="工作项目">
          <div class="section-label">
            <button
              class="section-toggle"
              aria-expanded={isSectionExpanded('projects', projectsOpen)}
              onclick={(event) => toggleSection('projects', event)}
            >
              <span
                class="project-chevron"
                class:collapsed={!isSectionExpanded('projects', projectsOpen)}
                ><Icon name="down" size={13} /></span
              >
              <span>工作项目</span><small>{projects.length}</small>
            </button>
            <button
              class="icon-button"
              aria-label="选择项目文件夹"
              onclick={chooseProject}><Icon name="plus" size={15} /></button
            >
          </div>
          {#if isSectionExpanded('projects', projectsOpen)}
            {#each visibleProjects as project (workspace.projectIdentity(project.path))}
              {@const location = workspace.projectLocation(project.path)}
              {@const expanded = isSectionExpanded(
                `project:${project.path}`,
                desktop.isExpanded(project.path),
              )}
              <div class="project-group" data-entry={`project:${project.path}`}>
                {#if editing?.kind === 'project' && editing.path === project.path}
                  <SidebarRename
                    {desktop}
                    kind="project"
                    path={project.path}
                    label={editing.label}
                    onclose={() => {
                      void finishRename();
                    }}
                  />
                {:else}
                  <div class="project-row">
                    <button
                      class="project-current"
                      data-sidebar-kind="project"
                      data-sidebar-path={project.path}
                      data-sidebar-label={desktop.projectName(project.path)}
                      class:active={desktop.projectKey(project.path) ===
                        desktop.projectKey(displayProject)}
                      class:project-dragging={draggingProject === project.path}
                      class:drop-before={dropProject === project.path &&
                        !dropAfter}
                      class:drop-after={dropProject === project.path &&
                        dropAfter}
                      title={project.path + '（拖拽排序，或 Alt+↑/↓）'}
                      use:pointerReorder={{
                        disabled: desktop.projectOrderSaving,
                        selector: '[data-sidebar-kind="project"]',
                        start: () => {
                          draggingProject = project.path;
                        },
                        move: (target, after) => {
                          dropProject = target?.dataset.sidebarPath ?? '';
                          dropAfter = after;
                        },
                        finish: (target) =>
                          projectDrop(target.dataset.sidebarPath!),
                        cancel: clearProjectDrag,
                      }}
                      onkeydown={(event) =>
                        projectReorderKey(event, project.path)}
                      aria-expanded={expanded}
                      onclick={(event) => {
                        event.currentTarget.focus({ preventScroll: true });
                        if (editing) {
                          document
                            .querySelector<HTMLInputElement>(
                              '.sidebar-rename input',
                            )
                            ?.focus();
                          return;
                        }
                        if (searching) toggleSearch(`project:${project.path}`);
                        else desktop.toggleProject(project.path);
                      }}
                    >
                      <span class="project-chevron" class:collapsed={!expanded}
                        ><Icon name="down" size={13} /></span
                      >
                      <Icon name="folder" size={17} /><span class="project-name"
                        >{desktop.projectName(project.path)}</span
                      >
                      {#if workspace.projectArchived(project.path)}<small
                          >已归档</small
                        >{/if}
                      <small>{project.sessions.length}</small>
                    </button>
                    <button
                      class="icon-button project-new"
                      aria-label={`在 ${project.path} 中新建会话`}
                      onclick={() => newChat(project.path)}
                      ><Icon name="plus" size={15} /></button
                    >
                    <button
                      class="icon-button sidebar-more"
                      data-sidebar-more
                      aria-haspopup="menu"
                      aria-label={`项目操作 ${desktop.projectName(project.path)}`}
                      title="更多操作"><Icon name="more" size={14} /></button
                    >
                  </div>
                {/if}
                {#if location && (location.state !== 'available' || location.message)}
                  <button
                    class="text-button project-location-status"
                    onclick={(event) =>
                      openProjectLocation(project.path, event.currentTarget)}
                  >
                    <Icon
                      name={location.state === 'available'
                        ? 'check'
                        : 'warning'}
                      size={14}
                    />
                    <span
                      >{location.state === 'relocating'
                        ? '等待任务结束后更新'
                        : location.state === 'unavailable'
                          ? '需要关联目录'
                          : location.message}</span
                    >
                  </button>
                {/if}
                {#if expanded}
                  <div class="project-sessions">
                    {#each project.sessions.slice(0, projectLimits[project.path] ?? 20) as session (session.id)}
                      {@render sessionItem(session)}
                    {:else}<div class="history-empty">
                        暂无会话，点击 + 开始对话
                      </div>{/each}
                    {#if project.sessions.length > (projectLimits[project.path] ?? 20)}
                      <button
                        class="text-button show-more"
                        onclick={() => {
                          projectLimits[project.path] =
                            (projectLimits[project.path] ?? 20) + 20;
                        }}
                        >显示更多会话（剩余 {project.sessions.length -
                          (projectLimits[project.path] ?? 20)}）</button
                      >
                    {/if}
                  </div>
                {/if}
              </div>
            {:else}<div class="history-empty" role="status">
                {desktop.loadingSessions
                  ? '正在加载工作区…'
                  : searching
                    ? '没有匹配的会话'
                    : '还没有 Pi 工作区，可直接新建对话'}
              </div>{/each}
            {#if !searching && projects.length > 5}
              <button
                class="text-button show-more"
                onclick={() => {
                  showAllProjects = !showAllProjects;
                }}
              >
                {showAllProjects
                  ? '收起更多项目'
                  : `显示全部 ${projects.length} 个项目`}
              </button>
            {/if}
          {/if}
        </section>
      {/if}
      {#if !searching || recentSessions.length > 0}
        <section class="sidebar-section" aria-label="最近">
          <div class="section-label">
            <button
              class="section-toggle"
              aria-expanded={isSectionExpanded('recent', recentOpen)}
              onclick={(event) => toggleSection('recent', event)}
            >
              <span
                class="project-chevron"
                class:collapsed={!isSectionExpanded('recent', recentOpen)}
                ><Icon name="down" size={13} /></span
              >
              <span>最近</span><small>{recentSessions.length}</small>
            </button>
          </div>
          {#if isSectionExpanded('recent', recentOpen)}
            {#each recentSessions.slice(0, recentLimit) as session (session.id)}
              {@render sessionItem(session, true, 'recent')}
            {:else}<div class="history-empty">
                {searching ? '没有匹配的会话' : '暂无最近会话'}
              </div>{/each}
            {#if recentSessions.length > recentLimit}<button
                class="text-button show-more"
                onclick={() => {
                  recentLimit += 20;
                }}
                >显示更多会话（剩余 {recentSessions.length -
                  recentLimit}）</button
              >{/if}
          {/if}
        </section>
      {/if}
      {#if searching && recentSessions.length === 0 && projects.length === 0 && pinnedSessions.length === 0}
        <div class="history-empty">
          没有匹配的会话，试试其他名称、项目或路径。
        </div>
      {/if}
    </nav>
    <div class="sidebar-footer">
      <button
        class="sidebar-settings"
        aria-current={pluginsOpen ? 'page' : undefined}
        aria-label={updateCount ? `插件 ${updateCount} 项更新` : '插件'}
        onclick={openPlugins}
        ><Icon name="plug" size={19} /><span>插件</span>{#if updateCount}<small
            class="unsaved-hint">{updateCount} 项更新</small
          >{/if}</button
      >
      <button
        class="sidebar-settings"
        aria-current={sidebarCollection === 'archived' && !settingsVisible
          ? 'page'
          : undefined}
        onclick={(event) => openCollection(event, 'archived')}
        ><Icon name="folder" size={19} /><span>已归档</span></button
      >
      <button
        class="sidebar-settings"
        aria-current={settingsVisible ? 'page' : undefined}
        onclick={() => openSettings()}
        ><Icon name="settings" size={19} /><span>设置</span
        >{#if settingsUnsaved}<small class="unsaved-hint">未保存更改</small
          >{:else}<small>本地 Pi · RPC</small>{/if}</button
      >
    </div>
  </aside>
  <main class="main-pane">
    {#if workspace.exitRequested}
      <div class="queue-hint" role="region" aria-label="退出应用确认">
        <strong
          >有 {workspace.running} 个执行中、{workspace.queued} 个排队任务</strong
        >
        <span>退出会停止所有项目的任务，重启后不会自动重跑。</span>
        <button
          disabled={workspace.exiting}
          onclick={() => (workspace.exitRequested = false)}>继续工作</button
        >
        <button
          bind:this={exitPrimary}
          disabled={workspace.exiting}
          onclick={() => workspace.exit()}>停止任务并退出</button
        >
        {#if workspace.forceExitAvailable}<button
            onclick={() => workspace.exit(true)}>强制停止并退出</button
          >{/if}
      </div>
    {/if}
    {#if exportTarget}
      {#key exportTarget}
        <SessionExport
          {...exportTarget}
          bind:busy={exportBusy}
          onclose={() => void closeExport()}
        />
      {/key}
    {/if}
    {#snippet notices(inHeader = false)}
      <!-- svelte-ignore a11y_no_noninteractive_element_interactions (容器仅接收子控件冒泡的 Escape，入口与返回均为原生按钮。) -->
      <section
        class="notice-stack"
        class:header-feedback={inHeader}
        class:feedback-open={inHeader && feedbackOpen}
        aria-label="消息提示"
        onpointerenter={() => {
          feedbackHovered = true;
        }}
        onpointerleave={() => {
          feedbackHovered = false;
        }}
        onfocusin={() => {
          feedbackFocused = true;
        }}
        onfocusout={(event) => {
          feedbackFocused = event.currentTarget.contains(
            event.relatedTarget as Node,
          );
        }}
        onkeydown={(event) => {
          if (inHeader && event.key === 'Escape') {
            event.preventDefault();
            void toggleFeedback(false);
          }
        }}
      >
        {#if inHeader && noticeCount}
          <div class="feedback-summary" hidden={feedbackOpen}>
            <button
              bind:this={feedbackTrigger}
              class="feedback-trigger"
              aria-label="查看消息提示"
              aria-expanded={feedbackOpen}
              onclick={() => void toggleFeedback(true)}
            >
              <Icon
                name={feedbackIsError || feedbackIsWarning ? 'warning' : 'info'}
                size={16}
              />
              <span role={feedbackIsError ? 'alert' : 'status'}
                >{feedbackText}</span
              ><small>{noticeCount}</small>
            </button>
            <button
              class="icon-button"
              aria-label="关闭提示"
              onclick={dismissFeedback}><Icon name="close" size={16} /></button
            >
          </div>
          {#if feedbackOpen}<button
              bind:this={feedbackBack}
              class="text-button feedback-back"
              onclick={() => void toggleFeedback(false)}>返回</button
            >{/if}
        {/if}
        <div class="feedback-details" hidden={inHeader && !feedbackOpen}>
          {#if desktop.error}
            <div hidden={!noticesExpanded && primaryNotice !== 'error'}>
              <MessageNotice
                message={desktop.error}
                title="操作未完成"
                tone="error"
                dismissLabel="关闭错误"
                duration={inHeader &&
                (feedbackOpen || feedbackHovered || feedbackFocused)
                  ? 0
                  : noticesExpanded || primaryNotice === 'error'
                    ? 8000
                    : 0}
                ondismiss={() => {
                  desktop.error = '';
                }}
              >
                {#snippet actions()}
                  {#if desktop.project}<button
                      class="text-button"
                      onclick={() =>
                        desktop.requestSwitch('重新连接', () =>
                          desktop.connect(desktop.project),
                        )}>重新连接</button
                    >{/if}
                  <button
                    class="text-button"
                    onclick={() => openSettings('connection')}>设置</button
                  >
                {/snippet}
              </MessageNotice>
            </div>
          {/if}
          {#if desktop.sidebarFeedback || desktop.sidebarError}
            <div hidden={!noticesExpanded && primaryNotice !== 'sidebar'}>
              <MessageNotice
                message={desktop.sidebarError || desktop.sidebarFeedback}
                title={desktop.sidebarError ? '历史管理未完成' : '历史已更新'}
                tone={desktop.sidebarError ? 'error' : 'success'}
                dismissLabel="关闭历史管理提示"
                duration={(inHeader &&
                  (feedbackOpen || feedbackHovered || feedbackFocused)) ||
                desktop.sidebarSaving ||
                (!noticesExpanded && primaryNotice !== 'sidebar')
                  ? 0
                  : 8000}
                ondismiss={() => {
                  desktop.sidebarFeedback = '';
                  desktop.sidebarError = '';
                  desktop.sidebarUndo = null;
                }}
              >
                {#snippet actions()}
                  {#if desktop.sidebarUndo}<button
                      class="text-button"
                      disabled={desktop.sidebarSaving}
                      onclick={() => {
                        void desktop.undoSidebar().catch((error) => {
                          desktop.sidebarError = errorMessage(error);
                        });
                      }}>{desktop.sidebarSaving ? '正在撤销…' : '撤销'}</button
                    >{/if}
                {/snippet}
              </MessageNotice>
            </div>
          {/if}
          {#if desktop.notice}
            <div hidden={!noticesExpanded && primaryNotice !== 'notice'}>
              <MessageNotice
                message={desktop.notice}
                title={desktop.run === 'aborting'
                  ? '任务仍在停止中'
                  : ['会话路径已复制', '名称已更新'].includes(desktop.notice)
                    ? '操作成功'
                    : desktop.noticeTone === 'error'
                      ? '扩展错误'
                      : desktop.noticeTone === 'warning'
                        ? '扩展提醒'
                        : '消息提示'}
                tone={desktop.run === 'aborting'
                  ? 'warning'
                  : desktop.noticeTone !== 'info'
                    ? desktop.noticeTone
                    : ['会话路径已复制', '名称已更新'].includes(desktop.notice)
                      ? 'success'
                      : 'info'}
                duration={(inHeader &&
                  (feedbackOpen || feedbackHovered || feedbackFocused)) ||
                (!noticesExpanded && primaryNotice !== 'notice') ||
                desktop.run === 'aborting' ||
                desktop.run === 'compacting' ||
                desktop.noticeTone === 'error'
                  ? 0
                  : 3000}
                ondismiss={() => {
                  desktop.notice = '';
                }}
              >
                {#snippet actions()}
                  {#if desktop.run === 'aborting'}<button
                      class="text-button"
                      onclick={() => {
                        void desktop.guard(() => desktop.disconnect(true));
                      }}>强制关闭</button
                    >{/if}
                {/snippet}
              </MessageNotice>
            </div>
          {/if}
          {#if noticeCount > 1}
            <button
              class="text-button notice-more"
              aria-expanded={noticesExpanded}
              onclick={() => {
                noticesExpanded = !noticesExpanded;
              }}
              >{noticesExpanded
                ? '收起其他提示'
                : `还有 ${noticeCount - 1} 条提示`}</button
            >
          {/if}
        </div>
      </section>
    {/snippet}
    {#if sidebarCollection !== null || settingsVisible || pluginsOpen}{@render notices()}{/if}
    {#if pluginsOpen && !locationProject}
      <LazyPage
        title="插件管理"
        load={loadPlugins}
        onclose={() => void closePlugins()}
      >
        {#snippet children(Page)}
          <Page
            bind:this={pluginsPage}
            {updates}
            onsettings={() => openSettings('connection')}
            projects={workspace.projects}
            sessions={workspace.sessions}
            onclose={() => void closePlugins()}
          />
        {/snippet}
      </LazyPage>
    {/if}
    {#if settingsVisible && !locationProject}
      <LazyPage
        title="应用设置"
        load={loadSettings}
        onclose={() => void closeSettings()}
      >
        {#snippet children(Page)}
          <Page
            bind:this={settingsPage}
            {desktop}
            initialSection={settingsSection}
            bind:unsaved={settingsUnsaved}
            onclose={() => void closeSettings()}
          />
        {/snippet}
      </LazyPage>
    {/if}
    {#if sidebarCollection && !settingsVisible && !locationProject}
      <div class="collection-navigation">
        {#if !sidebar}<button
            class="icon-button"
            aria-label="展开侧栏"
            onclick={() => {
              void setSidebar(true);
            }}><Icon name="panel" /></button
          >{/if}<span>项目与会话</span>
      </div>
      <SidebarCollection
        {desktop}
        onexport={openExport}
        {exportBusy}
        onclose={() => {
          void closeCollection();
        }}
      />
    {/if}
    {#if locationProject}
      <ProjectLocationPage
        {workspace}
        projectId={locationProject}
        onclose={() => void closeProjectLocation()}
      />
    {/if}
    <div
      class="conversation-workspace"
      class:collection-hidden={locationProject !== null ||
        sidebarCollection !== null ||
        settingsVisible ||
        pluginsOpen}
      inert={locationProject !== null ||
        sidebarCollection !== null ||
        settingsVisible ||
        pluginsOpen}
    >
      <header class="topbar" class:show-feedback={feedbackOpen}>
        <div class="topbar-left">
          {#if !sidebar}<button
              class="icon-button"
              aria-label="展开侧栏"
              onclick={() => {
                void setSidebar(true);
              }}><Icon name="panel" /></button
            >{/if}
          <!-- 当前会话直接作为顶栏主体，减少重复品牌与第二行标题。 -->
          {#if displayProject || desktop.newChatProject !== null || desktop.openingSession}
            <h1 class="session-title" title={desktop.sessionTitle}>
              {desktop.sessionTitle}
            </h1>
          {:else}
            <span class="product-name">Pi</span>
          {/if}
        </div>
        <div class="topbar-right">
          {@render notices(true)}
          <span
            class="connection"
            role="status"
            class:connected={desktop.connection === 'ready' &&
              !desktop.connecting}
            ><span class="status-dot"></span>{desktop.preparing
              ? '正在准备 Pi'
              : desktop.connectionPhase ||
                (desktop.connecting
                  ? '准备中'
                  : desktop.connection === 'ready'
                    ? '已连接'
                    : desktop.connection === 'failed'
                      ? '连接失败'
                      : desktop.newChatProject !== null && !displayProject
                        ? '选择项目后开始'
                        : '未连接')}</span
          >
          <div class="session-menu-wrap">
            <button
              class="icon-button"
              aria-label="会话菜单"
              aria-expanded={sessionMenu}
              bind:this={sessionMenuTrigger}
              onclick={() => {
                sessionMenuTrigger.focus({ preventScroll: true });
                sessionMenu = !sessionMenu;
              }}><Icon name="more" /></button
            >{#if sessionMenu}<div class="session-menu">
                <button
                  disabled={!exportablePath || exportBusy}
                  onclick={() =>
                    openExport(
                      exportablePath,
                      desktop.sessionTitle,
                      sessionMenuTrigger,
                    )}>导出会话…</button
                >
                <button
                  disabled={desktop.newChatProject !== null ||
                    !!desktop.openingSession ||
                    !desktop.snapshot.sessionFile}
                  onclick={() => {
                    void desktop.guard(copyPath);
                  }}>复制会话路径</button
                ><button
                  disabled={desktop.newChatProject !== null ||
                    !!desktop.openingSession ||
                    desktop.run !== 'idle' ||
                    !desktop.snapshot.sessionFile}
                  onclick={() => {
                    renameValue = desktop.snapshot.sessionName ?? '';
                    renameOpen = true;
                    sessionMenu = false;
                  }}>重命名当前会话</button
                >
              </div>{/if}
          </div>
        </div>
      </header>
      <ReviewLayout>
        <div
          class="conversation"
          class:empty
          aria-busy={!!desktop.openingSession}
        >
          {#if desktop.openingSession}
            <div
              class="session-loading"
              role="status"
              aria-label="正在加载会话"
            >
              <span class="loading-indicator" aria-hidden="true"
                ><Icon name="refresh" size={20} /></span
              >
            </div>
          {:else if empty}<div class="welcome">
              <div class="welcome-logo"><Icon name="pi" size={40} /></div>
              <h1>
                {displayProject
                  ? '今天想做些什么？'
                  : '让 Pi 与你的项目一起工作'}
              </h1>
              <p>
                {displayProject
                  ? displayProject
                  : '直接新建对话，或选择项目文件夹开始。'}
              </p>
              {#if !displayProject}<button
                  class="choose-project"
                  onclick={chooseProject}
                  ><Icon name="folder" size={18} />选择项目文件夹</button
                >{/if}
              <!-- 主动新建自动准备；失败保留输入，并在当前页面重试。 -->
              {#if displayProject && !desktop.connecting && (desktop.connection === 'disconnected' || desktop.connection === 'failed') && (desktop.newChatProject === null || desktop.preparationRequested)}<div
                  class="project-connection-actions"
                >
                  {#if desktop.error}<p role="alert">{desktop.error}</p>{/if}
                  <button
                    class="choose-project"
                    onclick={() => {
                      void desktop.guard(() => workspace.ensure(desktop));
                    }}
                    >{desktop.connection === 'failed'
                      ? '重试连接'
                      : '连接 Pi'}</button
                  >
                </div>{/if}
            </div>
          {/if}
          {#each workspace.retained as session (session)}
            <div
              class="session-transcript"
              hidden={session !== desktop || empty || !!desktop.openingSession}
            >
              {#if session.transcriptMessages.length}
                <Transcript
                  messages={session.transcriptMessages}
                  historyKey={`${session.runtimeId}:${session.snapshot.sessionFile ?? ''}`}
                  bookmarkHistory={(offset, revision) =>
                    session.action<import('./lib/types').BookmarkPage>({
                      type: 'bookmarks',
                      offset,
                      revision,
                    })}
                  project={session.snapshot.cwd || session.project}
                  edit={session.messageEdit}
                  editUnavailable={session.run !== 'idle' ||
                  session.task?.state === 'queued'
                    ? '请等待当前任务结束后发送。'
                    : session.restoring || session.connection !== 'ready'
                      ? '请先连接 Pi，编辑内容会保留。'
                      : ''}
                  onedit={(message) => {
                    void session.editMessage(message);
                  }}
                  oncancelEdit={() => {
                    void session.cancelMessageEdit();
                  }}
                  onresend={() => {
                    void session.resendMessage();
                  }}
                  registerChange={(open) => {
                    if (open) changeOpeners.set(session, open);
                    else changeOpeners.delete(session);
                  }}
                  registerFile={(open) => {
                    if (open) fileOpeners.set(session, open);
                    else fileOpeners.delete(session);
                  }}
                  activity={session === desktop ? activity : null}
                  active={session === desktop &&
                    !empty &&
                    !desktop.openingSession}
                  scrollState={session.scrollState}
                  resumeFollow={session.sentMessageRevision}
                  hasMore={session.hasMore}
                  loading={session.loadingHistory ||
                    session.restoring ||
                    session.connection !== 'ready'}
                  oncommit={(handler) => {
                    session.beforeHistoryCommit = handler;
                  }}
                  onolder={(beforeInsert) =>
                    session.refreshHistory(session.before, beforeInsert)}
                  onfull={(message) => {
                    if (session === desktop) void showFull(message);
                  }}
                  toolViews={session.toolViews}
                  ontoggletool={(id, section) =>
                    session.toggleTool(id, section)}
                  read={(id, offset) => session.readContent(id, offset)}
                  onvisible={(ids) => session.pinVisible(ids)}
                  onload={(message) => session.loadPreview(message)}
                  onerror={(message) => {
                    session.error = message;
                  }}
                />
              {/if}
            </div>
          {/each}
          <div class="composer-area">
            {#if !empty && !desktop.openingSession}
              {#key desktop}
                <TurnChanges
                  turns={desktop.turnChanges}
                  error={desktop.changesError}
                  onretry={() => void desktop.refreshChanges()}
                  onselect={(message, trigger) =>
                    changeOpeners.get(desktop)?.(message, trigger)}
                  onpreview={(target, trigger, id) =>
                    fileOpeners.get(desktop)?.(target, trigger, id)}
                />
              {/key}
            {/if}
            {#if desktop.historyCached && desktop.connection === 'failed' && !desktop.restoring}
              <div class="queue-hint" role="status">
                连接恢复失败，已缓存内容仍可阅读。
                <button
                  onclick={() =>
                    void desktop.guard(() => workspace.ensure(desktop))}
                  >重试连接</button
                >
              </div>
            {/if}
            {#if desktop.extensions[0]}
              {@const request = desktop.extensions[0]}
              {#key `${desktop.runtimeId}:${request.id}`}
                <ExtensionDialog
                  {request}
                  onrespond={async (value) => {
                    const owner = desktop;
                    await owner.respond(request, value);
                    // 只有写入成功且用户仍在此会话时恢复底部跟随。
                    if (
                      owner === desktop &&
                      !value.cancelled &&
                      (value.value !== undefined || value.confirmed === true)
                    )
                      owner.sentMessageRevision++;
                  }}
                />
              {/key}
            {:else if desktop.loopPreset}
              {@const choice = desktop.loopPreset}
              {#key choice}
                <ExtensionDialog
                  local
                  request={choice.stage === 'select'
                    ? {
                        method: 'select',
                        title: 'Select a loop preset',
                        options: [...loopPresets],
                      }
                    : {
                        method: 'editor',
                        title: 'Enter loop breakout condition:',
                      }}
                  onrespond={async ({ value, cancelled }) => {
                    const owner = desktop;
                    await owner.chooseLoopPreset(
                      choice,
                      cancelled ? undefined : value,
                    );
                    await tick();
                    if (
                      desktop === owner &&
                      !owner.loopPreset &&
                      !owner.extensions.length
                    )
                      document
                        .querySelector<HTMLElement>('[data-composer-input]')
                        ?.focus({ preventScroll: true });
                  }}
                />
              {/key}
            {/if}
            <!-- 新对话只是本地草稿，后台扩展状态仍属于原会话；返回时继续展示。 -->
            {#snippet extensionWidgets(
              placement: 'aboveEditor' | 'belowEditor',
            )}
              {#each Object.entries(desktop.visibleWidgets).filter(([key, lines]) => lines.length && (desktop.widgetPlacements[key] ?? 'aboveEditor') === placement) as [key, value] (key)}
                {#if key === 'plan-todos'}
                  {#key `${desktop.runtimeId}:${desktop.snapshot.sessionFile ?? ''}`}
                    <PlanTodos
                      lines={value}
                      running={desktop.run !== 'idle'}
                      disabled={desktop.connection !== 'ready' ||
                        desktop.restoring ||
                        desktop.submitting}
                      oncontinue={desktop.commands.some(
                        (command) => command.name === 'todos',
                      )
                        ? () => desktop.planAction('continue')
                        : undefined}
                      onstop={desktop.commands.some(
                        (command) => command.name === 'todos',
                      )
                        ? () =>
                            desktop.run !== 'idle'
                              ? desktop.stop()
                              : desktop.planAction('stop')
                        : undefined}
                    />
                  {/key}
                {:else}<pre class="widget" aria-label={key}>{value.join(
                      '\n',
                    )}</pre>{/if}
              {/each}
            {/snippet}
            {#if desktop.newChatProject === null && !desktop.openingSession}
              {#each Object.entries(desktop.statuses).filter(([, value]) => value) as [key, value] (key)}
                <div class="extension-status">{value}</div>
              {/each}
              {@render extensionWidgets('aboveEditor')}
            {/if}
            {#if desktop.task?.state === 'queued'}<div
                class="queue-hint"
                role="status"
              >
                排队中，第 {desktop.task.position || '…'} 位；其他项目的任务仍在执行。
                <button
                  onclick={() => desktop.guard(() => workspace.cancel(desktop))}
                  >取消排队</button
                >
              </div>{/if}
            {#if workspace.sessions.filter((item) => item.project === desktop.project && item.task?.state === 'running').length > 1}
              <div class="queue-hint">
                此项目的多个会话正在执行，它们共享文件修改。
              </div>
            {/if}
            {#if desktop.queued.length}<div class="queue-hint">
                已排队 {desktop.queued.length} 条消息
              </div>{/if}
            {#if desktop.recovered.length}<div class="recovered-drafts">
                <span>可恢复草稿</span
                >{#each desktop.recovered as text, index}<button
                    title={text}
                    onclick={() => {
                      if (desktop.draft) desktop.recovered.push(desktop.draft);
                      desktop.draft = text;
                      desktop.recovered.splice(index, 1);
                    }}>草稿 {index + 1}</button
                  >{/each}
              </div>{/if}
            {#if desktop.newChatProject !== null || empty}
              <ProjectPicker
                projects={workspace.projects}
                project={displayProject}
                disabled={!!desktop.openingSession ||
                  (!desktop.preparing && desktop.connection === 'starting')}
                onselect={selectNewProject}
                oncreate={() => {
                  void createNewProject();
                }}
              />
            {/if}
            {#key desktop}<CommandComposer
                {desktop}
                onsettings={() => {
                  openSettings('models');
                }}
                active={!locationProject &&
                  !settingsVisible &&
                  !pluginsOpen &&
                  sidebarCollection === null}
                onsend={(mode) => {
                  void desktop.guard(async () => {
                    await desktop.send(mode);
                  });
                }}
              />{/key}
            {#if desktop.newChatProject === null && !desktop.openingSession}
              {@render extensionWidgets('belowEditor')}
            {/if}
            <div class="composer-footnote">
              <p class="composer-note">
                Pi 在本地项目中工作，请检查重要改动。{#if desktop.version}<span
                    >Pi {desktop.version}</span
                  >{/if}
              </p>
              <!-- 上下文使用率固定在右下角，与终端 footer 的位置与读数保持一致。 -->
              <ContextUsage {desktop} />
            </div>
          </div>
        </div>
      </ReviewLayout>
    </div>
  </main>
</div>
{#if desktop.builtinRequest}
  {#if desktop.builtinRequest.name !== 'settings'}
    {#key desktop.builtinRequest}
      <BuiltinCommandDialog
        {desktop}
        name={desktop.builtinRequest.name}
        args={desktop.builtinRequest.args}
        onclose={() => {
          desktop.builtinRequest = null;
        }}
      />
    {/key}
  {/if}
{/if}
{#if renameOpen}<Modal
    title="重命名会话"
    onclose={() => {
      renameOpen = false;
    }}
    ><label class="dialog-field"
      >会话名称<input bind:value={renameValue} maxlength="200" /></label
    >
    <footer class="modal-actions">
      <button
        onclick={() => {
          renameOpen = false;
        }}>取消</button
      ><button
        class="primary"
        onclick={() => {
          void desktop.guard(async () => {
            await desktop.rename(renameValue);
            renameOpen = false;
          });
        }}>保存</button
      >
    </footer></Modal
  >{/if}
{#if desktop.pendingSwitch}<Modal
    title={desktop.pendingSwitch.waiting
      ? '等待任务完成'
      : desktop.pendingSwitch.label}
    onclose={() => {
      desktop.pendingSwitch = null;
    }}
    ><p class="dialog-message">
      {desktop.pendingSwitch.waiting
        ? '当前任务完成后会自动切换。你可以取消等待。'
        : '当前任务仍在运行。请选择如何处理后再切换。'}
    </p>
    <footer class="modal-actions">
      <button
        onclick={() => {
          desktop.pendingSwitch = null;
        }}>取消</button
      >{#if !desktop.pendingSwitch.waiting}<button
          onclick={() => desktop.waitToSwitch()}>等待完成后切换</button
        ><button
          class="primary"
          onclick={() => {
            void desktop.guard(() => desktop.stopAndSwitch());
          }}>停止并切换</button
        >{/if}
    </footer></Modal
  >{/if}
{#if full}<Modal
    title="完整正文 · 分块查看"
    wide
    onclose={() => {
      full = null;
    }}
    ><pre class="full-content">{full.text}</pre>
    <footer class="modal-actions">
      <span class="muted">已读取 {Math.ceil(full.next / 1024)} KiB</span><button
        onclick={() => {
          if (full) void showFull(full.message);
        }}>回到开头</button
      ><button
        class="primary"
        disabled={full.done || contentLoading}
        onclick={nextContent}>{full.done ? '已到末尾' : '下一块'}</button
      >
    </footer></Modal
  >{/if}
