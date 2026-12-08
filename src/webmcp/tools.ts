import { isPlayerEntry } from '../core/deployment';
import { canEditMap, getUI, getWorld, projectContext, update, worldContext } from '../core/store';
import type { GameMap, MapObject, World } from '../core/types';
import { findMap } from '../runtime/actions';
import { objectStateError } from '../scene/architecture';
import { revisionOf } from './revisions';
import {
  asRecord,
  optionalInteger,
  optionalMapId,
  parseObjectPatch,
  requiredInteger,
  requiredString,
  ToolInputError,
} from './schemas';
import type { ToolDefinition, ToolFailure, ToolResult } from './types';

export function fail(code: string, message: string): ToolFailure {
  return { ok: false, error: { code, message } };
}

function activeMap(world: World): GameMap | undefined {
  return findMap(world, getUI().mapId) ?? world.maps[0];
}

function findObject(world: World, mapId: string, objectId: string): { map: GameMap; object: MapObject } | null {
  const map = findMap(world, mapId);
  const object = map?.objects.find((o) => o.id === objectId);
  return map && object ? { map, object } : null;
}

function objectSummary(mapId: string, object: MapObject): Record<string, unknown> {
  return {
    id: object.id,
    kind: object.kind,
    name: object.name,
    x: object.x,
    y: object.y,
    w: object.w,
    h: object.h,
    anchor: object.anchor ?? null,
    height: object.height,
    color: object.color,
    icon: object.icon,
    states: object.states,
    state: object.state,
    stateName: object.states[object.state] ?? '',
    enabled: object.enabled !== false,
    hidden: object.hidden,
    blocksWhen: object.blocksWhen ?? [],
    physical: object.physical ?? null,
    geometry: object.geometry ?? null,
    opening: object.opening ?? null,
    notes: object.notes,
    // 注意：这里不返回 lock.code 和 secrets，避免把密档默认塞进 Agent 上下文。
    rev: revisionOf(mapId, object),
  };
}

function mapSummary(map: GameMap, objectLimit: number): Record<string, unknown> {
  const objects = map.objects.slice(0, objectLimit).map((o) => ({
    id: o.id,
    kind: o.kind,
    name: o.name,
    x: o.x,
    y: o.y,
    w: o.w,
    h: o.h,
    state: o.state,
    stateName: o.states[o.state] ?? '',
    enabled: o.enabled !== false,
  }));
  return {
    id: map.id,
    name: map.name,
    layer: map.layer,
    floor: map.floor,
    width: map.width,
    height: map.height,
    cellCm: map.cellCm ?? 75,
    roomCount: map.rooms.length,
    rooms: map.rooms.map((r) => ({ id: r.id, name: r.name, tags: r.tags, activeLayoutId: r.activeLayoutId ?? null })),
    objectTotal: map.objects.length,
    objects,
    objectsTruncated: map.objects.length > objects.length,
    tokenCount: map.tokens.length,
    tokens: map.tokens.map((t) => ({ id: t.id, name: t.name, x: t.x, y: t.y, pcId: t.pcId ?? null })),
  };
}

function writeBlocked(): ToolFailure | null {
  if (isPlayerEntry()) return fail('forbidden', '玩家端不能编辑地图');
  const ui = getUI();
  // 以 sandbox 为准：ui.trial 是界面状态，世界上下文更可靠。
  if (ui.trial || worldContext().endsWith(':trial')) return fail('trial_mode', '试玩中不能修改地图，请先结束试玩');
  if (!canEditMap(ui)) return fail('read_only_mode', `当前模式（${ui.mode}）不能编辑地图，请切到编辑模式或解锁`);
  return null;
}

export const tools: ToolDefinition[] = [
  {
    name: 'editor.get_state',
    title: '读取编辑器状态',
    description: '返回当前世界、模式、活动地图、选区和是否能编辑。编辑前先用它确认上下文。',
    annotations: { readOnlyHint: true, untrustedContentHint: true },
    run: (): ToolResult => {
      const world = getWorld();
      const ui = getUI();
      const map = activeMap(world);
      return {
        ok: true,
        appVersion: __APP_VERSION__,
        world: { name: world.name, session: world.session, mapCount: world.maps.length, partySize: world.party.length },
        mode: ui.mode,
        canEditMap: canEditMap(ui),
        trial: !!ui.trial,
        activeMap: map ? { id: map.id, name: map.name, layer: map.layer, floor: map.floor, width: map.width, height: map.height } : null,
        selection: ui.selection,
        flowId: ui.flowId,
        playerMapId: world.playerMapId,
      };
    },
  },
  {
    name: 'map.list',
    title: '列出地图',
    description: '列出工程里的全部地图，只返回 id、名称、楼层、尺寸和数量，适合先找目标地图。',
    annotations: { readOnlyHint: true },
    run: (): ToolResult => {
      const world = getWorld();
      return {
        ok: true,
        maps: world.maps.map((m) => ({
          id: m.id,
          name: m.name,
          layer: m.layer,
          floor: m.floor,
          width: m.width,
          height: m.height,
          objectCount: m.objects.length,
          tokenCount: m.tokens.length,
          roomCount: m.rooms.length,
        })),
      };
    },
  },
  {
    name: 'map.get_summary',
    title: '读取地图摘要',
    description: '读取一张地图的尺寸、房间、物件摘要和棋子位置。不传 mapId 时读取当前活动地图；objectLimit 默认 60，最多 200。',
    inputSchema: {
      type: 'object',
      properties: {
        mapId: { type: 'string', description: '地图 id；不传则用当前活动地图' },
        objectLimit: { type: 'integer', minimum: 1, maximum: 200, description: '最多返回多少个物件摘要，默认 60' },
      },
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, untrustedContentHint: true },
    run: (input): ToolResult => {
      const world = getWorld();
      const mapId = optionalMapId(input);
      const map = mapId ? findMap(world, mapId) : activeMap(world);
      if (!map) return fail('not_found', mapId ? `找不到地图 ${mapId}` : '当前没有地图');
      const objectLimit = optionalInteger(input, 'objectLimit', 1, 200) ?? 60;
      return { ok: true, map: mapSummary(map, objectLimit) };
    },
  },
  {
    name: 'object.get',
    title: '读取物件',
    description: '按 id 读取一件物件的完整编辑字段，并返回 rev。修改前必须先读 rev。',
    inputSchema: {
      type: 'object',
      properties: {
        mapId: { type: 'string' },
        objectId: { type: 'string' },
      },
      required: ['mapId', 'objectId'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, untrustedContentHint: true },
    run: (input): ToolResult => {
      const mapId = requiredString(input, 'mapId');
      const objectId = requiredString(input, 'objectId');
      const found = findObject(getWorld(), mapId, objectId);
      if (!found) return fail('not_found', `找不到地图 ${mapId} 里的物件 ${objectId}`);
      return { ok: true, object: objectSummary(mapId, found.object) };
    },
  },
  {
    name: 'object.update',
    title: '修改物件',
    description: '按 id 修改物件名称、位置、状态、高度、颜色或备注。必须带读取时拿到的 expectedRev；rev 不一致会拒绝，避免覆盖主持人的新改动。一次调用只占一步撤销。',
    inputSchema: {
      type: 'object',
      properties: {
        mapId: { type: 'string' },
        objectId: { type: 'string' },
        expectedRev: { type: 'integer', minimum: 0 },
        patch: {
          type: 'object',
          properties: {
            name: { type: 'string', maxLength: 200 },
            x: { type: 'integer', minimum: 0 },
            y: { type: 'integer', minimum: 0 },
            state: { type: 'integer', minimum: 0 },
            height: { type: 'number', minimum: 0, maximum: 100, description: '单位：米' },
            color: { type: 'string', description: '十六进制颜色，例如 #8b5a2b' },
            notes: { type: 'string', maxLength: 4000 },
          },
          additionalProperties: false,
        },
      },
      required: ['mapId', 'objectId', 'expectedRev', 'patch'],
      additionalProperties: false,
    },
    annotations: { consequentialHint: true },
    run: (input, signal): ToolResult => {
      if (signal?.aborted) return fail('cancelled', '工具调用已取消');
      const blocked = writeBlocked();
      if (blocked) return blocked;

      const mapId = requiredString(input, 'mapId');
      const objectId = requiredString(input, 'objectId');
      const expectedRev = requiredInteger(input, 'expectedRev');
      const patch = parseObjectPatch(asRecord(input.patch, 'patch'));

      const before = getWorld();
      const found = findObject(before, mapId, objectId);
      if (!found) return fail('not_found', `找不到地图 ${mapId} 里的物件 ${objectId}`);
      const { map, object } = found;

      const rev = revisionOf(mapId, object);
      if (rev !== expectedRev) {
        return fail('stale_target', `物件已改动（当前 rev=${rev}，请求 rev=${expectedRev}），请重新读取后再改`);
      }

      if (patch.state !== undefined) {
        const error = objectStateError(map, objectId, patch.state);
        if (error) return fail('invalid_state', error);
      }

      const x = patch.x ?? object.x;
      const y = patch.y ?? object.y;
      if (x < 0 || y < 0 || x >= map.width || y >= map.height) {
        return fail('out_of_bounds', `位置 (${x}, ${y}) 超出地图 ${map.width}×${map.height}`);
      }

      const changed = Object.keys(patch).some(
        (key) => (object as unknown as Record<string, unknown>)[key] !== (patch as Record<string, unknown>)[key],
      );
      if (!changed) return { ok: true, changed: false, object: objectSummary(mapId, object) };

      const project = projectContext();
      const context = worldContext();
      update((d) => {
        const targetMap = findMap(d, mapId);
        const target = targetMap?.objects.find((o) => o.id === objectId);
        if (!target) return;
        if (patch.name !== undefined) target.name = patch.name;
        if (patch.x !== undefined) target.x = patch.x;
        if (patch.y !== undefined) target.y = patch.y;
        if (patch.state !== undefined) target.state = patch.state;
        if (patch.height !== undefined) target.height = patch.height;
        if (patch.color !== undefined) target.color = patch.color;
        if (patch.notes !== undefined) target.notes = patch.notes;
      });

      if (projectContext() !== project || worldContext() !== context) {
        return fail('context_changed', '工程或试玩上下文已切换，本次修改没有生效');
      }
      const nextWorld = getWorld();
      if (nextWorld === before) {
        return fail('rejected', '修改被现有规则阻止，世界未改动');
      }
      const next = findObject(nextWorld, mapId, objectId);
      if (!next) return fail('not_found', '修改后找不到该物件');
      return { ok: true, changed: true, object: objectSummary(mapId, next.object) };
    },
  },
];

/** 统一执行入口：参数错误和内部异常都转成 Agent 能读的失败结果，不把异常抛给浏览器。 */
export function executeToolDefinition(
  definition: ToolDefinition,
  input: unknown,
  signal?: AbortSignal,
): ToolResult {
  if (signal?.aborted) return fail('cancelled', '工具调用已取消');
  const args = input && typeof input === 'object' && !Array.isArray(input)
    ? input as Record<string, unknown>
    : {};
  try {
    return definition.run(args, signal);
  } catch (error) {
    if (error instanceof ToolInputError) return fail('invalid_input', error.message);
    return fail('internal_error', error instanceof Error ? error.message : '未知错误');
  }
}

/** 按名字执行，测试和控制台手动调用用。 */
export function runTool(name: string, input: unknown, signal?: AbortSignal): ToolResult {
  const definition = tools.find((t) => t.name === name);
  if (!definition) return fail('unknown_tool', `没有工具 ${name}`);
  return executeToolDefinition(definition, input, signal);
}
