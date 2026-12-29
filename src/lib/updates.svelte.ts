import { invoke } from '@tauri-apps/api/core';
import { errorMessage } from './client';

export interface AvailableUpdate {
  source: string | null;
  name: string;
  installed: string;
  latest: string;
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
    // Pi 本体没有安全的自动写入路径，即使收到旧式更新条目也不发安装请求。
    if (!item.source || this.applying || this.scopes[key]?.checking) return;
    this.applying = true;
    try {
      const message = await invoke<string>('apply_update', {
        project,
        source: item.source,
        latest: item.latest,
      });
      const report = this.scopes[key]?.report;
      if (report)
        report.items = report.items.filter((row) => row.source !== item.source);
      return message;
    } finally {
      this.applying = false;
    }
  }
}

export const UPDATE_INTERVAL = 6 * 60 * 60 * 1000;
