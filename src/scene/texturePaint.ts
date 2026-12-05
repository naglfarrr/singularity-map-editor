import type { TextureSpec } from '../core/types';
import { normalizeTextureRotation } from '../core/texture';

export interface TextureSourceRect { x: number; y: number; w: number; h: number }

/** HTMLImageElement / VideoFrame / Canvas 都可能有不同尺寸来源；能拿哪个用哪个。 */
function imageSize(img: CanvasImageSource): { w: number; h: number } {
  const any = img as { naturalWidth?: number; naturalHeight?: number; width?: number; height?: number };
  const w = typeof any.naturalWidth === 'number' && any.naturalWidth > 0 ? any.naturalWidth : Number(any.width) || 0;
  const h = typeof any.naturalHeight === 'number' && any.naturalHeight > 0 ? any.naturalHeight : Number(any.height) || 0;
  return { w, h };
}

function draw(img: CanvasImageSource, ctx: CanvasRenderingContext2D, src: TextureSourceRect | undefined, x: number, y: number, w: number, h: number) {
  if (src) ctx.drawImage(img, src.x, src.y, src.w, src.h, x, y, w, h);
  else ctx.drawImage(img, x, y, w, h);
}

/**
 * 把一张贴图画进矩形，处理 rotate/flipX/fit。
 *
 * - fill：图片先按目标矩形拉伸；90°/270° 时把源宽高交换后再旋转，旋转后的外接框正好等于目标矩形。
 * - contain：按旋转后的视觉宽高算比例，图片完整放进矩形。
 * - src：可选裁剪源矩形（假俯视的透明边裁切会传）。
 *
 * 坐标仍以目标矩形左上角为准；调用方负责 opacity/globalAlpha 和 clip。
 */
export function drawTextureRect(
  ctx: CanvasRenderingContext2D,
  img: CanvasImageSource,
  texture: TextureSpec,
  x: number,
  y: number,
  w: number,
  h: number,
  src?: TextureSourceRect,
): void {
  if (w <= 0 || h <= 0) return;
  const rotate = normalizeTextureRotation(texture.rotate);
  const flipX = !!texture.flipX;

  if (!rotate && !flipX) {
    if (texture.fit === 'contain') {
      const size = src ?? imageSize(img);
      if (size.w > 0 && size.h > 0) {
        const scale = Math.min(w / size.w, h / size.h);
        const dw = size.w * scale, dh = size.h * scale;
        draw(img, ctx, src, x + (w - dw) / 2, y + (h - dh) / 2, dw, dh);
      } else draw(img, ctx, src, x, y, w, h);
    } else draw(img, ctx, src, x, y, w, h);
    return;
  }

  ctx.save();
  ctx.translate(x + w / 2, y + h / 2);
  // 先旋转，再做屏幕左右镜像：canvas 的变换按后写的先作用于源点，所以顺序是 scale → rotate。
  if (flipX) ctx.scale(-1, 1);
  ctx.rotate(rotate * Math.PI / 180);

  if (texture.fit === 'contain') {
    const size = src ?? imageSize(img);
    const vw = rotate % 180 ? size.h : size.w;
    const vh = rotate % 180 ? size.w : size.h;
    if (vw > 0 && vh > 0) {
      const scale = Math.min(w / vw, h / vh);
      const dw = size.w * scale, dh = size.h * scale;
      draw(img, ctx, src, -dw / 2, -dh / 2, dw, dh);
    } else {
      const dw = rotate % 180 ? h : w;
      const dh = rotate % 180 ? w : h;
      draw(img, ctx, src, -dw / 2, -dh / 2, dw, dh);
    }
  } else {
    // 旋转后的视觉宽高要等于 w×h；90°/270° 时源方向的宽高互换。
    const dw = rotate % 180 ? h : w;
    const dh = rotate % 180 ? w : h;
    draw(img, ctx, src, -dw / 2, -dh / 2, dw, dh);
  }
  ctx.restore();
}

/** 地面平铺的一块砖：始终拉伸成正方形，方向绕这一块自己的中心转。 */
export function drawTextureTile(
  ctx: CanvasRenderingContext2D,
  img: CanvasImageSource,
  texture: TextureSpec,
  x: number,
  y: number,
  size: number,
): void {
  if (size <= 0) return;
  const rotate = normalizeTextureRotation(texture.rotate);
  const flipX = !!texture.flipX;
  if (!rotate && !flipX) {
    ctx.drawImage(img, x, y, size, size);
    return;
  }
  ctx.save();
  ctx.translate(x + size / 2, y + size / 2);
  if (flipX) ctx.scale(-1, 1);
  ctx.rotate(rotate * Math.PI / 180);
  ctx.drawImage(img, -size / 2, -size / 2, size, size);
  ctx.restore();
}
