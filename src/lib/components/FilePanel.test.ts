import '@testing-library/jest-dom/vitest';
import { cleanup, fireEvent, render, waitFor } from '@testing-library/svelte';
import { afterEach, expect, it, vi } from 'vitest';
import FilePanel from './FilePanel.svelte';
const { invoke } = vi.hoisted(() => ({ invoke: vi.fn() }));
vi.mock('@tauri-apps/api/core', () => ({ invoke, Channel: class {} }));
afterEach(() => {
  cleanup();
  vi.resetAllMocks();
});
it('项目外就地授权，预览与系统打开均携带所属项目', async () => {
  invoke
    .mockResolvedValueOnce({
      path: '/outside/report.pdf',
      kind: 'approval',
      size: 0,
      canOpen: false,
    })
    .mockResolvedValueOnce({
      path: '/outside/report.pdf',
      kind: 'other',
      size: 42,
      canOpen: true,
    })
    .mockResolvedValueOnce(undefined);
  const close = vi.fn();
  const view = render(FilePanel, {
    props: {
      project: '/project',
      target: { path: '../outside/report.pdf' },
      onclose: close,
    },
  });
  await fireEvent.click(
    await view.findByRole('button', { name: '允许本次访问' }),
  );
  await fireEvent.click(
    await view.findByRole('button', { name: '使用系统默认应用打开' }),
  );
  expect(invoke).toHaveBeenLastCalledWith('open_message_file', {
    project: '/project',
    path: '../outside/report.pdf',
    approved: true,
  });
  await fireEvent.keyDown(view.getByRole('complementary'), { key: 'Escape' });
  expect(close).toHaveBeenCalledOnce();
});
it('切换文件后忽略迟到结果，读取失败保留路径并可重试', async () => {
  let resolve!: (value: unknown) => void;
  invoke
    .mockImplementationOnce(
      () =>
        new Promise((done) => {
          resolve = done;
        }),
    )
    .mockRejectedValueOnce({ message: '文件不存在' });
  const view = render(FilePanel, {
    props: {
      project: '/project',
      target: { path: 'old.txt' },
      onclose: vi.fn(),
    },
  });
  await view.rerender({ target: { path: 'new.txt' } });
  await view.findByRole('alert');
  resolve({
    path: '/project/old.txt',
    kind: 'text',
    text: '不能串文件',
    size: 20,
    canOpen: true,
  });
  await waitFor(() => expect(view.queryByText('不能串文件')).toBeNull());
  expect(view.getByRole('alert')).toHaveTextContent('文件不存在');
  invoke.mockResolvedValueOnce({
    path: '/project/new.txt',
    kind: 'text',
    text: '新内容',
    size: 9,
    canOpen: true,
  });
  await fireEvent.click(view.getByRole('button', { name: '重试读取' }));
  await view.findByText('新内容');
});
it('打开所在目录仅对文件显示，进行中禁用并防止重复触发，失败就地反馈', async () => {
  let resolveReveal!: () => void;
  invoke
    .mockResolvedValueOnce({
      path: '/project/run.sh',
      kind: 'text',
      text: 'echo hi',
      size: 8,
      canOpen: false,
    })
    .mockImplementationOnce(
      () =>
        new Promise<void>((done) => {
          resolveReveal = done;
        }),
    )
    .mockRejectedValueOnce({ message: '无法打开所在目录：文件管理器不可用' });
  const view = render(FilePanel, {
    props: {
      project: '/project',
      target: { path: 'run.sh' },
      onclose: vi.fn(),
    },
  });
  // 脚本不受系统打开白名单限制，但可打开所在目录。
  expect(
    view.queryByRole('button', { name: '使用系统默认应用打开' }),
  ).toBeNull();
  const reveal = await view.findByRole('button', { name: '打开所在目录' });
  await fireEvent.click(reveal);
  const busy = view.getByRole('button', { name: '正在打开…' });
  expect(busy).toBeDisabled();
  await fireEvent.click(busy);
  expect(invoke).toHaveBeenCalledTimes(2);
  resolveReveal();
  await waitFor(() =>
    expect(
      view.getByRole('button', { name: '打开所在目录' }),
    ).not.toBeDisabled(),
  );
  await fireEvent.click(view.getByRole('button', { name: '打开所在目录' }));
  await view.findByRole('alert');
  expect(view.getByRole('alert')).toHaveTextContent(
    '无法打开所在目录：文件管理器不可用',
  );
  expect(view.getByText('echo hi')).toBeVisible();
  expect(invoke).toHaveBeenLastCalledWith('reveal_message_file', {
    project: '/project',
    path: 'run.sh',
    approved: false,
  });
});
it('目录预览已有在文件管理器中打开，不重复提供打开所在目录', async () => {
  invoke.mockResolvedValueOnce({
    path: '/project/docs',
    kind: 'directory',
    size: 0,
    canOpen: true,
  });
  const view = render(FilePanel, {
    props: {
      project: '/project',
      target: { path: 'docs' },
      onclose: vi.fn(),
    },
  });
  await view.findByRole('button', { name: '在文件管理器中打开' });
  expect(view.queryByRole('button', { name: '打开所在目录' })).toBeNull();
});
