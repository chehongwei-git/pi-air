import { describe, expect, it, vi } from 'vitest';
import { Desktop } from './desktop.svelte';
import { bridge } from '../client';
import type { Model } from '../types';

const gpt: Model = { provider: 'openai', id: 'gpt', name: 'GPT' };
const deepseek: Model = { provider: 'proxy', id: 'deepseek', name: 'DeepSeek' };

/**
 * 模拟 Pi 的真实行为：新建/切换空会话时按全局默认模型与强度启动，
 * set_model 会把强度重置为 off，正是「发送后模型跳变」的来源。
 */
function fixture() {
  const models = [gpt, deepseek];
  let project = 'alpha';
  let sessionFile = 'alpha.jsonl';
  let model: Model = deepseek;
  let thinkingLevel = 'max';
  let created = 0;
  const prompts: string[] = [];
  const action = vi.fn().mockImplementation(async (_runtime, command) => {
    if (command.type === 'new_project_session') {
      project = command.project;
      sessionFile = `${project}-${++created}.jsonl`;
      model = gpt;
      thinkingLevel = 'high';
    }
    if (command.type === 'new_session') {
      sessionFile = `${project}-${++created}.jsonl`;
      model = gpt;
      thinkingLevel = 'high';
    }
    if (command.type === 'switch_session') {
      sessionFile = command.path;
      project = command.path.startsWith('beta') ? 'beta' : 'alpha';
    }
    if (command.type === 'set_model') {
      model = models.find((item) => item.id === command.model)!;
      thinkingLevel = 'off';
    }
    if (command.type === 'set_thinking') thinkingLevel = command.level;
    if (command.type === 'prompt') prompts.push(model.id);
    if (command.type === 'state')
      return { cwd: project, sessionFile, model, thinkingLevel };
    if (command.type === 'models') return { models };
    if (command.type === 'thinking_levels')
      return { levels: ['off', 'low', 'high', 'max'] };
    if (command.type === 'history')
      return { messages: [], before: 0, hasMore: false };
    return { cancelled: false };
  });
  const desktop = new Desktop({
    ...bridge,
    action,
    save: vi.fn().mockResolvedValue(undefined),
  });
  desktop.connection = 'ready';
  desktop.runtimeId = 'r';
  desktop.project = project;
  desktop.models = models;
  desktop.levels = ['off', 'low', 'high', 'max'];
  desktop.snapshot = { cwd: project, sessionFile, model, thinkingLevel };
  vi.spyOn(desktop as any, 'drain').mockResolvedValue(undefined);
  vi.spyOn(desktop, 'refreshHistory').mockResolvedValue();
  vi.spyOn(desktop, 'refreshSessions').mockResolvedValue();
  return { desktop, action, prompts };
}

describe('Pi defaults on new sessions', () => {
  it.each(['alpha', 'beta'])(
    'uses the Pi default for the first prompt in %s',
    async (project) => {
      const { desktop, action, prompts } = fixture();
      desktop.prepareNewChat(project);
      expect(desktop.selectedModel).toBeUndefined();
      desktop.draft = '你好';
      await desktop.send();
      expect(prompts).toEqual(['gpt']);
      expect(desktop.snapshot.thinkingLevel).toBe('high');
      expect(
        action.mock.calls.some(([, command]) => command.type === 'set_model'),
      ).toBe(false);
    },
  );

  it('uses the Pi default when creating a session without a draft page', async () => {
    const { desktop } = fixture();
    await desktop.newSession();
    expect(desktop.snapshot.model?.id).toBe('gpt');
    expect(desktop.snapshot.thinkingLevel).toBe('high');
  });

  it('falls back to the Pi default when the catalog is not ready', async () => {
    const { desktop, action, prompts } = fixture();
    desktop.models = [];
    desktop.prepareNewChat('beta');
    desktop.draft = '你好';
    await desktop.send();
    expect(prompts).toEqual(['gpt']);
    expect(
      action.mock.calls.some(([, command]) => command.type === 'set_model'),
    ).toBe(false);
  });

  it('retains an explicit draft selection when applying it fails and retries without recreating the session', async () => {
    const { desktop, action, prompts } = fixture();
    desktop.prepareNewChat('beta');
    await desktop.setModel('proxy/deepseek');
    desktop.draft = '你好';
    const original = action.getMockImplementation()!;
    action.mockImplementation(async (...args) => {
      if (args[1].type === 'set_model') throw new Error('unavailable');
      return original(...args);
    });
    await expect(desktop.send()).rejects.toThrow('unavailable');
    expect(prompts).toEqual([]);
    expect(desktop.draft).toBe('你好');
    expect(
      action.mock.calls.filter(
        ([, command]) => command.type === 'new_project_session',
      ),
    ).toHaveLength(1);
    action.mockImplementation(original);
    await desktop.send();
    expect(prompts).toEqual(['deepseek']);
    expect(
      action.mock.calls.filter(
        ([, command]) => command.type === 'new_project_session',
      ),
    ).toHaveLength(1);
  });
});
