/** 桌面专用桥接：由现有 Pi 进程加载，仅使用公开扩展 API，不启动服务或运行时。 */
export const bridgeCommands = {
  reload: 'pi-desktop-reload-v1',
  models: 'pi-desktop-models-v1',
  navigate: 'pi-desktop-navigate-v1',
  thinking: 'pi-desktop-thinking-v1',
  model: 'pi-desktop-model-v1',
};

// 请求格式由能力元数据或上游明确反馈决定，不依赖具体型号与版本。
function usesAdaptiveThinking(model) {
  return (
    model?.api === 'anthropic-messages' &&
    model.compat?.forceAdaptiveThinking === true
  );
}

export default function desktopBridge(pi) {
  let pendingModel;
  const retryStatusKey = 'pi-desktop-sse-retry-v1';
  let retryAttempt = 0;
  let recovery;
  let generation = 0;
  let cancelWait;
  let retryStatusActive = false;
  const setRetryStatus = (ctx, status) => {
    if (status || retryStatusActive) {
      ctx.ui.setStatus(retryStatusKey, status);
      retryStatusActive = Boolean(status);
    }
  };
  const isMalformedSse = (message) =>
    message?.role === 'assistant' &&
    message.stopReason === 'error' &&
    typeof message.errorMessage === 'string' &&
    /\bmalformed server-sent event JSON\b/i.test(message.errorMessage);
  const resetRetry = (_event, ctx) => {
    generation++;
    cancelWait?.();
    cancelWait = undefined;
    recovery = undefined;
    retryAttempt = 0;
    setRetryStatus(ctx, undefined);
  };
  // turn_end 仍持有可取消的 turn signal；错误是硬退出，真正继续须留到 settle 边界。
  pi.on('turn_end', async (event, ctx) => {
    recovery = undefined;
    if (!isMalformedSse(event.message) || event.outcome !== 'error') {
      resetRetry(event, ctx);
      return;
    }
    if (
      event.continue ||
      event.context.pendingMessages.length ||
      ctx.hasPendingMessages() ||
      !ctx.signal ||
      ctx.signal.aborted ||
      retryAttempt >= 3
    )
      return;
    const current = generation;
    const signal = ctx.signal;
    const attempt = ++retryAttempt;
    const delayMs = 2000 * 2 ** (attempt - 1);
    setRetryStatus(ctx, JSON.stringify({ attempt, maxAttempts: 3, delayMs }));
    const ready = await new Promise((resolve) => {
      const finish = (ready) => {
        clearTimeout(timer);
        signal.removeEventListener('abort', abort);
        cancelWait = undefined;
        resolve(ready);
      };
      const abort = () => finish(false);
      const timer = setTimeout(() => finish(true), delayMs);
      cancelWait = abort;
      signal.addEventListener('abort', abort, { once: true });
      if (signal.aborted) abort();
    });
    if (generation !== current) return;
    setRetryStatus(ctx, undefined);
    if (!ready || signal.aborted) return;
    // 原始失败留在历史；只从后续模型投影中省略，不重发用户消息或已完成的工具。
    recovery = event.messageEntryId;
    return {
      entries: [
        ...event.entries,
        {
          type: 'context_edit',
          targetId: event.messageEntryId,
          replacement: null,
        },
      ],
    };
  });
  pi.on('agent_before_settle', (event, ctx) => {
    if (!recovery) return;
    recovery = undefined;
    if (
      event.outcome !== 'error' ||
      event.continue ||
      event.context.pendingMessages.length ||
      ctx.hasPendingMessages() ||
      !event.context.canContinue
    )
      return;
    return { continue: true };
  });
  pi.on('before_agent_start', resetRetry);
  pi.on('turn_start', () => {
    // 原生恢复或队列已启动新请求时，旧边界不得再补一次继续。
    recovery = undefined;
  });
  pi.on('agent_settled', resetRetry);
  pi.on('session_shutdown', resetRetry);
  // model_select 在 Pi 更新模型后同步恢复强度，下一次请求不会读取半套配置。
  function applyPendingThinking(model) {
    if (
      !pendingModel ||
      model.provider !== pendingModel.provider ||
      model.id !== pendingModel.model
    )
      return;
    const level = pendingModel.thinking;
    if (
      level &&
      (level === 'off' || model.thinkingLevelMap?.[level] !== null)
    ) {
      model.reasoning = level !== 'off';
      pi.setThinkingLevel(level);
    }
  }
  // 仅在当前扩展生命周期缓存；按端点隔离，模型刷新后仍可复用，重载后重新识别。
  const learnedFormats = new Map();
  const automaticModels = new WeakSet();
  const modelKey = (model) =>
    JSON.stringify([model.provider, model.baseUrl, model.id]);
  // Pi 要求扩展等级显式映射；仅补缺省值，保留服务商映射和显式禁用。
  function defaultMappings(model, registry) {
    // 自定义供应商同名模型复用官方目录能力，用户无需判断新旧请求格式。
    // 兼容 anthropic/ 前缀与点号版本；不替换模型 ID 或用户的供应商端点。
    if (model.api === 'anthropic-messages') {
      const id = model.id
        .replace(/^anthropic\//, '')
        .replace(/(\d)\.(\d)/g, '$1-$2');
      const builtin = registry?.find('anthropic', id);
      if (model.compat?.forceAdaptiveThinking === undefined)
        automaticModels.add(model);
      const format =
        learnedFormats.get(modelKey(model)) ??
        builtin?.compat?.forceAdaptiveThinking;
      if (
        model.compat?.forceAdaptiveThinking === undefined &&
        typeof format === 'boolean'
      ) {
        model.compat = { ...model.compat, forceAdaptiveThinking: format };
      }
      if (builtin?.thinkingLevelMap) {
        model.thinkingLevelMap = {
          ...builtin.thinkingLevelMap,
          ...model.thinkingLevelMap,
        };
      }
    }
    // 格式与强度分别处理，未识别模型沿用 Pi 的默认序列化路径。
    model.thinkingLevelMap = {
      // xhigh 并非所有 Anthropic 模型均支持，原生支持的模型可显式映射覆盖。
      xhigh: model.api === 'anthropic-messages' ? 'high' : 'xhigh',
      max: 'max',
      ...model.thinkingLevelMap,
    };
  }
  // 能力反映当前强度；只修改会话正在使用的模型，不重选模型或重置等级。
  const syncReasoning = (_event, ctx) => {
    if (ctx.model) {
      defaultMappings(ctx.model, ctx.modelRegistry);
      applyPendingThinking(ctx.model);
      ctx.model.reasoning = pi.getThinkingLevel() !== 'off';
    }
  };
  pi.on('session_start', async (event, ctx) => {
    syncReasoning(event, ctx);
    // RPC 只读可用模型快照；冷启动须等待认证目录收敛，不能等首次生成才补齐。
    // 仅刷新本地配置，不发现远端模型、不重选当前模型或修改会话强度。
    const result = await ctx.modelRegistry.refresh({ allowNetwork: false });
    const error = ctx.modelRegistry.getError();
    if (error) throw new Error(`模型目录加载失败：${error}`);
    if (result?.aborted) throw new Error('模型目录加载已取消。');
    if (result?.errors?.size)
      throw new Error('部分服务商的模型目录加载失败，请检查配置后重试。');
  });
  pi.on('model_select', syncReasoning);
  pi.on('thinking_level_select', syncReasoning);
  pi.on('before_agent_start', syncReasoning);
  pi.on('message_end', (event, ctx) => {
    const model = ctx.model;
    const message = event.message;
    if (isMalformedSse(message) && retryAttempt >= 3) {
      return {
        message: {
          ...message,
          errorMessage: `${message.errorMessage}\n已自动重试 3 次，响应读取仍失败。`,
        },
      };
    }
    if (
      model?.api !== 'anthropic-messages' ||
      !automaticModels.has(model) ||
      message?.role !== 'assistant' ||
      message.stopReason !== 'error' ||
      typeof message.errorMessage !== 'string'
    )
      return;
    // 只识别明确的格式校验错误，认证、限流、网络等故障不能触发能力猜测。
    const error = message.errorMessage;
    const adaptive =
      /requires? adaptive thinking|thinking[.]type\s*(?:=|must be|:)\s*["']?adaptive/i.test(
        error,
      )
        ? true
        : /requires? (?:budget[- ]based|enabled) thinking|adaptive thinking (?:is )?not supported/i.test(
              error,
            )
          ? false
          : undefined;
    if (
      adaptive === undefined ||
      model.compat?.forceAdaptiveThinking === adaptive
    )
      return;
    learnedFormats.set(modelKey(model), adaptive);
    model.compat = { ...model.compat, forceAdaptiveThinking: adaptive };
    // 不在事件回调中重发任务；保留原始错误，让用户控制重试时机。
    return {
      message: {
        ...message,
        errorMessage: `${error}\n已识别此服务端要求 ${adaptive ? 'adaptive / effort' : 'enabled / budget_tokens'} 格式，请重试；本会话后续请求将自动适配。`,
      },
    };
  });
  pi.on('before_provider_request', (event, ctx) => {
    // adaptive 接口的 off 省略 thinking，兼容拒绝 disabled 的上游。
    // 省略后由上游决定默认行为，不能保证上游完全停止内部推理。
    if (
      usesAdaptiveThinking(ctx.model) &&
      event.payload?.thinking?.type === 'disabled'
    ) {
      const { thinking, ...payload } = event.payload;
      return payload;
    }
  });
  pi.registerCommand(bridgeCommands.model, {
    description: 'Desktop bridge v1: apply model and thinking together',
    handler: async (args, ctx) => {
      const selection = JSON.parse(args);
      if (
        selection.thinking != null &&
        !['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'].includes(
          selection.thinking,
        )
      )
        throw new Error('无效思考强度。');
      const model = ctx.modelRegistry.find(selection.provider, selection.model);
      if (!model) throw new Error('所选模型已不可用，请重新选择模型。');
      if (pendingModel) throw new Error('模型切换正在进行，请稍后再试。');
      pendingModel = {
        ...selection,
        thinking: selection.thinking ?? pi.getThinkingLevel(),
      };
      try {
        defaultMappings(model, ctx.modelRegistry);
        if (!(await pi.setModel(model)))
          throw new Error('当前模型认证不可用，请重新配置或选择模型。');
        // 支持未派发 model_select 的兼容实现，仍以 Pi 实际等级为准。
        applyPendingThinking(model);
        model.reasoning = pi.getThinkingLevel() !== 'off';
      } finally {
        pendingModel = undefined;
      }
    },
  });
  pi.registerCommand(bridgeCommands.thinking, {
    description: 'Desktop bridge v1: apply thinking capability and level',
    handler: async (args, ctx) => {
      // 已发出的请求保留原参数，后续模型请求读取新的会话强度。
      const { level } = JSON.parse(args);
      const model = ctx.model;
      if (model) defaultMappings(model, ctx.modelRegistry);
      const levels = [
        'off',
        'minimal',
        'low',
        'medium',
        'high',
        'xhigh',
        'max',
      ];
      if (
        !model ||
        !levels.includes(level) ||
        (level !== 'off' && model.thinkingLevelMap?.[level] === null)
      ) {
        throw new Error('当前模型不支持所选思考强度。');
      }
      const previousLevel = pi.getThinkingLevel();
      const previousReasoning = model.reasoning;
      try {
        // 先启用能力，避免 Pi 将指定强度收缩为 off；off 始终作为关闭入口保留。
        model.reasoning = level !== 'off';
        pi.setThinkingLevel(level);
        if (pi.getThinkingLevel() !== level)
          throw new Error('Pi 未应用所选思考强度。');
      } catch (error) {
        model.reasoning = true;
        pi.setThinkingLevel(previousLevel);
        model.reasoning = previousReasoning;
        throw error;
      }
    },
  });
  // 只由宿主校验项目归属后调用；Pi 自己维护 session manager 和历史持久化。
  pi.registerCommand('pi-desktop-relocate-v1', {
    description: 'Desktop bridge v1: resume a relocated project session',
    handler: async (args, ctx) => {
      if (!ctx.isIdle()) throw new Error('请等待当前任务完成后切换目录。');
      const input = JSON.parse(args);
      if (typeof input.path !== 'string' || typeof input.cwd !== 'string')
        throw new Error('无效项目关联。');
      const result = await ctx.switchSession(input.path, {
        cwdOverride: input.cwd,
      });
      if (result.cancelled) throw new Error('扩展取消了会话恢复。');
    },
  });
  pi.registerCommand(bridgeCommands.navigate, {
    description: 'Desktop bridge v1: navigate the active session tree',
    handler: async (args, ctx) => {
      if (!ctx.isIdle()) throw new Error('请等待当前任务完成后切换分支。');
      const input = JSON.parse(args);
      if (typeof input.entryId !== 'string' || !input.entryId)
        throw new Error('无效树节点。');
      const beforeUser = input.beforeUser === true;
      const target = beforeUser && ctx.sessionManager.getEntry(input.entryId);
      if (beforeUser) {
        if (target?.type !== 'message' || target.message.role !== 'user')
          throw new Error('原用户消息已变化，请重新编辑。');
        // Pi 对当前叶节点导航会直接返回。追加不进入模型上下文的标记，
        // 让仅有用户消息或回复失败的会话也能退到该消息之前。
        if (ctx.sessionManager.getLeafId() === target.id)
          pi.appendEntry('pi-desktop-edit-checkpoint');
      }
      const result = await ctx.navigateTree(input.entryId, {
        summarize: !beforeUser && input.summarize === true,
      });
      if (result.cancelled) throw new Error('树导航已被 Pi 扩展取消。');
      if (target && ctx.sessionManager.getLeafId() !== target.parentId)
        throw new Error('重发位置已变化，请重新打开会话后编辑。');
    },
  });
  pi.registerCommand(bridgeCommands.reload, {
    description: 'Desktop bridge v1: reload session resources',
    handler: async (_args, ctx) => {
      if (!ctx.isIdle()) throw new Error('请等待当前任务完成后重载。');
      await ctx.reload();
      // 此处旧上下文已失效；模型刷新由桌面通过新命令上下文单独调用。
    },
  });
  pi.registerCommand(bridgeCommands.models, {
    description: 'Desktop bridge v1: refresh local model configuration',
    handler: async (_args, ctx) => {
      if (!ctx.isIdle()) throw new Error('请等待当前任务完成后刷新模型。');
      const current = ctx.model;
      const thinking = pi.getThinkingLevel();
      const result = await ctx.modelRegistry.refresh({ allowNetwork: false });
      const configError = ctx.modelRegistry.getError();
      if (configError) throw new Error(`模型配置加载失败：${configError}`);
      if (result?.aborted) throw new Error('模型刷新已取消。');
      if (result?.errors?.size) {
        throw new Error(
          '模型配置已读取，但部分提供商刷新失败，请检查提供商配置。',
        );
      }
      if (current) {
        const model = ctx.modelRegistry.find(current.provider, current.id);
        if (!model)
          throw new Error('模型列表已刷新，当前模型已被删除，请重新选择模型。');
        defaultMappings(model, ctx.modelRegistry);
        pendingModel = { provider: model.provider, model: model.id, thinking };
        try {
          if (!(await pi.setModel(model))) {
            throw new Error(
              '模型列表已刷新，但当前模型认证不可用，请重新配置或选择模型。',
            );
          }
          applyPendingThinking(model);
        } finally {
          pendingModel = undefined;
        }
      }
    },
  });
}
