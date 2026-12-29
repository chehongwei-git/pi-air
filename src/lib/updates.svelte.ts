import { invoke } from '@tauri-apps/api/core';
import { errorMessage } from './client';

export interface AvailableUpdate {
  source: string | null;
  name: string;
  installed: string;
  latest: string;
  managed?: boolean;
}
interface UpdateReport {
  items: AvailableUpdate[];
  warnings: string[];
}
interface UpdateCheck {
  report?: UpdateReport;
  checking: boolean;
  error?: string;
}

export class Updates {
  readonly scopes = $state<Record<string, UpdateCheck>>({});
  applying = $state(false);
  // 页面可离开；受管任务只锁安装操作，反馈随应用状态保留。
  managedApplying = $state(false);
  managedSlow = $state(false);
  managedMessage = $state('');
  managedError = $state('');

  // 保留上次发现的更新，临时断网时不把提示误清为「已是最新」。
  async check(project: string | null = null) {
    const key = project ?? '';
    if (this.scopes[key]?.checking || this.applying) return;
    const report = this.scopes[key]?.report;
    this.scopes[key] = { report, checking: true };
    try {
      const next = await invoke<UpdateReport>('check_updates', { project });
      this.scopes[key] = { report: next, checking: false };
    } catch (error) {
      this.scopes[key] = {
        report,
        checking: false,
        error: errorMessage(error),
      };
    }
  }

  async apply(project: string | null, item: AvailableUpdate) {
    const key = project ?? '';
    // 受管本体走独立契约；不允许插件 IPC 回落到旧自升级路径。
    if (
      (!item.source && (project || !item.managed)) ||
      this.applying ||
      this.scopes[key]?.checking
    )
      return;
    this.applying = true;
    this.managedApplying = !item.source;
    if (this.managedApplying) {
      this.managedMessage = '';
      this.managedError = '';
    }
    const timer = this.managedApplying
      ? setTimeout(() => {
          this.managedSlow = true;
        }, 30_000)
      : undefined;
    try {
      const message = item.source
        ? await invoke<string>('apply_update', {
            project,
            source: item.source,
            latest: item.latest,
          })
        : await invoke<string>('apply_managed_pi_update', {
            installed: item.installed,
            latest: item.latest,
          });
      const report = this.scopes[key]?.report;
      if (report)
        report.items = report.items.filter((row) => row.source !== item.source);
      if (this.managedApplying) this.managedMessage = message;
      return message;
    } catch (cause) {
      if (this.managedApplying) this.managedError = errorMessage(cause);
      throw cause;
    } finally {
      clearTimeout(timer);
      this.managedSlow = false;
      this.managedApplying = false;
      this.applying = false;
    }
  }
}

export const UPDATE_INTERVAL = 6 * 60 * 60 * 1000;
