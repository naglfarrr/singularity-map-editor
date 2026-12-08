// WebMCP 自己的物件版本号。
//
// store 里的 targetRevision() 标记的是“旧对象引用”：对象被改后，版本加在旧引用上，
// 新对象反而从 0 开始。对 Agent 来说要的是“这件物件当前是第几版”，所以这里按
// mapId + objectId 记一个观测版本：每次看到新的对象引用就加一。
//
// 这样主持人手动改过之后，Agent 下一次读取会看到 rev 变大；写工具用旧的 rev 就会被拒绝。
// 版本只在工程上下文变化时清空，试玩进出不重置，避免跨上下文误判。

import type { MapObject } from '../core/types';
import { projectContext } from '../core/store';

const revisions = new Map<string, number>();
let seen = new WeakMap<MapObject, number>();
let ledgerProject = projectContext();

function keyOf(mapId: string, objectId: string): string {
  return JSON.stringify([mapId, objectId]);
}

function resetIfProjectChanged(): void {
  const current = projectContext();
  if (current === ledgerProject) return;
  ledgerProject = current;
  revisions.clear();
  // WeakMap 不能 clear，换一个新的；旧引用会被自然回收。
  seen = new WeakMap();
}

export function revisionOf(mapId: string, object: MapObject): number {
  resetIfProjectChanged();
  const known = seen.get(object);
  if (known !== undefined) return known;

  const key = keyOf(mapId, object.id);
  const previous = revisions.get(key);
  const rev = previous === undefined ? 0 : previous + 1;
  revisions.set(key, rev);
  seen.set(object, rev);
  return rev;
}

/** 测试或换工程后手动清空。 */
export function clearRevisions(): void {
  revisions.clear();
  seen = new WeakMap();
  ledgerProject = projectContext();
}
