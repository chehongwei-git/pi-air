<script lang="ts">
  import { invoke } from '@tauri-apps/api/core';
  import { errorMessage } from '../client';

  interface Report {
    configured: boolean;
    entry: string | null;
    target: string | null;
    version: string | null;
    resolutionError: string | null;
    inheritedPath: boolean;
    candidateLocations: number;
    nodeFound: boolean;
    npmFound: boolean;
    missingEntryPackages: string[];
    incompletePackages: string[];
    denied: boolean;
    partialScan: boolean;
  }
  let { onsettings }: { onsettings: () => void } = $props();
  let report = $state<Report>();
  let checking = $state(false);
  let error = $state('');
  let copyFeedback = $state('');

  async function detect() {
    if (checking) return;
    checking = true;
    error = '';
    copyFeedback = '';
    try {
      report = await invoke<Report>('diagnose_pi_environment');
    } catch (cause) {
      report = undefined;
      error = errorMessage(cause);
    } finally {
      checking = false;
    }
  }

  async function copy(value: Report) {
    // 仅复制枚举和计数，不复制本机路径、用户名、命令输出或环境变量值。
    const {
      entry,
      target,
      missingEntryPackages,
      incompletePackages,
      ...status
    } = value;
    try {
      await navigator.clipboard.writeText(
        JSON.stringify(
          {
            ...status,
            entryFound: !!entry,
            targetFound: !!target,
            missingEntryPackages: missingEntryPackages.length,
            incompletePackages: incompletePackages.length,
          },
          null,
          2,
        ),
      );
      copyFeedback = '已复制诊断摘要（不含本机路径）。';
    } catch {
      copyFeedback = '无法访问剪贴板，仍可在本页查看诊断。';
    }
  }
</script>

<div class="pi-environment">
  <div class="heading">
    <h3>Pi 环境诊断</h3>
    <button aria-disabled={checking} onclick={detect}>
      {checking ? '正在检测…' : report || error ? '重新检测' : '检测 Pi 环境'}
    </button>
  </div>
  <p>
    Pi Air 只检查 Pi 本体版本，不会替换现有安装。即使终端找不到
    Pi，也可以检查本机安装线索。
  </p>
  {#if error}<p class="error" role="alert">{error}</p>{/if}
  <div role="status">
    {#if checking}
      <p>正在读取本机入口和包清单，不启动 Pi。</p>
    {:else if report}
      {#if report.entry}
        <p>
          桌面已解析到 Pi 入口{report.version
            ? `，声明版本为 ${report.version}`
            : ''}。未执行启动检查。
        </p>
        {#if !report.inheritedPath}<p>
            所选入口不在桌面继承的 PATH 中；终端可能使用不同的环境。
          </p>{/if}
      {:else if report.resolutionError === 'NODE_NOT_FOUND'}
        <p>未找到所需运行时。请检查 Node 路径和版本管理器所选版本。</p>
      {:else if report.configured}
        <p>
          配置的 Pi 路径无法解析。请检查原路径；Pi Air 不会自动选择其他安装。
        </p>
      {:else}
        <p>桌面未找到可解析的 Pi 入口。这不一定代表未安装。</p>
      {/if}
      {#if report.missingEntryPackages.length}<p>
          发现 Pi 包目录，但对应位置未找到常见的终端入口。
        </p>{/if}
      {#if report.incompletePackages.length}<p>
          部分包目录的清单或启动脚本缺失、无效或不可读。
        </p>{/if}
      {#if report.candidateLocations > 1}<p>
          在多个目录找到候选入口。请确认桌面和终端指向同一安装。
        </p>{/if}
      {#if report.denied}<p>部分路径无法读取：系统拒绝访问。</p>{/if}
    {/if}
  </div>
  {#if report && !checking}
    <details>
      <summary>查看诊断详情</summary>
      <p>
        发现候选入口目录：{report.candidateLocations}。{report.partialScan
          ? '候选路径较多，仅扫描前 128 项。'
          : ''}
      </p>
      <p>
        运行时文件：{report.nodeFound ? '已发现' : '未发现'}；npm 入口文件：{report.npmFound
          ? '已发现'
          : '未发现'}。未检查工具是否可运行或是否有写权限。
      </p>
      {#if report.entry}<p>桌面入口：<code>{report.entry}</code></p>{/if}
      {#if report.target && report.target !== report.entry}<p>
          启动脚本：<code>{report.target}</code>
        </p>{/if}
      {#if report.resolutionError}<p>
          解析结果：<code>{report.resolutionError}</code>
        </p>{/if}
      {#each report.missingEntryPackages as path}<p>
          未见入口：<code>{path}</code>
        </p>{/each}
      {#each report.incompletePackages as path}<p>
          包布局异常：<code>{path}</code>
        </p>{/each}
      <button onclick={() => report && void copy(report)}>复制脱敏摘要</button>
      {#if copyFeedback}<p role="status">{copyFeedback}</p>{/if}
    </details>
  {/if}
  <details>
    <summary>手动修复指引</summary>
    <ul>
      <li>
        若刚发生升级中断，先确认原包管理器已退出；不要并行安装或删除目录。
      </li>
      <li>
        终端能启动 Pi 而桌面不能：在 PowerShell 用 <code
          >Get-Command pi -All</code
        >，在 macOS / Linux 用 <code>command -v pi</code> 核对入口，再到连接设置指定原安装路径。
      </li>
      <li>
        已确认原来用 npm 全局安装：在原 Node 环境运行 <code>npm prefix -g</code> 核对前缀。入口或包损坏时，用同一前缀、同一来源修复已知版本；不要盲装
        latest。
      </li>
      <li>
        若由 Pi
        官方安装器、其他包管理器或自定义工具管理，请使用原工具的修复流程。来源不明时不要改动全局目录。
      </li>
    </ul>
    <p>本页无法确认历史安装任务是否仍在运行，也没有旧版备份可自动恢复。</p>
    <button onclick={onsettings}>打开 Pi 连接设置</button>
  </details>
</div>

<style>
  .pi-environment {
    border-top: 1px solid var(--border);
    margin-top: 14px;
    padding-top: 12px;
    font-size: 13px;
    overflow-wrap: anywhere;
  }
  .heading {
    display: flex;
    align-items: center;
    justify-content: space-between;
    flex-wrap: wrap;
    gap: 8px;
  }
  h3 {
    margin: 0;
    font-size: 14px;
  }
  p,
  li {
    color: var(--muted);
    line-height: 1.7;
  }
  p {
    margin: 6px 0;
  }
  li + li {
    margin-top: 4px;
  }
  ul {
    padding-inline-start: 20px;
    margin: 6px 0;
  }
  details {
    margin-top: 10px;
  }
  summary {
    width: fit-content;
    cursor: pointer;
  }
  details button {
    margin-top: 6px;
  }
  button[aria-disabled='true'] {
    opacity: 0.65;
    cursor: wait;
  }
  .error {
    color: var(--error);
  }
</style>
