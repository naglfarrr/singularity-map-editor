import type { TextureRotation, TextureSpec } from './types';

/** 所有可选的素材朝向。顺序按顺时针排，UI 直接拿它生成下拉。 */
export const TEXTURE_ROTATIONS: readonly TextureRotation[] = [0, 90, 180, 270];

/** 把任意数字归一成 0/90/180/270；坏值当 0，免得渲染层被坏工程带崩。 */
export function normalizeTextureRotation(value: unknown): TextureRotation {
  const n = typeof value === 'number' && Number.isFinite(value) ? Math.round(value / 90) * 90 : 0;
  return (((n % 360) + 360) % 360) as TextureRotation;
}

export function isTextureRotation(value: unknown): value is TextureRotation {
  return value === 0 || value === 90 || value === 180 || value === 270;
}

/** 记忆版本键的后缀；默认方向（0°/不镜像）返回空串，老工程里的旧 key 不会被无谓改写。 */
export function textureOrientationSuffix(t?: Pick<TextureSpec, 'rotate' | 'flipX'>): string {
  const rotate = normalizeTextureRotation(t?.rotate);
  const parts: string[] = [];
  if (rotate) parts.push(`r${rotate}`);
  if (t?.flipX) parts.push('f1');
  return parts.length ? `~${parts.join('~')}` : '';
}

/** 贴图方向只从这两个字段来，别的地方重建 texture 时要记得一起带过去。 */
export type TextureOrientation = Pick<TextureSpec, 'rotate' | 'flipX'>;

/**
 * 把一次物件变换（顺时针 turn + 是否镜像）叠到贴图当前方向上。
 *
 * 朝向按「先旋转、再屏幕左右镜像」记：F^flip ∘ R(rotate)。
 * 物件变换本身是「先镜像、再旋转」：R(turn) ∘ F^mirror。两者叠起来后，
 * 最终是否镜像决定旋转要不要反向补偿，所以用 flipX 的结果而不是原 flipX 判断。
 * 返回的对象省略 0/false，方便直接 spread 回 TextureSpec。
 */
export function composeTextureOrientation(
  current: Pick<TextureSpec, 'rotate' | 'flipX'> | null | undefined,
  turn: number,
  mirror: boolean,
): TextureOrientation {
  const currentRotate = normalizeTextureRotation(current?.rotate);
  const currentFlip = !!current?.flipX;
  const turnRotate = normalizeTextureRotation(turn);
  const flipX = currentFlip !== !!mirror;
  const rotate = normalizeTextureRotation(currentRotate + (flipX ? -turnRotate : turnRotate));
  return {
    ...(rotate ? { rotate } : {}),
    ...(flipX ? { flipX: true } : {}),
  };
}
