// WebMCP 注册入口。只在主持端、支持 document.modelContext 的浏览器里启用。
// 工具是“页面级”的：刷新就没了，重新加载时再注册，不需要自己清理。

import { isPlayerEntry } from '../core/deployment';
import { executeToolDefinition, tools } from './tools';
import type { ModelContextLike, ModelContextTool, ToolDefinition, ToolResult } from './types';

export interface InstallResult {
  supported: boolean;
  reason?: string;
  registered: string[];
  errors: string[];
}

interface InstalledWebMCP {
  context: ModelContextLike;
  controller: AbortController;
  tools: string[];
  errors: string[];
}

const GLOBAL_KEY = '__tsWebMCP';

type WebMCPWindow = Window & { [GLOBAL_KEY]?: InstalledWebMCP };

function getModelContext(): ModelContextLike | null {
  const doc = document as Document & { modelContext?: ModelContextLike };
  const nav = navigator as Navigator & { modelContext?: ModelContextLike };
  const context = doc.modelContext ?? nav.modelContext;
  return context && typeof context.registerTool === 'function' ? context : null;
}

function toModelContextTool(definition: ToolDefinition): ModelContextTool {
  return {
    name: definition.name,
    title: definition.title,
    description: definition.description,
    ...(definition.inputSchema ? { inputSchema: definition.inputSchema } : {}),
    annotations: definition.annotations,
    execute: (input, options): ToolResult => executeToolDefinition(definition, input, options?.signal),
  };
}

/**
 * 注册最小工具集。调用两次会复用已经注册的那一套，避免重名被浏览器拒绝。
 */
export async function installWebMCP(): Promise<InstallResult> {
  if (isPlayerEntry()) {
    return { supported: false, reason: 'player-entry', registered: [], errors: [] };
  }
  if (window.isSecureContext === false) {
    return { supported: false, reason: 'not-secure-context', registered: [], errors: [] };
  }

  const context = getModelContext();
  if (!context) {
    return { supported: false, reason: 'model-context-unavailable', registered: [], errors: [] };
  }

  const instance = (window as WebMCPWindow)[GLOBAL_KEY];
  if (instance) {
    return { supported: true, registered: instance.tools, errors: instance.errors };
  }

  const controller = new AbortController();
  const pending = tools.map((definition) =>
    context
      .registerTool(toModelContextTool(definition), { signal: controller.signal })
      .then(() => ({ name: definition.name, error: null as string | null }))
      .catch((error: unknown) => ({
        name: definition.name,
        error: error instanceof Error ? error.message : String(error),
      })),
  );

  // 告诉浏览器 Agent：工具还在注册，等这些 Promise 落地再读取。
  context.waitForToolsUntil?.(Promise.all(pending));

  const results = await Promise.all(pending);
  const registered = results.filter((r) => !r.error).map((r) => r.name);
  const errors = results.filter((r) => r.error).map((r) => `${r.name}: ${r.error}`);

  (window as WebMCPWindow)[GLOBAL_KEY] = { context, controller, tools: registered, errors };

  console.info(
    `[webmcp] ${registered.length}/${tools.length} 个工具已注册`,
    registered,
    errors.length ? errors : '',
  );

  return { supported: true, registered, errors };
}

/** 手动注销，方便开发时验证工具集合。 */
export function uninstallWebMCP(): void {
  const instance = (window as WebMCPWindow)[GLOBAL_KEY];
  if (!instance) return;
  instance.controller.abort();
  delete (window as WebMCPWindow)[GLOBAL_KEY];
  console.info('[webmcp] 工具已注销');
}
