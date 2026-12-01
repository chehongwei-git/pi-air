<!-- Plan 正文可能来自工具参数，也可能由新版托管草稿插件放在工具结果中。 -->
<script lang="ts">
  import { tick } from 'svelte';
  import MessageView from './MessageView.svelte';
  import ToolMessage from './ToolMessage.svelte';
  import type { ContentPage, Message } from '../types';

  let {
    message,
    read,
    onerror,
    toolViews,
    ontoggletool,
  }: {
    message: Message;
    read: (id: string, offset: number) => Promise<ContentPage>;
    onerror: (message: string) => void;
    toolViews: Record<string, Record<string, boolean>>;
    ontoggletool: (id: string, section: string) => void;
  } = $props();
  let plan = $state('');
  let error = $state('');
  let loading = $state(false);
  let retry = $state(0);
  let argsRef = $derived(message.tool?.argsRef);
  let resultRef = $derived(message.contentRef);
  let body = $derived<Message>({
    ...message,
    role: 'assistant',
    text: plan,
    thinking: '',
    contentRef: null,
    truncated: false,
    images: [],
    status: 'done',
    tool: null,
  });

  // 串行读取完整分页，并在会话切换或卸载后丢弃迟到结果。
  $effect(() => {
    const id = argsRef;
    const outputId = resultRef;
    retry;
    let alive = true;
    plan = '';
    error = '';
    loading = !!(id || outputId);
    if (!id && !outputId)
      error = '未找到计划正文，可展开工具详情查看原始结果。';
    else
      void (async () => {
        const readAll = async (contentId: string): Promise<string> => {
          let text = '';
          let offset = 0;
          while (alive) {
            const page = await read(contentId, offset);
            if (!alive) throw new Error('计划读取已取消');
            text += page.text;
            if (page.done) return text;
            if (page.next <= offset) throw new Error('计划读取未前进');
            offset = page.next;
            await tick();
          }
          throw new Error('计划读取已取消');
        };
        const findPlan = (value: unknown): string | undefined => {
          if (typeof value === 'string') return value.trim() || undefined;
          if (!value || typeof value !== 'object') return undefined;
          const object = value as Record<string, unknown>;
          for (const key of ['plan', 'content', 'text', 'body']) {
            const candidate = object[key];
            if (typeof candidate === 'string' && candidate.trim())
              return candidate;
          }
          for (const candidate of Object.values(object)) {
            const found = findPlan(candidate);
            if (found) return found;
          }
          return undefined;
        };
        const hasPayload = (value: unknown): boolean => {
          if (typeof value === 'string') return !!value.trim();
          if (Array.isArray(value)) return value.some(hasPayload);
          if (!value || typeof value !== 'object') return false;
          return Object.values(value).some(hasPayload);
        };
        try {
          let content: string | undefined;
          let args: unknown;
          if (id) {
            args = JSON.parse(await readAll(id));
            content = findPlan(args);
          }
          // 新版插件以 plan_mode_complete({}) 完成托管草稿，计划正文随工具结果返回。
          if (!content && outputId) {
            const output = await readAll(outputId);
            content = output.replace(/^\*\*Proposed Plan\*\*\s*/i, '').trim();
          }
          if (!alive) return;
          // 空参数不能冒充计划；只有未知但非空结构才显示 JSON 以便诊断。
          const fallback = hasPayload(args)
            ? JSON.stringify(args, null, 2)
            : undefined;
          if (!content && !fallback)
            throw new Error('工具调用参数与结果中均未包含有效的计划正文');
          plan = content ?? `\`\`\`json\n${fallback}\n\`\`\``;
        } catch (cause) {
          if (alive) error = `无法读取计划：${String(cause)}`;
        } finally {
          if (alive) loading = false;
        }
      })();
    return () => {
      alive = false;
    };
  });
</script>

<section aria-label="最终计划">
  <div class="summary-label">
    {message.status === 'error'
      ? '计划提交失败'
      : message.status === 'running'
        ? '正在提交计划'
        : '最终计划'}
  </div>
  {#if loading}<p class="tool-load-status" role="status">正在读取计划…</p>{/if}
  {#if error}
    <p class="tool-load-error" role="alert">{error}</p>
    {#if argsRef || resultRef}<button
        class="text-button"
        onclick={() => retry++}>重试读取计划</button
      >{/if}
  {/if}
  {#if plan}
    <MessageView
      message={body}
      {read}
      {onerror}
      {toolViews}
      {ontoggletool}
      onfull={() => {}}
      onload={async () => {}}
    />
  {/if}
  <!-- 保留原始执行状态和错误，不把参数中的方案误报为已成功提交。 -->
  <ToolMessage {message} {read} views={toolViews} ontoggle={ontoggletool} />
</section>
