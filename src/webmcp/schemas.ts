// WebMCP 参数校验。模型的输入一律当成不可信数据：未知字段、类型不对、越界都直接拒绝，
// 不做“猜一下用户想干什么”的兼容。

export class ToolInputError extends Error {}

export interface ObjectPatch {
  name?: string;
  x?: number;
  y?: number;
  state?: number;
  height?: number;
  color?: string;
  notes?: string;
}

export function asRecord(value: unknown, label: string): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new ToolInputError(`${label} 必须是对象`);
  }
  return value as Record<string, unknown>;
}

function has(object: Record<string, unknown>, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(object, key);
}

export function requiredString(object: Record<string, unknown>, key: string, max = 200): string {
  if (!has(object, key)) throw new ToolInputError(`缺少 ${key}`);
  return stringValue(object[key], key, max);
}

export function optionalString(object: Record<string, unknown>, key: string, max = 200): string | undefined {
  if (!has(object, key)) return undefined;
  return stringValue(object[key], key, max);
}

function stringValue(value: unknown, key: string, max: number): string {
  if (typeof value !== 'string') throw new ToolInputError(`${key} 必须是字符串`);
  const text = value.trim();
  if (!text) throw new ToolInputError(`${key} 不能为空`);
  if (text.length > max) throw new ToolInputError(`${key} 不能超过 ${max} 个字符`);
  return text;
}

export function requiredInteger(object: Record<string, unknown>, key: string, min = 0): number {
  if (!has(object, key)) throw new ToolInputError(`缺少 ${key}`);
  return integerValue(object[key], key, min);
}

export function optionalInteger(object: Record<string, unknown>, key: string, min = 0, max = Number.MAX_SAFE_INTEGER): number | undefined {
  if (!has(object, key)) return undefined;
  const value = integerValue(object[key], key, min);
  if (value > max) throw new ToolInputError(`${key} 不能大于 ${max}`);
  return value;
}

function integerValue(value: unknown, key: string, min: number): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < min) {
    throw new ToolInputError(`${key} 必须是大于等于 ${min} 的整数`);
  }
  return value;
}

export function parseObjectPatch(value: unknown): ObjectPatch {
  const object = asRecord(value, 'patch');
  const allowed = new Set(['name', 'x', 'y', 'state', 'height', 'color', 'notes']);
  for (const key of Object.keys(object)) {
    if (!allowed.has(key)) throw new ToolInputError(`不支持修改字段 ${key}`);
  }

  const patch: ObjectPatch = {};
  if (has(object, 'name')) patch.name = stringValue(object.name, 'name', 200);
  if (has(object, 'x')) patch.x = integerValue(object.x, 'x', 0);
  if (has(object, 'y')) patch.y = integerValue(object.y, 'y', 0);
  if (has(object, 'state')) patch.state = integerValue(object.state, 'state', 0);
  if (has(object, 'height')) {
    if (typeof object.height !== 'number' || !Number.isFinite(object.height) || object.height < 0 || object.height > 100) {
      throw new ToolInputError('height 必须是 0–100 之间的数字（单位：米）');
    }
    patch.height = object.height;
  }
  if (has(object, 'color')) {
    const color = stringValue(object.color, 'color', 40);
    if (!/^#[0-9a-fA-F]{3,8}$/.test(color)) throw new ToolInputError('color 必须是十六进制颜色，例如 #8b5a2b');
    patch.color = color;
  }
  if (has(object, 'notes')) {
    if (typeof object.notes !== 'string') throw new ToolInputError('notes 必须是字符串');
    if (object.notes.length > 4000) throw new ToolInputError('notes 不能超过 4000 个字符');
    patch.notes = object.notes;
  }

  if (Object.keys(patch).length === 0) throw new ToolInputError('patch 至少要有一个字段');
  return patch;
}

export function optionalMapId(object: Record<string, unknown>): string | undefined {
  return optionalString(object, 'mapId', 200);
}
