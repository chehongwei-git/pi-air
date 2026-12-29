<script lang="ts">
  import { onMount, tick } from 'svelte';
  import { errorMessage } from '../client';
  import PiEnvironment from './PiEnvironment.svelte';
  import type { AvailableUpdate, Updates } from '../updates.svelte';

  let {
    updates,
    project,
    scopeLabel,
    blocked,
    catalogBusy,
    onapply,
    onsettings,
  }: {
    updates: Updates;
    project: string;
    scopeLabel: string;
    blocked: boolean;
    catalogBusy: boolean;
    onapply: () => void;
    onsettings: () => void;
  } = $props();
  const check = $derived(updates.scopes[project]);
  const disabled = $derived(
    catalogBusy || updates.applying || !!check?.checking,
  );
  let selected = $state<AvailableUpdate>();
  let status = $state('');
  let failure = $state('');
  let checkButton: HTMLButtonElement;
  let cancelButton = $state<HTMLButtonElement>();
  let trigger: HTMLButtonElement;

  onMount(() => {
    if (!check) void updates.check(project || null);
  });

  async function select(item: AvailableUpdate, button: HTMLButtonElement) {
    selected = item;
    trigger = button;
    await tick();
    cancelButton?.focus();
  }
  async function cancel() {
    selected = undefined;
    await tick();
    if (trigger?.isConnected) trigger.focus();
    else checkButton?.focus();
  }
  async function apply(item: AvailableUpdate) {
    if (!item.source || disabled || blocked) return;
    onapply();
    status = '正在更新…';
    failure = '';
    try {
      status = (await updates.apply(project || null, item)) ?? '';
    } catch (error) {
      status = '';
      failure = errorMessage(error);
    } finally {
      selected = undefined;
      await tick();
      checkButton?.focus();
    }
  }
</script>

<section aria-label="更新检查">
  <div class="panel-heading">
    <h2>更新 <small>{scopeLabel}</small></h2>
    <button
      bind:this={checkButton}
      disabled={disabled || !!selected}
      onclick={() => {
        status = '';
        failure = '';
        void updates.check(project || null);
      }}>检查更新</button
    >
  </div>
  {#if check?.checking}<p role="status">正在检查版本…</p>{/if}
  {#if check?.error}<p class="error" role="alert">{check.error}</p>{/if}
  {#if check?.report?.warnings.length}
    <p role="status">部分检查未完成。{check.report.warnings.join('。')}</p>
  {/if}
  {#if check?.report?.items.length}
    <ul>
      {#each check.report.items as item (item.source)}
        <li>
          <div class="update-row">
            <div>
              <strong>{item.name}</strong>
              <p>{item.installed} → {item.latest}</p>
            </div>
            {#if item.source}
              <button
                disabled={disabled || blocked || !!selected}
                aria-label={'更新 ' + item.name}
                onclick={(event) => select(item, event.currentTarget)}
                >更新</button
              >
            {:else}
              <small>由原安装工具管理</small>
            {/if}
          </div>
          {#if selected?.source === item.source && selected}
            <div class="confirmation">
              <p>
                {item.name} 将从 {item.installed} 更新到 {item.latest} 或更新版本。插件将在重新连接
                Pi 后生效。
              </p>
              <div class="actions">
                <button
                  bind:this={cancelButton}
                  disabled={updates.applying}
                  onclick={cancel}>取消</button
                >
                <button
                  class="primary"
                  disabled={disabled || blocked}
                  onclick={() => apply(item)}>确认更新</button
                >
              </div>
            </div>
          {/if}
        </li>
      {/each}
    </ul>
    {#if blocked && check.report.items.some((item) => item.source)}<p>
        请在会话空闲时更新插件。
      </p>{/if}
  {:else if check?.report && !check.report.warnings.length && !check.error && !check.checking && !status}
    <p role="status">未发现可检测的更新。</p>
  {/if}
  {#if status}<p role="status">{status}</p>{/if}
  {#if failure}<p class="error" role="alert">{failure}</p>{/if}
  <p>可在此更新使用 npm 标签的插件。Git 插件可在扩展列表中手动更新。</p>
  {#if !project}<PiEnvironment {onsettings} />{/if}
</section>

<style>
  section {
    background: var(--surface);
    border: 1px solid var(--border);
    border-radius: 9px;
    margin-bottom: 24px;
    padding: 14px 16px;
  }
  h2 {
    font-size: 15px;
    margin: 0;
    overflow-wrap: anywhere;
  }
  small {
    color: var(--muted);
    font-size: 12px;
    font-weight: 400;
    margin-left: 6px;
  }
  p {
    color: var(--muted);
    font-size: 13px;
    line-height: 1.7;
    margin: 6px 0 0;
    overflow-wrap: anywhere;
  }
  .error {
    color: var(--error);
  }
  ul {
    list-style: none;
    padding: 0;
    margin: 8px 0;
  }
  li {
    padding: 10px 0;
    border-top: 1px solid var(--border);
  }
  .panel-heading,
  .update-row,
  .confirmation,
  .actions {
    display: flex;
    align-items: center;
    gap: 10px;
  }
  .panel-heading,
  .update-row,
  .confirmation {
    justify-content: space-between;
  }
  .update-row strong {
    font-size: 13px;
    overflow-wrap: anywhere;
  }
  .update-row p {
    margin: 2px 0 0;
  }
  .confirmation {
    align-items: flex-start;
    flex-wrap: wrap;
    padding-top: 8px;
  }
  button {
    font-size: 13px;
    flex-shrink: 0;
  }
</style>
