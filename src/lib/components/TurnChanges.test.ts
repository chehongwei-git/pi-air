/** 验证轮次导航与文件选择，不依赖宿主或在线模型。 */
import '@testing-library/jest-dom/vitest';
import { render, fireEvent, screen, cleanup } from '@testing-library/svelte';
import { afterEach, describe, it, expect, vi } from 'vitest';
afterEach(cleanup);
import TurnChanges from './TurnChanges.svelte';
import type { TurnChanges as Turn } from '../types';
const turns: Turn[] = [
  {
    id: 'new',
    title: '修改布局',
    state: 'done',
    warnings: [],
    files: [
      {
        path: 'src/App.svelte',
        kind: 'modified',
        added: 2,
        removed: 1,
        binary: false,
        contentRef: 'diff-new',
      },
    ],
  },
  {
    id: 'old',
    title: '添加文件',
    state: 'stopped',
    warnings: [],
    files: [
      {
        path: 'old.ts',
        kind: 'added',
        added: 3,
        removed: 0,
        binary: false,
        contentRef: 'diff-old',
      },
    ],
  },
];
describe('轮次变更', () => {
  it('follows a new round but preserves history during same-round refresh', async () => {
    const view = render(TurnChanges, {
      turns,
      expandedInitially: true,
      onselect: vi.fn(),
      onretry: vi.fn(),
    });
    await fireEvent.click(screen.getByLabelText('选择变更轮次'));
    await fireEvent.click(screen.getByRole('button', { name: /前 1 轮/ }));
    await fireEvent.click(screen.getByRole('button', { name: /old.ts/ }));
    await view.rerender({ turns: structuredClone(turns) });
    expect(screen.getByRole('button', { name: /old.ts/ })).toHaveAttribute(
      'aria-pressed',
      'true',
    );
    await view.rerender({
      turns: [
        {
          ...turns[0],
          id: 'latest',
          files: [{ ...turns[0].files[0], path: 'latest.ts' }],
        },
        ...turns,
      ],
    });
    expect(screen.queryByText('old.ts')).toBeNull();
    expect(screen.getByLabelText('选择变更轮次')).toHaveTextContent('最近一轮');
    expect(screen.getByRole('button', { name: /latest.ts/ })).toHaveAttribute(
      'aria-pressed',
      'false',
    );
    expect(screen.getByRole('button', { name: /^变更/ })).toHaveAttribute(
      'aria-expanded',
      'true',
    );
  });

  it('shows only known counts and distinguishes an incomplete empty result', async () => {
    const partial: Turn = {
      ...turns[0],
      warnings: ['2 个路径未比较：超过总内容预算。'],
      files: [
        ...turns[0].files,
        {
          ...turns[0].files[0],
          path: 'large.ts',
          added: null,
          removed: null,
          diffAccuracy: 'replacement',
        },
        {
          ...turns[0].files[0],
          path: 'image.png',
          added: null,
          removed: null,
          binary: true,
        },
      ],
    };
    const view = render(TurnChanges, {
      turns: [partial],
      expandedInitially: true,
      onselect: vi.fn(),
      onretry: vi.fn(),
    });
    expect(screen.getByLabelText('已精确统计部分')).toHaveTextContent('+2−1');
    expect(screen.getByRole('button', { name: /large.ts/ })).toHaveTextContent(
      '无法精确统计',
    );
    expect(screen.getByRole('button', { name: /image.png/ })).toHaveTextContent(
      '二进制',
    );
    expect(screen.queryByText('+0')).toBeNull();
    expect(screen.getByRole('status')).toHaveTextContent('部分统计');
    await view.rerender({ turns: [{ ...partial, files: [] }] });
    expect(
      screen.getByText('部分文件未比较，无法确认本轮是否还有其他变更。'),
    ).toBeTruthy();
    expect(screen.queryByText('本轮没有检测到可展示的文件变更。')).toBeNull();
    await view.rerender({ turns: [{ ...partial, warnings: [], files: [] }] });
    expect(screen.getByText('本轮没有检测到可展示的文件变更。')).toBeTruthy();
  });

  it('previews uncertain targets as current files and omits them from diff totals', async () => {
    const onselect = vi.fn();
    const onpreview = vi.fn();
    render(TurnChanges, {
      turns: [
        {
          ...turns[0],
          captureVersion: 3,
          coverage: 'partial',
          warnings: ['其他工具可能存在未记录修改。'],
          files: [
            turns[0].files[0],
            {
              ...turns[0].files[0],
              path: 'conflict.ts',
              attribution: 'unconfirmed',
              reason: '其他会话涉及同一文件，修改归属未确认',
              contentRef: null,
            },
          ],
        },
      ],
      expandedInitially: true,
      onselect,
      onpreview,
      onretry: vi.fn(),
    });
    const target = screen.getByRole('button', { name: /conflict.ts/ });
    expect(target).toBeEnabled();
    expect(target).toHaveTextContent('归属未确认');
    expect(screen.getByLabelText('已精确统计部分')).toHaveTextContent('+2−1');
    await fireEvent.click(target);
    expect(onselect).not.toHaveBeenCalled();
    expect(onpreview).toHaveBeenCalledWith(
      { path: 'conflict.ts' },
      target,
      expect.stringMatching(/^turn:/),
    );
    await fireEvent.click(screen.getByLabelText('采集范围与说明'));
    expect(
      screen.getByText('conflict.ts：其他会话涉及同一文件，修改归属未确认'),
    ).toBeVisible();
  });

  it('uses structured coverage for empty results even without warning keywords', () => {
    render(TurnChanges, {
      turns: [
        {
          ...turns[0],
          captureVersion: 3,
          coverage: 'partial',
          files: [],
          warnings: [],
        },
      ],
      expandedInitially: true,
      onselect: vi.fn(),
      onretry: vi.fn(),
    });
    expect(
      screen.getByText('部分文件未比较，无法确认本轮是否还有其他变更。'),
    ).toBeVisible();
  });

  it('defaults collapsed and opens merged file differences', async () => {
    const onselect = vi.fn();
    render(TurnChanges, { turns, onselect, onretry: vi.fn() });
    expect(screen.queryByText('App.svelte')).toBeNull();
    await fireEvent.click(screen.getByRole('button', { name: /^变更/ }));
    await fireEvent.click(screen.getByRole('button', { name: /App.svelte/ }));
    expect(onselect.mock.calls[0][0].tool.diffRef).toBe('diff-new');
    await fireEvent.click(screen.getByLabelText('选择变更轮次'));
    await fireEvent.click(screen.getByRole('button', { name: /前 1 轮/ }));
    expect(screen.getByText('任务已停止，以下为已保存的修改')).toBeTruthy();
    await fireEvent.click(screen.getByRole('button', { name: /old.ts/ }));
    expect(onselect.mock.calls[1][0].tool.diffRef).toBe('diff-old');
    await fireEvent.keyDown(screen.getByRole('region', { name: '变更文件' }), {
      key: 'Escape',
    });
    expect(screen.queryByText('old.ts')).toBeNull();
  });
});
