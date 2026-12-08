<!-- 真实列表与对话面板联合验证，避免仅测试回调。 -->
<script lang="ts">
  import ReviewLayout from '../../src/lib/components/ReviewLayout.svelte';
  import Transcript from '../../src/lib/components/Transcript.svelte';
  import TurnChanges from '../../src/lib/components/TurnChanges.svelte';
  import type { OpenFile } from '../../src/lib/file-links';
  import type { Message, TurnChanges as Turn } from '../../src/lib/types';
  let open:
    ((message: Message, trigger: HTMLButtonElement) => void) | undefined;
  let preview: OpenFile | undefined;
  let turns = $state<Turn[]>([
    {
      id: 'one',
      title: '调整输入布局',
      state: 'done',
      warnings: ['并发编辑可能包含在结果中'],
      files: [
        {
          path: 'src/App.svelte',
          kind: 'modified',
          added: 1,
          removed: 1,
          binary: false,
          contentRef: 'diff',
        },
      ],
    },
  ]);
  function partialRound(empty = false) {
    turns = [
      {
        ...turns[0],
        id: `partial-${turns.length}`,
        warnings: ['2 个路径未比较：超过总内容预算。'],
        files: empty
          ? []
          : [
              turns[0].files[0],
              {
                ...turns[0].files[0],
                path: 'src/large.ts',
                contentRef: 'replacement',
                added: null,
                removed: null,
                diffAccuracy: 'replacement',
              },
            ],
      },
      ...turns,
    ];
  }
  // 测试入口模拟归属无法确认及无法读取正文的宿主结果。
  function uncertainRound() {
    turns = [
      {
        ...turns[0],
        id: 'uncertain',
        captureVersion: 3,
        coverage: 'partial',
        warnings: ['其他工具可能存在未记录修改。'],
        files: [
          turns[0].files[0],
          {
            ...turns[0].files[0],
            path: 'sync_bnct.sh',
            attribution: 'unconfirmed',
            reason: '快照未捕获工具报告的修改',
            contentRef: null,
            added: null,
            removed: null,
          },
        ],
      },
      ...turns,
    ];
  }
  // 测试入口模拟宿主生成新快照，不改变生产组件接口。
  function nextRound() {
    turns = [
      { ...turns[0], id: `round-${turns.length}`, title: '新一轮调整' },
      ...turns,
    ];
  }
</script>

<div
  style="display:flex;flex-direction:column;height:100vh;max-width:1500px;margin:auto"
>
  <ReviewLayout>
    <div style="flex:1;min-height:0;display:flex">
      <Transcript
        messages={[
          {
            id: 'answer',
            role: 'assistant',
            text: '布局已调整，可以检查修改。',
            thinking: '',
            status: 'done',
            contentRef: null,
            name: null,
          },
        ]}
        project="/fixture-project"
        registerChange={(handler) => (open = handler)}
        registerFile={(handler) => (preview = handler)}
        toolViews={{}}
        ontoggletool={() => {}}
        onolder={async () => {}}
        onfull={() => {}}
        onload={async () => {}}
        onvisible={() => {}}
        onerror={() => {}}
        read={async (id) => ({
          text: id.includes('replacement')
            ? '! 完整替换：差异超过精确比较预算，无法精确统计增删行数。\n-1 old\n+1 new'
            : '-1 const value = 1;\n+1 const value = 2;',
          next: 0,
          done: true,
        })}
      />
    </div>
    <div style="padding:16px;max-width:820px;width:100%;margin:auto">
      <TurnChanges
        {turns}
        onretry={() => {}}
        onselect={(message, trigger) => open?.(message, trigger)}
        onpreview={(target, trigger, id) => preview?.(target, trigger, id)}
      />
      <button onclick={uncertainRound}>归属未确认轮次</button>
      <button onclick={nextRound}>生成新轮次</button>
      <button onclick={() => partialRound()}>部分统计轮次</button>
      <button onclick={() => partialRound(true)}>未完整采集轮次</button>
      <textarea aria-label="消息输入" style="width:100%;height:100px"
        >继续调整</textarea
      >
    </div>
  </ReviewLayout>
</div>
