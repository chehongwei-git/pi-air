import { describe, expect, it, vi } from 'vitest';
import { Desktop } from './desktop.svelte';
import { bridge } from '../client';
import type { Settings } from '../types';

describe('session model selection', () => {
  function fixture(saved?: Settings) {
    const models = [
      { provider: 'test', id: 'a', name: 'A' },
      { provider: 'test', id: 'b', name: 'B' },
    ];
    let project = 'alpha';
    let sessionFile = 'old';
    let model = models[0];
    let thinkingLevel = 'high';
    let persisted: Settings | undefined;
    const action = vi.fn().mockImplementation(async (_runtime, command) => {
      if (command.type === 'switch_session' || command.type === 'new_session') {
        sessionFile = command.path ?? 'new';
        project = sessionFile.startsWith('beta') ? 'beta' : 'alpha';
        model = models[0];
        thinkingLevel = 'off';
      }
      if (command.type === 'set_model') {
        model = models.find((m) => m.id === command.model)!;
        thinkingLevel = 'off';
      }
      if (command.type === 'set_thinking') thinkingLevel = command.level;
      if (command.type === 'state')
        return { cwd: project, sessionFile, model, thinkingLevel };
      if (command.type === 'thinking_levels')
        return { levels: ['off', 'low', 'high'] };
      if (command.type === 'models') return { models };
      if (command.type === 'commands') return { commands: [] };
      return { cancelled: false };
    });
    const save = vi.fn().mockImplementation(async (settings) => {
      persisted = structuredClone(settings);
    });
    const desktop = new Desktop({ ...bridge, action, save });
    if (saved) desktop.settings = saved;
    desktop.project = project;
    desktop.runtimeId = 'r';
    desktop.connection = 'ready';
    desktop.models = models;
    desktop.snapshot = { cwd: project, sessionFile, model, thinkingLevel };
    vi.spyOn(desktop as any, 'drain').mockResolvedValue(undefined);
    vi.spyOn(desktop, 'refreshHistory').mockResolvedValue();
    vi.spyOn(desktop, 'refreshSessions').mockResolvedValue();
    return { desktop, action, save, persisted: () => persisted };
  }
  it('lets Pi restore the history model and never saves a project preference', async () => {
    const { desktop, save } = fixture();
    await desktop.setModel('test/b');
    await desktop.setThinking('low');
    expect(desktop.snapshot.model?.id).toBe('b');
    expect(desktop.snapshot.thinkingLevel).toBe('low');
    expect(save).not.toHaveBeenCalled();
    await desktop.switchSession('alpha-history');
    expect(desktop.snapshot.model?.id).toBe('a');
    expect(desktop.snapshot.thinkingLevel).toBe('off');
  });

  it('preserves explicit draft choices when the project path is equivalent', async () => {
    const { desktop } = fixture();
    desktop.prepareNewChat(String.raw`C:\Work\App`);
    await desktop.setThinking('low');
    desktop.prepareNewChat('c:/work/app');
    await desktop.setModel('test/b');
    expect(desktop.selectedModel?.id).toBe('b');
    expect(desktop.selectedThinking).toBe('low');
  });
  it('does not send when an explicit model cannot be applied, and retries without recreating the session', async () => {
    const { desktop, action } = fixture();
    desktop.prepareNewChat('alpha');
    await desktop.setModel('test/b');
    await desktop.setThinking('high');
    const original = action.getMockImplementation()!;
    action.mockImplementation(async (...args) => {
      if (args[1].type === 'set_model') throw new Error('unavailable');
      return original(...args);
    });
    desktop.draft = 'hello';
    await expect(desktop.send()).rejects.toThrow('unavailable');
    expect(desktop.draft).toBe('hello');
    expect(
      action.mock.calls.some(([, command]) => command.type === 'prompt'),
    ).toBe(false);
    action.mockImplementation(original);
    await desktop.send();
    expect(
      action.mock.calls.filter(([, command]) => command.type === 'new_session'),
    ).toHaveLength(1);
    expect(desktop.snapshot.model?.id).toBe('b');
    expect(desktop.snapshot.thinkingLevel).toBe('high');
  });
});
