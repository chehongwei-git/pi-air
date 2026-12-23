import { describe, expect, it, vi } from 'vitest';
import {
  copyText,
  fullText,
  localTextParts,
  textPreview,
  textRanges,
} from './text-presentation';
import type { DraftPart } from './draft-parts';

describe('text presentation', () => {
  const parts: DraftPart[] = [
    { kind: 'text', text: '前' },
    { kind: 'paste', id: 'paste', text: '😀\r\n后' },
    { kind: 'text', text: '结尾' },
  ];
  it('only sends ranges while cards remain, with UTF-16 offsets and exact original text', () => {
    const text = parts.map((p) => p.text).join('');
    expect(textRanges(parts, text)).toEqual([
      { kind: 'text', id: 'text-0', start: 0, end: 1 },
      { kind: 'paste', id: 'paste', start: 1, end: 6 },
      { kind: 'text', id: 'text-2', start: 6, end: 8 },
    ]);
    expect(
      localTextParts(parts, text)
        ?.map((p) => p.text)
        .join(''),
    ).toBe(text);
    expect(textRanges([{ kind: 'text', text }], text)).toBeUndefined();
    expect(textRanges(parts, 'changed')).toBeUndefined();
    expect(textPreview('😀'.repeat(500))).toBe('😀'.repeat(360));
    expect(textPreview('a\r\n'.repeat(12))).toBe(Array(6).fill('a').join('\n'));
  });
  it('copies only the user request when a skill wrapper is present, including paged request parts', async () => {
    const source = {
      role: 'user',
      text: '<skill name="demo" location="/skills/SKILL.md">\n规则\n</skill>\n\n请整理',
      truncated: true,
      contentRef: 'raw',
      textParts: [
        {
          kind: 'skill' as const,
          id: 'skill',
          text: '',
          chars: 100,
          contentRef: 'raw',
          truncated: true,
          skill: {
            name: 'demo',
            location: '/skills/SKILL.md',
            text: '',
            contentRef: 'instructions',
            truncated: true,
          },
        },
        {
          kind: 'text' as const,
          id: 'skill-request',
          text: '请整理',
          chars: 3,
          contentRef: 'request',
          truncated: true,
        },
      ],
    };
    const read = vi.fn(async (id: string, offset: number) => ({
      text: id === 'request' ? (offset ? '文档' : '请整理') : '不应读取',
      next: offset ? 6 : 3,
      done: !!offset,
    }));
    expect(await copyText(source, read)).toBe('请整理文档');
    expect(read.mock.calls.every(([id]) => id === 'request')).toBe(true);
    // 只有技能包装没有任务时复制空字符串，而不是复制技能说明或回退为普通正文。
    expect(
      await copyText(
        {
          role: 'user',
          text: '<skill name="demo" location="/skills/SKILL.md">\n规则\n</skill>',
          truncated: false,
          contentRef: null,
          textParts: [source.textParts[0]],
        },
        read,
      ),
    ).toBe('');
    // 任务读取失败必须报错，不能把截断预览当成全文复制。
    await expect(
      copyText(source, async () => {
        throw new Error('读取失败');
      }),
    ).rejects.toThrow('读取失败');
  });
  it('copies the full paged source and rejects partial, stale and nonadvancing reads', async () => {
    const source = { text: 'preview', truncated: true, contentRef: 'ref' };
    expect(
      await fullText(source, async (_, offset) => ({
        text: offset ? '末尾' : '原文',
        next: offset ? 4 : 2,
        done: !!offset,
      })),
    ).toBe('原文末尾');
    await expect(
      fullText(source, async () => ({ text: 'x', next: 0, done: false })),
    ).rejects.toThrow('未前进');
    await expect(
      fullText({ ...source, contentRef: null }, async () => {
        throw Error('unused');
      }),
    ).rejects.toThrow('暂不可用');
    await expect(
      fullText(
        source,
        async () => ({ text: 'x', next: 1, done: true }),
        () => false,
      ),
    ).rejects.toThrow('取消');
  });
});
