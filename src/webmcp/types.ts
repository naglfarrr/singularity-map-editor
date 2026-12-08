// WebMCP 的最小类型定义。浏览器规范还在演进，这里只描述本页实际用到的部分，
// 不去扩展全局 Document/Navigator，避免和以后 TS 自带的类型冲突。

export interface JsonSchema {
  type?: string;
  description?: string;
  properties?: Record<string, JsonSchema>;
  required?: string[];
  items?: JsonSchema;
  enum?: unknown[];
  additionalProperties?: boolean | JsonSchema;
  [key: string]: unknown;
}

export interface ToolAnnotations {
  readOnlyHint?: boolean;
  untrustedContentHint?: boolean;
  consequentialHint?: boolean;
  debugging?: boolean;
}

export interface ModelContextTool {
  name: string;
  title?: string;
  description: string;
  inputSchema?: JsonSchema;
  outputSchema?: JsonSchema;
  execute: (
    input: Record<string, unknown>,
    options?: { signal?: AbortSignal },
  ) => unknown;
  annotations?: ToolAnnotations;
}

export interface ModelContextLike {
  registerTool: (
    tool: ModelContextTool,
    options?: { signal?: AbortSignal; exposedTo?: string[] },
  ) => Promise<void>;
  waitForToolsUntil?: (promise: Promise<unknown>) => void;
  getTools?: (options?: unknown) => Promise<unknown>;
  executeTool?: (
    tool: unknown,
    input: Record<string, unknown>,
    options?: unknown,
  ) => Promise<string>;
}

/** 工具统一返回这个形状；错误也走正常返回值，Agent 更容易继续下一步。 */
export type ToolResult = { ok: boolean; [key: string]: unknown };

export interface ToolFailure extends ToolResult {
  ok: false;
  error: { code: string; message: string };
}

export interface ToolDefinition {
  name: string;
  title: string;
  description: string;
  inputSchema?: JsonSchema;
  annotations?: ToolAnnotations;
  run: (input: Record<string, unknown>, signal?: AbortSignal) => ToolResult;
}
