<script lang="ts">
  import { onMount, tick } from 'svelte';
  import { bridge, errorMessage, type SessionExportFormat } from '../client';

  let {
    path,
    title,
    busy = $bindable(false),
    onclose,
  }: {
    path: string;
    title: string;
    busy?: boolean;
    onclose: () => void;
  } = $props();

  const headingId = $props.id();
  const hintId = `${headingId}-hint`;
  let format = $state<SessionExportFormat>('html');
  let destination = $state('');
  let form: HTMLFormElement;
  let formatSelect: HTMLSelectElement;
  let done: HTMLButtonElement;
  let savedPath = $state('');
  let error = $state('');

  onMount(() => {
    const basename = path.split(/[\\/]/).at(-1) ?? '';
    destination = basename ? basename.replace(/\.jsonl$/i, '') + '.html' : '';
    formatSelect.focus({ preventScroll: true });
  });

  // 切换格式时保留用户填写的目录与文件名，只替换已知扩展名。
  function changeFormat(next: SessionExportFormat): void {
    format = next;
    error = '';
    if (destination.trim()) {
      destination = `${destination.trim().replace(/\.(?:html?|jsonl)$/i, '')}.${next}`;
    }
  }

  async function save(event: SubmitEvent): Promise<void> {
    event.preventDefault();
    if (busy || !destination.trim() || savedPath) return;
    busy = true;
    error = '';
    try {
      const result = await bridge.exportSession(
        path,
        destination.trim(),
        format,
      );
      const restoreFocus = form.contains(document.activeElement);
      savedPath = result;
      busy = false;
      await tick();
      if (restoreFocus) done.focus({ preventScroll: true });
    } catch (cause) {
      error = errorMessage(cause);
    } finally {
      busy = false;
    }
  }
</script>

<svelte:window
  onkeydown={(event) => {
    if (
      event.key === 'Escape' &&
      !busy &&
      form?.contains(event.target as Node)
    ) {
      event.preventDefault();
      onclose();
    }
  }}
/>

<section class="session-export" aria-labelledby={headingId}>
  <form bind:this={form} onsubmit={save}>
    <div class="export-heading">
      <h2 id={headingId}>导出会话</h2>
      <span {title}>{title}</span>
    </div>
    <div class="export-fields">
      <label>
        导出格式
        <select
          bind:this={formatSelect}
          value={format}
          disabled={busy || !!savedPath}
          onchange={(event) =>
            changeFormat(
              event.currentTarget.value === 'jsonl' ? 'jsonl' : 'html',
            )}
        >
          <option value="html">HTML 网页</option>
          <option value="jsonl">JSONL 原始记录</option>
        </select>
      </label>
      <label>
        文件路径
        <input
          type="text"
          bind:value={destination}
          aria-describedby={hintId}
          readonly={busy || !!savedPath}
          spellcheck={false}
        />
      </label>
    </div>
    <p id={hintId} class="export-hint">
      填写文件名可保存到下载目录（目录不可用时保存到用户主目录），也可以指定完整路径。
    </p>
    {#if error}
      <p class="export-error" role="alert">{error}</p>
    {/if}
    {#if savedPath}
      <p class="export-result" role="status">已导出到 {savedPath}</p>
    {/if}
    <div class="export-actions">
      <button type="button" bind:this={done} disabled={busy} onclick={onclose}>
        {savedPath ? '完成' : '取消'}
      </button>
      {#if !savedPath}
        <button
          type="submit"
          class="primary"
          aria-disabled={busy || !destination.trim()}
          >{busy ? '正在导出…' : '导出'}</button
        >
      {/if}
    </div>
  </form>
</section>

<style>
  .session-export {
    flex: 0 0 auto;
    max-height: 55dvh;
    overflow: auto;
    padding: 14px clamp(16px, 3vw, 24px);
    border-bottom: 1px solid var(--border);
    background: var(--surface);
  }
  form {
    max-width: 820px;
    margin-inline: auto;
    display: grid;
    grid-template-columns: minmax(0, 1fr);
    gap: 8px;
    font-size: 13px;
  }
  .export-heading {
    display: flex;
    align-items: baseline;
    gap: 12px;
  }
  h2 {
    flex-shrink: 0;
    margin: 0;
    font-size: 15px;
  }
  .export-heading span {
    overflow: hidden;
    white-space: nowrap;
    text-overflow: ellipsis;
    color: var(--muted);
  }
  .export-fields {
    display: flex;
    align-items: end;
    flex-wrap: wrap;
    gap: 8px;
  }
  .export-fields label:last-child {
    flex: 1 1 240px;
    min-width: 0;
  }
  label {
    min-width: 0;
    display: grid;
    gap: 4px;
  }
  input {
    min-width: 0;
    width: 100%;
  }
  p {
    margin: 0;
    overflow-wrap: anywhere;
  }
  .export-hint {
    color: var(--muted);
  }
  .export-error {
    color: var(--error);
  }
  .export-actions {
    display: flex;
    justify-content: flex-end;
    flex-wrap: wrap;
    gap: 8px;
  }
  button[aria-disabled='true'] {
    opacity: 0.65;
    cursor: default;
  }
</style>
