<!-- 扩展交互统一呈现在对话底部，独立 ID 与计时器保证响应不会污染下一个请求。 -->
<script lang="ts">
  import { onMount } from 'svelte';
  import { terminalText } from '../terminal-text';
  import { errorMessage } from '../client';
  import { shouldSubmitOnEnter } from '../editor-keys';
  import type { ExtensionRequest } from '../types';
  /** value/confirmed/cancelled 与 Pi extension_ui_response 字段一一对应。 */
  let {
    request,
    onrespond,
    local = false,
  }: {
    request: Omit<ExtensionRequest, 'type' | 'id'>;
    local?: boolean;
    onrespond: (value: {
      value?: string;
      confirmed?: boolean;
      cancelled?: boolean;
    }) => void | Promise<void>;
  } = $props();
  let value = $state(initialValue());
  let completed = $state(false);
  const canSubmit = $derived(!completed && (!local || !!value.trim()));
  function submitValue() {
    if (canSubmit) void respond({ value });
  }
  function submitKey(event: KeyboardEvent) {
    if (!shouldSubmitOnEnter(event)) return;
    event.preventDefault();
    submitValue();
  }
  let region: HTMLElement;
  let failure = $state('');
  let expanded = $state(true);
  let toggle = $state<HTMLButtonElement>();
  /** 收起隐藏区域前将焦点交回入口，避免键盘焦点遗失。 */
  function collapse(event: KeyboardEvent): void {
    if (event.key !== 'Escape') return;
    event.stopPropagation();
    if (local) {
      if (!event.isComposing) void respond({ cancelled: true });
      return;
    }
    expanded = false;
    toggle?.focus({ preventScroll: true });
  }
  /** keyed 交互区每个 request 只拍摄一次初值，避免输入被外部通知重置。 */
  function initialValue(): string {
    return request.prefill ?? request.defaultValue ?? '';
  }
  /** 组件卸载清除 timeout，提交/超时竞态最多消费一次。 */
  async function respond(response: {
    value?: string;
    confirmed?: boolean;
    cancelled?: boolean;
  }): Promise<void> {
    if (completed) return;
    completed = true;
    failure = '';
    try {
      await onrespond(response);
    } catch (error) {
      failure = errorMessage(error);
      completed = false;
    }
  }
  /** 只在用户进入选项后接管方向键，避免打断正文和草稿。 */
  function navigateOptions(event: KeyboardEvent): void {
    if (
      ![
        'ArrowLeft',
        'ArrowRight',
        'ArrowUp',
        'ArrowDown',
        'Home',
        'End',
      ].includes(event.key)
    )
      return;
    const options = [
      ...(event.currentTarget as HTMLElement).querySelectorAll('button'),
    ];
    const index = options.indexOf(event.target as HTMLButtonElement);
    if (index < 0) return;
    event.preventDefault();
    const step = ['ArrowUp', 'ArrowLeft'].includes(event.key) ? -1 : 1;
    const next =
      event.key === 'Home'
        ? 0
        : event.key === 'End'
          ? options.length - 1
          : (index + step + options.length) % options.length;
    options[next]?.focus();
  }
  onMount(() => {
    if (local)
      region
        .querySelector<HTMLElement>('textarea, .option-list button')
        ?.focus({ preventScroll: true });
    if (request.timeout === undefined) return;
    const timer = setTimeout(
      () => respond({ cancelled: true }),
      request.timeout,
    );
    return () => clearTimeout(timer);
  });
</script>

{#snippet content()}
  {#if request.message}
    {#if request.method === 'select'}<details class="choice-description">
        <summary>查看说明</summary>
        <p class="dialog-message">{request.message}</p>
      </details>
    {:else}<p class="dialog-message">{request.message}</p>{/if}
  {/if}
  <!-- svelte-ignore a11y_no_static_element_interactions (按键从原生按钮冒泡) -->
  {#if request.method === 'select'}<div
      class="option-list"
      onkeydown={navigateOptions}
    >
      {#each request.options ?? [] as option}<button
          disabled={completed}
          onclick={() => respond({ value: option })}
          >{terminalText(option)}</button
        >{/each}
    </div>
  {:else if request.method === 'confirm'}<footer class="modal-actions">
      <button onclick={() => respond({ confirmed: false })}>拒绝</button><button
        class="primary"
        onclick={() => respond({ confirmed: true })}>确认</button
      >
    </footer>
  {:else}<label class="dialog-field"
      ><span class="sr-only">输入内容</span
      >{#if request.method === 'editor'}<textarea
          bind:value
          rows="8"
          onkeydown={submitKey}></textarea>{:else}<input
          bind:value
          placeholder={request.placeholder}
          onkeydown={submitKey}
        />{/if}</label
    >
    <footer class="modal-actions">
      <button class="primary" disabled={!canSubmit} onclick={submitValue}
        >提交</button
      >
    </footer>{/if}
{/snippet}

<!-- svelte-ignore a11y_no_noninteractive_element_interactions (Escape 从行内控件冒泡) -->
<section
  bind:this={region}
  onkeydown={local ? collapse : undefined}
  class="inline-choice"
  class:selection={request.method === 'select'}
  aria-label={request.title ?? 'Pi 需要你的输入'}
>
  <header>
    <strong>{request.title ?? 'Pi 需要你的输入'}</strong>
    <div class="choice-actions">
      {#if !local}<button
          bind:this={toggle}
          class="text-button"
          aria-expanded={expanded}
          onclick={() => {
            expanded = !expanded;
          }}>{expanded ? '收起操作' : '展开操作（待选择）'}</button
        >{/if}
      <button
        class="text-button"
        disabled={completed}
        onclick={() => respond({ cancelled: true })}>取消</button
      >
    </div>
  </header>
  {#if failure}<p role="alert">
      {local ? '命令未提交' : '响应未送达'}：{failure}。输入已保留，可再次提交。
    </p>{/if}
  <!-- svelte-ignore a11y_no_static_element_interactions (仅处理子控件冒泡的 Escape，不新增焦点节点。) -->
  <div
    class="choice-content"
    hidden={!expanded}
    onkeydown={local ? undefined : collapse}
  >
    {@render content()}
  </div>
</section>

<style>
  .inline-choice {
    border: 1px solid var(--border);
    border-radius: 12px;
    padding: 8px 10px;
    margin-bottom: 8px;
  }
  /* 标题与取消入口常驻；长选项只占有限高度，给方案正文保留空间。 */
  .choice-content {
    max-height: 22dvh;
    overflow-y: auto;
    overscroll-behavior: contain;
  }
  .choice-content[hidden] {
    display: none;
  }
  .selection .option-list {
    display: flex;
    flex-wrap: wrap;
    gap: 6px;
  }
  .selection .option-list button {
    min-height: 32px;
    max-width: 100%;
    overflow-wrap: anywhere;
  }
  .choice-actions {
    display: flex;
    flex-shrink: 0;
    align-items: center;
    gap: 8px;
  }
  .choice-actions button {
    min-height: 28px;
    font-size: 12px;
  }
  .choice-description {
    margin-bottom: 6px;
    font-size: 13px;
  }
  .choice-description summary {
    cursor: pointer;
  }
  header {
    display: flex;
    align-items: center;
    justify-content: space-between;
    flex-wrap: wrap;
    gap: 6px 12px;
    margin-bottom: 8px;
  }
  strong {
    min-width: 0;
    overflow-wrap: anywhere;
    font-size: 13px;
  }
</style>
