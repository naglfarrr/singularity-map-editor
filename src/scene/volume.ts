// 假俯视（3/4 view）的体积画法。
//
// 三条判据（见 需求.md「假俯视」、docs/高清素材规范-v0.1.md）：
//   ① 地面格子不变形、不缩放；
//   ② 物件按脚印 + 高度画出正面墙和顶面；
//   ③ 按脚底排序，挡在棋子前面的物件淡出，棋子保持不透明。
//
// 这里只负责 ② 的单体画法；排序、淡出、缩放策略在 render.ts 里。
import { CS } from '../core/util';
import type { ArchitectureFragment, MapObject, TextureSpec, WallSkin } from '../core/types';
import { normalizeTextureRotation } from '../core/texture';
import { drawTextureRect } from './texturePaint';

/** 俯角的正弦：地面不压缩，只压顶面的进深（≈60°）。 */
export const VIEW_SIN = 0.87;
/**
 * 顶面进深系数。地面格子是方的、没有压扁，所以深度必须 1:1；
 * 用 0.87 压扁顶面会让物件后沿永远比脚印后边短 h*CS*(1-0.87)≈4px/格，
 * 贴墙时就有一条缝，"看着没贴墙"。3/4 的观感交给正立面，深度不再打折。
 */
export const TOP_DEPTH = 1;
/** 1 米画多高（zoom=1 的 px）：按 0.75 米/格折算成 0.75 格，不做物理换算。 */
const PX_PER_M = CS * 0.75;
const MIN_WALL = CS * 0.2;
const MAX_WALL = CS * 2.4;

export interface VolumeGeom {
  L: number; R: number;         // 脚印左右边（屏幕 px，未缩放）
  base: number;                 // 脚底：脚印底边
  wallH: number;                // 正面墙高度
  topH: number;                 // 顶面进深（已被 VIEW_SIN 压过）
  top: number;                  // 轮廓顶（base - wallH - topH）
}

/** 有高度、并且是普通物件才有体积；触发区、零高度贴花照旧平面画。 */
export function isVolume(o: MapObject): boolean {
  const art = o.artHeight;
  const hasArt = typeof art === 'number' && Number.isFinite(art) && art > 0;
  return o.kind === 'object' && (hasArt || (Number.isFinite(o.height) && o.height > 0));
}

export function volumeGeom(o: MapObject): VolumeGeom {
  const ax = (o.anchor?.x ?? 0) / 3, ay = (o.anchor?.y ?? 0) / 3;
  const L = (o.x + ax) * CS, R = L + o.w * CS;
  const base = (o.y + ay + o.h) * CS;
  // 美术高度优先；没有就按米数换算，并封顶（再高会把整张图盖住）。
  const art = o.artHeight;
  const wallH = art && art > 0
    ? Math.min(art, 6) * CS
    : Math.max(MIN_WALL, Math.min(MAX_WALL, Math.min(6, Math.max(0, o.height || 0)) * PX_PER_M));
  const topH = o.h * CS * TOP_DEPTH;
  return { L, R, base, wallH, topH, top: base - wallH - topH };
}

/** 棋子按 Y 缩放：战斗页 0.88–1.12。只改画面，不改占位和距离。 */
export function tokenDepthScale(y: number, mapH: number): number {
  const t = mapH > 0 ? Math.max(0, Math.min(1, y / mapH)) : 0;
  return 0.88 + 0.24 * t;
}

/** 生图素材经常带一圈透明边。按不透明区域算一次 bbox 并缓存，画的时候按内容区拉伸：
 *  否则顶视图会在脚印里缩一圈、立面上沿会留一条底色带——看起来就是"没贴墙 / 没落地"。 */
const contentRects = new Map<string, { x: number; y: number; w: number; h: number }>();
function contentRect(key: string | undefined, img: CanvasImageSource): { x: number; y: number; w: number; h: number } | null {
  const size = imageSize(img);
  if (!key || size.w <= 0 || size.h <= 0) return null;
  const cached = contentRects.get(key);
  if (cached) return cached;
  let rect = { x: 0, y: 0, w: size.w, h: size.h };
  if (typeof document !== 'undefined') {
    try {
      const cv = document.createElement('canvas');
      cv.width = size.w; cv.height = size.h;
      const cx = cv.getContext('2d', { willReadFrequently: true });
      if (cx) {
        cx.drawImage(img, 0, 0);
        const d = cx.getImageData(0, 0, size.w, size.h).data;
        let x0 = size.w, y0 = size.h, x1 = -1, y1 = -1;
        for (let y = 0; y < size.h; y++) {
          for (let x = 0; x < size.w; x++) {
            if (d[(y * size.w + x) * 4 + 3] > 8) {
              if (x < x0) x0 = x; if (x > x1) x1 = x;
              if (y < y0) y0 = y; if (y > y1) y1 = y;
            }
          }
        }
        if (x1 >= x0 && y1 >= y0) rect = { x: x0, y: y0, w: x1 - x0 + 1, h: y1 - y0 + 1 };
      }
    } catch { /* 拿不到像素就退回整张 */ }
  }
  contentRects.set(key, rect);
  return rect;
}

/**
 * 只有立面图的物件：不补整脚印的顶面，按立面图内容比例画成 billboard。
 * - 宽高按 contentRect（裁掉透明边后的内容）保持比例，底边钉在脚印底边；
 * - 不铺物件底色，透明区露地形，长椅这类镂空家具才不会被填成一块板；
 * - 顶上加一条很薄的顶边，只提示厚度，不画整块顶面。
 */
function drawFrontOnly(
  ctx: CanvasRenderingContext2D, o: MapObject, g: VolumeGeom,
  texture: TextureSpec, frontImg: CanvasImageSource, zoom: number, player: boolean,
): void {
  const w = g.R - g.L;
  const size = imageSize(frontImg);
  const cr = contentRect(texture.frontMediaId, frontImg) ?? { x: 0, y: 0, w: size.w, h: size.h };
  if (cr.w <= 0 || cr.h <= 0) return;
  const rotate = normalizeTextureRotation(texture.rotate);
  // 立面图旋转 90/270 后，外接框的宽高互换；contain 要按视觉宽高算。
  const vw = rotate % 180 ? cr.h : cr.w;
  const vh = rotate % 180 ? cr.w : cr.h;
  const scale = Math.min(w / vw, g.wallH / vh);
  if (!(scale > 0) || !Number.isFinite(scale)) return;
  const drawW = vw * scale;
  const drawH = vh * scale;
  const x = g.L + (w - drawW) / 2;
  const y = g.base - drawH;

  const lip = Math.max(1, Math.min(CS * 0.18, drawH * 0.14));
  ctx.fillStyle = shadeColor(o.color, 0.78);
  ctx.fillRect(x, y - lip, drawW, lip);
  ctx.fillStyle = 'rgba(255,255,255,0.10)';
  ctx.fillRect(x, y - lip, drawW, Math.max(1, lip * 0.30));

  ctx.save();
  ctx.globalAlpha *= Math.max(0, Math.min(1, texture.opacity ?? 1));
  drawTextureRect(ctx, frontImg, { ...texture, fit: 'contain' }, x, y, drawW, drawH, cr);
  ctx.restore();

  if (!player && o.hidden) {
    ctx.save();
    ctx.setLineDash([4, 3]);
    ctx.strokeStyle = 'rgba(0,0,0,0.35)';
    ctx.lineWidth = 1 / Math.max(zoom, 0.2);
    ctx.strokeRect(x, y, drawW, drawH);
    ctx.restore();
  }
}

/**
 * 画一个体积物件。
 * alpha 由 render.ts 传进来（遮挡淡出时 < 1）；hidden 的斜纹虚线仍只在主持人视角画。
 */
export function drawVolumeObject(
  ctx: CanvasRenderingContext2D, o: MapObject, player: boolean, zoom: number,
  alpha: number, texture?: TextureSpec, imageOf?: (mediaId: string) => CanvasImageSource | null,
): void {
  if (player && o.hidden) return; // 第二道防线：上游也过滤，但这里必须 fail-closed
  const g = volumeGeom(o);
  const ghost = player
    ? (o.ghost ?? (!!o.blocksWhen && !o.blocksWhen.includes(o.state)))
    : (!!o.blocksWhen && !o.blocksWhen.includes(o.state));
  const rawTop = texture && imageOf ? imageOf(texture.mediaId) : null;
  // 没有真实顶图：显式 topMissing、没有顶图 id、或顶图只是 1×1 占位图。
  // 这种物件只该画立面，不能拿物件底色补一块整脚印的顶面。
  const topMissing = !!texture && (
    !!texture.topMissing
    || !texture.mediaId
    || (!!rawTop && isPlaceholderImage(rawTop))
  );
  const img = texture && !topMissing && rawTop ? rawTop : null;
  const frontImg = texture?.frontMediaId && imageOf ? imageOf(texture.frontMediaId) : null;
  const w = g.R - g.L;
  const cx = (g.L + g.R) / 2;

  ctx.save();
  ctx.globalAlpha *= alpha * (player ? 1 : (o.hidden ? 0.55 : 1));

  // 收起状态：只画虚线轮廓，不画贴图也不画底色（和平面画法的约定一致）。
  if (ghost) {
    ctx.lineWidth = 2 / Math.max(zoom, 0.2);
    ctx.strokeStyle = o.color;
    ctx.setLineDash([5, 4]);
    ctx.strokeRect(g.L + 2, g.base - o.h * CS + 2, w - 4, o.h * CS - 4);
    ctx.setLineDash([]);
    ctx.restore();
    return;
  }
  // 零高度：没有体积，退回平面色块。
  if (!isVolume(o)) {
    ctx.fillStyle = o.color;
    ctx.fillRect(g.L + 2, g.base - o.h * CS + 2, w - 4, o.h * CS - 4);
    ctx.lineWidth = 1.5 / Math.max(zoom, 0.2);
    ctx.strokeStyle = 'rgba(0,0,0,0.55)';
    ctx.strokeRect(g.L + 2, g.base - o.h * CS + 2, w - 4, o.h * CS - 4);
    ctx.restore();
    return;
  }

  // 落地影：光从左上，影往右下。有影子层就贴影子层，没有才画椭圆。
  // 不用 shadowBlur：几百个物件每帧模糊会掉帧。
  const sh = o.shadow;
  const shImg = sh?.mediaId && imageOf ? imageOf(sh.mediaId) : null;
  const shSize = shImg ? imageSize(shImg) : { w: 0, h: 0 };
  if (shImg && shSize.w > 0) {
    ctx.save();
    ctx.globalAlpha *= alpha * 0.30;
    ctx.drawImage(
      shImg,
      g.L + (sh!.dx ?? 0) * CS,
      g.base + (sh!.dy ?? 0) * CS,
      w,
      Math.max(2, (sh!.h ?? 0.35) * CS),
    );
    ctx.restore();
  } else {
    // 贴住脚底：椭圆上沿压在 base 上，别飘在下面
    ctx.fillStyle = 'rgba(0,0,0,0.26)';
    ctx.beginPath();
    ctx.ellipse(cx + w * 0.03, g.base - CS * 0.02, w * 0.5, Math.max(2.5, CS * 0.13 + g.wallH * 0.015), 0, 0, Math.PI * 2);
    ctx.fill();
  }

  // 接触暗部：贴 base 的一条窄带，1–2px 深。软影说明"附近有东西"，这条才说明"脚踩在地上"。
  // 别做成边界可辨的椭圆——那会给出"物件和影子之间有距离"的反向线索。
  ctx.save();
  ctx.globalAlpha *= alpha;
  ctx.fillStyle = 'rgba(0,0,0,0.08)';
  ctx.beginPath();
  ctx.ellipse(cx, g.base + 1, w * 0.5, Math.max(1.5, CS * 0.06), 0, 0, Math.PI * 2);
  ctx.fill();
  ctx.fillStyle = 'rgba(0,0,0,0.22)';
  ctx.beginPath();
  ctx.ellipse(cx, g.base + 0.5, w * 0.465, Math.max(1, CS * 0.028), 0, 0, Math.PI * 2);
  ctx.fill();
  ctx.restore();

  // 只有立面图、没有真实顶图：不补整脚印的顶面，按立面图内容比例画成 billboard。
  // 透明区直接露地形（长椅的镂空要看得见），顶边只加一条很薄的厚度条。
  if (topMissing && texture && frontImg && imageSize(frontImg).w > 0 && imageSize(frontImg).h > 0) {
    drawFrontOnly(ctx, o, g, texture, frontImg, zoom, player);
    ctx.restore();
    return;
  }

  // 高度轴横移：screenX = CS*(X + K*Z)，screenY = CS*(Y - Z)。
  // 立面向右倾、顶面整体右移 K*frontH，左边因此露出一条斜的侧面。
  // 这是不破脚印（横向包络只在右侧多出 K*frontH）的前提下唯一能给出"厚度"的方向。
  const dx = FACE_SHEAR * g.wallH;
  const topY = g.base - g.wallH - g.topH;

  // 左侧面：正立面左边缘和脚印左边缘之间那条斜带。没有素材，用物件的底色压暗。
  ctx.fillStyle = shadeColor(o.color, 0.72);
  ctx.beginPath();
  ctx.moveTo(g.L, g.base);
  ctx.lineTo(g.L + dx, g.base - g.wallH);
  ctx.lineTo(g.L + dx, topY);
  ctx.lineTo(g.L, g.base - g.topH);
  ctx.closePath();
  ctx.fill();

  // 顶面：整体右移 dx。后沿仍然贴墙，前沿和正立面上沿接死。
  const roofL = g.L + dx;
  ctx.fillStyle = o.color;
  ctx.fillRect(roofL, topY, w, g.topH);
  ctx.fillStyle = 'rgba(255,255,255,0.16)';
  ctx.fillRect(roofL, topY, w, g.topH);
  if (img && texture) {
    const cr = contentRect(texture.mediaId, img);
    ctx.save();
    ctx.globalAlpha *= Math.max(0, Math.min(1, texture.opacity ?? 1));
    // contentRect 是裁掉透明边后的内容；旧行为就是把它拉伸铺满顶面，所以有裁剪时强制 fill。
    drawTextureRect(ctx, img, cr ? { ...texture, fit: 'fill' } : texture, roofL + 1, topY + 1, w - 2, g.topH - 2, cr ?? undefined);
    ctx.restore();
  }
  // 顶面后沿压一条暗线：没有它，顶面就是一整块平色，读不出"这是个厚度"
  ctx.fillStyle = 'rgba(0,0,0,0.05)';
  ctx.fillRect(roofL, topY, w, Math.max(1, CS * 0.03));

  // 正立面：先剪成平行四边形，再用 transform 的 c 项把纹理按高度逐行横移。
  const wallY = g.base - g.wallH;
  ctx.save();
  ctx.beginPath();
  ctx.moveTo(g.L, g.base);
  ctx.lineTo(g.R, g.base);
  ctx.lineTo(g.R + dx, wallY);
  ctx.lineTo(g.L + dx, wallY);
  ctx.closePath();
  ctx.clip();
  // x' = x - K*y + K*base：y=base 不动，y=wallY 右移 K*frontH
  ctx.transform(1, 0, -FACE_SHEAR, 1, FACE_SHEAR * g.base, 0);

  const fx = g.L, fy = wallY, fw = w, fh = g.wallH;
  ctx.fillStyle = o.color;
  ctx.fillRect(fx, fy, fw, fh);
  if (frontImg && texture) {
    const cr = contentRect(texture.frontMediaId, frontImg);
    // 立面图也吃同一套方向。旧行为是整张拉伸铺满立面，所以这里强制 fill。
    drawTextureRect(ctx, frontImg, { ...texture, fit: 'fill' }, fx, fy, fw, fh, cr ?? undefined);
  } else {
    // 测试用的假 ctx 没有渐变，退回纯色。
    const shade = typeof ctx.createLinearGradient === 'function'
      ? ctx.createLinearGradient(0, fy, 0, g.base) as CanvasGradient | undefined
      : undefined;
    if (shade && typeof shade.addColorStop === 'function') {
      shade.addColorStop(0, 'rgba(255,255,255,0.12)');
      shade.addColorStop(0.55, 'rgba(0,0,0,0)');
      shade.addColorStop(1, 'rgba(0,0,0,0.30)');
      ctx.fillStyle = shade;
      ctx.fillRect(fx, fy, fw, fh);
    }
  }

  // 正立面整体压暗：顶面亮、立面暗，读起来才是一个有朝向的箱体
  ctx.fillStyle = 'rgba(0,0,0,0.08)';
  ctx.fillRect(fx, fy, fw, fh);

  // 底边暗部按这个物件自己的立面高算（床立面只有 19px，不能跟柜子用同一个 6px）
  const foot = Math.max(1.5, Math.min(fh * 0.10, CS * 0.125));
  const footShade = typeof ctx.createLinearGradient === 'function'
    ? ctx.createLinearGradient(0, g.base - foot, 0, g.base) as CanvasGradient | undefined
    : undefined;
  if (footShade && typeof footShade.addColorStop === 'function') {
    footShade.addColorStop(0, 'rgba(0,0,0,0)');
    footShade.addColorStop(1, 'rgba(0,0,0,0.16)');
    ctx.fillStyle = footShade;
    ctx.fillRect(fx, g.base - foot, fw, foot);
  } else {
    ctx.fillStyle = 'rgba(0,0,0,0.12)';
    ctx.fillRect(fx, g.base - foot, fw, foot);
  }
  ctx.restore();

  // 轮廓：让相邻体积分得开。正立面是斜的，用路径描，不用 strokeRect。
  ctx.lineWidth = 1 / Math.max(zoom, 0.2);
  ctx.strokeStyle = 'rgba(0,0,0,0.45)';
  ctx.beginPath();
  ctx.moveTo(g.L, g.base);
  ctx.lineTo(g.R, g.base);
  ctx.lineTo(g.R + dx, wallY);
  ctx.lineTo(g.L + dx, wallY);
  ctx.closePath();
  ctx.stroke();
  ctx.strokeRect(roofL, topY, w, g.topH);

  // 主持人视角：隐藏物件仍是虚线框（画在轮廓上，不改体积）
  if (!player && o.hidden) {
    ctx.setLineDash([4, 3]);
    ctx.strokeStyle = 'rgba(0,0,0,0.35)';
    ctx.strokeRect(g.L, topY, w, g.wallH + g.topH);
    ctx.setLineDash([]);
  }

  ctx.restore();
}

/** 高度轴横移系数：每 1 格高度向右偏多少格。
 *  0   = 正的（默认）。立面和顶面都垂直，靠明暗和接触暗部表达厚度。
 *  0.10 = 露出左侧面，但整个物件会向右倾——实测观感是"要倒了"，所以默认关掉。
 *  只用在物件上，墙不动（墙端头是九宫格，横移会露缝）。 */
export const FACE_SHEAR = 0;

/** 把 #rgb / #rrggbb 压暗一档；解析不了就原样返回。 */
function shadeColor(color: string, factor: number): string {
  const m = /^#([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(color ?? '');
  if (!m) return color || '#000';
  const hex = m[1].length === 3 ? m[1].split('').map((c) => c + c).join('') : m[1];
  const n = parseInt(hex, 16);
  const r = Math.round(((n >> 16) & 255) * factor);
  const g2 = Math.round(((n >> 8) & 255) * factor);
  const b = Math.round((n & 255) * factor);
  return `rgb(${r},${g2},${b})`;
}

/** 墙立面带的高度（格）。整段墙一次给，不按物理高度换算。 */
export const WALL_CELLS = 1.6;

/** 素材的像素尺寸；HTMLImageElement 用 naturalWidth，离屏 canvas 用 width。 */
function imageSize(img: CanvasImageSource): { w: number; h: number } {
  const v = img as { naturalWidth?: number; naturalHeight?: number; width?: number; height?: number };
  return { w: v.naturalWidth ?? v.width ?? 0, h: v.naturalHeight ?? v.height ?? 0 };
}

/** 1×1 这类占位图：有 mediaId，但不该当成真实顶面/贴图使用。 */
export function isPlaceholderImage(img: CanvasImageSource | null | undefined): boolean {
  if (!img) return false;
  const { w, h } = imageSize(img);
  return w <= 1 || h <= 1;
}

/**
 * 画一段墙：横向锁死片段宽度，纵向抬起一个固定墙高，顶面按俯角压进深。
 * 给了墙皮就按九宫格铺正面（左右端头原样，中段横向拉伸）；没给就还是色块。
 * 玻璃半透、门用木色、门洞只画虚线。
 */
export function drawWallFragment(
  ctx: CanvasRenderingContext2D, r: ArchitectureFragment, zoom: number, alpha: number,
  skin?: WallSkin, imageOf?: (mediaId: string) => CanvasImageSource | null,
  inside?: -1 | 0 | 1,
): void {
  const L = r.x * CS, R = (r.x + r.w) * CS, base = (r.y + r.h) * CS;
  const w = R - L;
  if (r.material === 'opening') {
    ctx.save();
    ctx.globalAlpha *= alpha;
    ctx.strokeStyle = '#a98c62';
    ctx.lineWidth = 0.7 / Math.max(zoom, 0.2);
    ctx.setLineDash([2, 2]);
    ctx.strokeRect(L, r.y * CS, w, r.h * CS);
    ctx.setLineDash([]);
    ctx.restore();
    return;
  }

  // 南北走向的墙：这是斜投影（screenX = X，screenY = Y − Z），侧立面永远侧对镜头，
  // 竖直方向上只剩下墙顶那一条。以前把它当正面墙画，墙皮被挤进 4px、下摆的护墙板
  // 压成一条黑杠——就是一格边上看不见来历的黑条条。
  // 现在按"墙顶带"画：宽度至少 CS*0.2，两侧压暗，再往房间里铺一道软影。
  if (r.h > r.w * 1.5) {
    const capW = Math.max(w, CS * 0.2);
    const x0 = (L + R) / 2 - capW / 2;
    const y0 = r.y * CS;
    const len = Math.max(1, r.h * CS * TOP_DEPTH);
    ctx.save();
    ctx.globalAlpha *= alpha;
    const topImg = skin?.topMediaId && imageOf ? imageOf(skin.topMediaId) : null;
    if (topImg) {
      // 墙顶素材本来是横条；这条带子是竖着走的。转 90° 再铺，纹理顺着墙长，
      // 不会被挤成一条糊——和东西向墙顶用的是同一张图，材质才接得上。
      ctx.save();
      ctx.translate(x0, y0);
      ctx.rotate(Math.PI / 2);
      ctx.drawImage(topImg, 0, -capW, len, capW);
      ctx.restore();
    } else {
      ctx.fillStyle = r.material === 'glass' ? '#9fe4f5' : r.material === 'door' ? '#a37c4c' : '#565b50';
      ctx.fillRect(x0, y0, capW, len);
    }
    const edge = Math.max(0.8, capW * 0.16);
    ctx.fillStyle = 'rgba(0,0,0,0.38)';
    ctx.fillRect(x0, y0, edge, len);
    ctx.fillRect(x0 + capW - edge, y0, edge, len);
    if (inside) {
      const dir = inside > 0 ? 1 : -1;
      const edgeX = dir > 0 ? x0 + capW : x0;
      const farX = edgeX + dir * CS * 0.7;
      const g = ctx.createLinearGradient(edgeX, 0, farX, 0);
      if (typeof g?.addColorStop === 'function') {
        g.addColorStop(0, 'rgba(0,0,0,0.20)');
        g.addColorStop(1, 'rgba(0,0,0,0)');
        ctx.fillStyle = g;
        ctx.fillRect(Math.min(edgeX, farX), y0, CS * 0.7, len);
      }
    }
    ctx.restore();
    return;
  }
  const glass = r.material === 'glass';
  const door = r.material === 'door';
  // 墙皮当底：门和窗都贴在墙上，所以三种材质都先铺墙皮，再往上盖门扇/窗。
  const wallImg = skin?.mediaId && imageOf ? imageOf(skin.mediaId) : null;
  const doorImg = door && skin?.doorMediaId && imageOf ? imageOf(skin.doorMediaId) : null;
  const winImg = glass && skin?.windowMediaId && imageOf ? imageOf(skin.windowMediaId) : null;
  const wallH = (wallImg && skin?.height && skin.height > 0 ? Math.min(6, skin.height) : WALL_CELLS) * CS;
  const topH = r.h * CS * TOP_DEPTH;
  const topY = base - wallH - topH;
  const wallTop = base - wallH;

  ctx.save();
  // 玻璃没有窗素材时才半透；有窗就按实体画，玻璃本身是画出来的。
  ctx.globalAlpha *= alpha * (glass && !winImg ? 0.55 : 1);

  // 顶面（墙顶）：有墙顶素材就铺素材，没有就深灰/暖灰的色块。
  const topImg = skin?.topMediaId && imageOf ? imageOf(skin.topMediaId) : null;
  if (topImg) {
    ctx.drawImage(topImg, L, topY, w, Math.max(1, topH));
  } else {
    ctx.fillStyle = glass ? '#9fe4f5' : door ? '#a37c4c' : wallImg ? '#565b50' : '#5a5d66';
    ctx.fillRect(L, topY, w, Math.max(1, topH));
  }

  // 墙面
  const size = wallImg ? imageSize(wallImg) : { w: 0, h: 0 };
  if (wallImg && size.w > 0 && size.h > 0) {
    const capSrc = Math.max(0, Math.min(skin?.cap ?? 24, Math.floor(size.w / 3)));
    const capW = Math.min(w / 2, (capSrc * wallH) / size.h);
    const midSrc = Math.max(1, size.w - capSrc * 2);
    // 太短的片段（南北走向的墙，正面只有一格厚）两端头一盖就全是端头了，
    // 看起来像一根柱子。这种情况只铺中段，端头交给整段墙的两头。
    const useCaps = capSrc > 0 && w >= capW * 2 + CS * 0.4;
    ctx.save();
    ctx.beginPath();
    ctx.rect(L, wallTop, w, wallH);
    ctx.clip();
    const midL = useCaps ? L + capW : L;
    const midW = useCaps ? Math.max(0, w - capW * 2) : w;
    const tileSrc = Math.max(0, Math.min(Math.round(skin?.tile ?? 0), midSrc));
    const step = tileSrc * (wallH / size.h);
    if (tileSrc > 0 && step >= 1) {
      // 平铺：一块一块铺过去。最后一块铺出头的部分由外层 clip 切掉，不会溢到墙外。
      for (let x = midL; x < midL + midW - 0.01; x += step) {
        ctx.drawImage(wallImg, capSrc, 0, tileSrc, size.h, x, wallTop, step, wallH);
      }
    } else if (useCaps) {
      ctx.drawImage(wallImg, capSrc, 0, midSrc, size.h, midL, wallTop, midW, wallH);
    } else {
      ctx.drawImage(wallImg, capSrc, 0, midSrc, size.h, L, wallTop, w, wallH);
    }
    if (useCaps) {
      ctx.drawImage(wallImg, 0, 0, capSrc, size.h, L, wallTop, capW, wallH);
      ctx.drawImage(wallImg, size.w - capSrc, 0, capSrc, size.h, R - capW, wallTop, capW, wallH);
    }
    ctx.restore();
  } else {
    ctx.fillStyle = glass ? '#70c6dd' : door ? '#966c41' : '#41434a';
    ctx.fillRect(L, wallTop, w, wallH);
  }

  // 门扇：压在墙面上，底边贴地，上方留过梁。竖向按真实比例，不拉满整段墙。
  if (doorImg) {
    const dSize = imageSize(doorImg);
    if (dSize.w > 0 && dSize.h > 0) {
      const cr = contentRect(skin?.doorMediaId, doorImg) ?? { x: 0, y: 0, w: dSize.w, h: dSize.h };
      const aspect = cr.w / cr.h;
      const dW = Math.min(w * 0.96, wallH * 0.82 * aspect);
      const dH = dW / aspect;
      const dX = L + (w - dW) / 2;
      ctx.drawImage(doorImg, cr.x, cr.y, cr.w, cr.h, dX, base - dH, dW, dH);
      // 门底一条接触暗部，别让它看起来浮在墙面上
      ctx.fillStyle = 'rgba(0,0,0,0.20)';
      ctx.fillRect(dX, base - Math.max(1.5, CS * 0.05), dW, Math.max(1.5, CS * 0.05));
    }
  }

  // 窗：每格一扇，居中，窗台抬高，上方留过梁。
  if (winImg) {
    const wSize = imageSize(winImg);
    if (wSize.w > 0 && wSize.h > 0) {
      const cr = contentRect(skin?.windowMediaId, winImg) ?? { x: 0, y: 0, w: wSize.w, h: wSize.h };
      const aspect = cr.w / cr.h;
      const cells = Math.max(1, Math.round(w / CS));
      const winW = Math.min(CS * 0.92, (w / cells) * 0.92);
      const winH = Math.min(wallH * 0.44, winW / aspect);
      // 窗台抬到护墙板上沿之上：窗压在护墙板上会读成"嵌错位置"。
      const sill = wallH * 0.46;
      for (let i = 0; i < cells; i++) {
        const x0 = L + i * CS + (CS - winW) / 2;
        const y0 = base - sill - winH;
        ctx.drawImage(winImg, cr.x, cr.y, cr.w, cr.h, x0, y0, winW, winH);
        // 窗下一道很淡的暗边（窗台影），让它嵌进墙里，不是贴上去的
        ctx.fillStyle = 'rgba(0,0,0,0.14)';
        ctx.fillRect(x0, y0 + winH, winW, Math.max(1, CS * 0.035));
        ctx.fillStyle = 'rgba(255,255,255,0.10)';
        ctx.fillRect(x0, y0 - Math.max(1, CS * 0.02), winW, Math.max(1, CS * 0.02));
      }
    }
  }

  // 压暗底部，按住地面
  ctx.fillStyle = 'rgba(0,0,0,0.26)';
  ctx.fillRect(L, base - Math.max(2, CS * 0.08), w, Math.max(2, CS * 0.08));

  // 墙脚再往房间里铺一小段软影：墙才不是贴在格线上的纸片
  if (inside !== 0) {
    const g = ctx.createLinearGradient(0, base, 0, base + CS * 0.45);
    if (typeof g?.addColorStop === 'function') {
      g.addColorStop(0, 'rgba(0,0,0,0.16)');
      g.addColorStop(1, 'rgba(0,0,0,0)');
      ctx.fillStyle = g;
      ctx.fillRect(L, base, w, CS * 0.45);
    }
  }

  ctx.restore();
}
