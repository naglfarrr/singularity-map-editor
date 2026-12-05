// 元件贴图/缩略图的公共判断。素材库里和地图上都要用同一套「哪张图能代表它」。
import type { Id, MediaMeta, ObjectPrefab } from '../core/types';

/** 1×1 这类占位图：有 mediaId 但不应把它铺满整个脚印。 */
export function mediaIsPlaceholder(m: Pick<MediaMeta, 'w' | 'h'> | null | undefined): boolean {
  if (!m) return false;
  return (typeof m.w === 'number' && m.w <= 1) || (typeof m.h === 'number' && m.h <= 1);
}

/**
 * 素材索引卡片该用哪张图。
 * 优先显式缩略图；没有就按顶视图，但顶图被标成缺失或是 1×1 占位时退到立面图。
 */
export function prefabThumbnailMediaId(
  p: ObjectPrefab,
  media?: ReadonlyMap<Id, Pick<MediaMeta, 'w' | 'h'>>,
): Id | undefined {
  const thumb = p.thumbMediaId;
  if (thumb && (!media || media.has(thumb))) return thumb;
  const top = p.texture?.mediaId;
  const placeholder = !!p.texture?.topMissing || (!!top && !!media && mediaIsPlaceholder(media.get(top)));
  if (top && !placeholder) return top;
  return p.texture?.frontMediaId ?? top;
}

/** 一件元件引用到的媒体 id；缩略图只给素材索引用，默认不参与地图渲染。 */
export function prefabUsedMediaIds(p: ObjectPrefab, opts: { includeThumb?: boolean } = {}): Id[] {
  const ids = [
    opts.includeThumb ? p.thumbMediaId : undefined,
    p.texture?.mediaId,
    p.texture?.frontMediaId,
    p.shadow?.mediaId,
  ];
  return [...new Set(ids.filter((id): id is Id => typeof id === 'string' && !!id))];
}
