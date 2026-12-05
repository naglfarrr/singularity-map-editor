import { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { CS } from '../core/util';
import { setUI, useWorld } from '../core/store';
import { clearObjectTexture, setCellGroupOrientation, setMapWallSkin, setObjectArtHeight, setObjectFrontTexture, setObjectShadow, setObjectTexture, setTokenArt, setTokenWalkSettings, setTokenWalkSheet } from '../runtime/actions';
import { useBlobUrl } from '../runtime/media';
import { fitsSlot, slotProblem, type MediaSlot } from '../runtime/mediaSlot';
import { TEXTURE_ROTATIONS } from '../core/texture';
import { subscribeTexture, textureImage, textureRevision } from '../scene/texture';
import { drawVolumeObject, drawWallFragment, isVolume, volumeGeom, WALL_CELLS } from '../scene/volume';
import { drawObject } from '../scene/render';
import { isArchitectureObject } from '../scene/architecture';
import type { ArchitectureFragment, GameMap, MapObject, MediaMeta, TextureFit, TextureRotation, Token, WallSkin } from '../core/types';

/** 美术台：物件配外观（顶视图 + 立面图 + 立面高），整张图配墙皮。左挑、中看、右填槽。 */

const WALL_ROW = '__wall__';
const TOKEN_PREFIX = '__tok__:';
type PickSlot = 'top' | 'front' | 'wall' | 'wall-top' | 'wall-door' | 'wall-window' | 'shadow' | 'tok-down' | 'tok-up' | 'tok-side' | 'tok-walk-down' | 'tok-walk-up' | 'tok-walk-side';

/** 图片条目就是媒体库的一条（用途可能没标）。 */
type PickImage = MediaMeta;

/** 每个槽位按「用途」判断哪些图能放——和检查器、写入那层用的是同一套规则。 */
const SLOT_OF: Record<PickSlot, MediaSlot> = {
  top: 'top', front: 'front', shadow: 'shadow',
  wall: 'wall', 'wall-top': 'wall', 'wall-door': 'wall', 'wall-window': 'wall',
  'tok-down': 'token', 'tok-up': 'token', 'tok-side': 'token',
  'tok-walk-down': 'token', 'tok-walk-up': 'token', 'tok-walk-side': 'token',
};

const ROLE_TEXT: Record<MediaSlot, string> = { top: '顶图', front: '立面', shadow: '影子', wall: '墙皮', floor: '地板', token: '棋子' };
const ROLE_GLYPH: Record<MediaSlot, string> = { top: '顶', front: '立', shadow: '影', wall: '墙', floor: '地', token: '棋' };

/**
 * 图墙：按用途筛（默认只看能用的），能用的在前；不合用的照样列出来、置灰写原因。
 * 每张带用途角标和像素尺寸——画师认图，也认比例。
 */
function MediaGrid({ images, slot, onPick }: { images: PickImage[]; slot: MediaSlot; onPick: (id: string) => void }) {
  const [mode, setMode] = useState<'fit' | 'all' | MediaSlot>('fit');
  const shown = mode === 'all' ? images
    : mode === 'fit' ? images.filter((m) => fitsSlot(m, slot))
    : images.filter((m) => m.role === mode);
  const ok = shown.filter((m) => fitsSlot(m, slot));
  const blocked = shown.filter((m) => !fitsSlot(m, slot));
  const count = (key: 'fit' | 'all' | MediaSlot) => key === 'fit'
    ? images.filter((m) => fitsSlot(m, slot)).length
    : key === 'all' ? images.length : images.filter((m) => m.role === key).length;
  const chip = (key: 'fit' | 'all' | MediaSlot, text: string) => (
    <button key={key} className={`art-chip-btn${mode === key ? ' on' : ''}${count(key) === 0 ? ' dim' : ''}`}
      onClick={() => setMode(key)}>{text}{count(key) > 0 ? ` ${count(key)}` : ''}</button>
  );
  return (
    <div className="art-pick-wrap">
      <div className="art-chips">
        {chip('fit', '能用的')}
        {chip('all', '全部')}
        {(Object.keys(ROLE_TEXT) as MediaSlot[]).map((r) => chip(r, ROLE_TEXT[r]))}
      </div>
      {images.length === 0 && <div className="hint">媒体库里还没有图片。去「媒体库」标签上传。</div>}
      {images.length > 0 && shown.length === 0 && <div className="hint">这一类还没有图。</div>}
      <div className="art-media-grid">
        {ok.map((m) => (
          <button key={m.id} className="art-tile" onClick={() => onPick(m.id)}
            title={`${m.name}｜${m.role ? ROLE_TEXT[m.role] : '没标用途'}｜${m.w ?? '?'}×${m.h ?? '?'}`}>
            {m.role && <span className="art-tile-role">{ROLE_GLYPH[m.role]}</span>}
            <Thumb id={m.id} />
            <span className="art-tile-size">{m.w ?? '?'}×{m.h ?? '?'}</span>
          </button>
        ))}
        {blocked.map((m) => (
          <button key={m.id} className="art-tile off" disabled
            title={`${m.name}｜${slotProblem(m, slot) ?? '用途不合'}`}>
            {m.role && <span className="art-tile-role">{ROLE_GLYPH[m.role]}</span>}
            <Thumb id={m.id} />
            <span className="art-tile-size">{m.w ?? '?'}×{m.h ?? '?'}</span>
            <span className="art-tile-why">{slotProblem(m, slot) ?? '用途不符'}</span>
          </button>
        ))}
      </div>
      {blocked.length > 0 && <div className="hint">{blocked.length} 张用途不合用，已置灰；要用它就去媒体库改用途。</div>}
    </div>
  );
}

function Thumb({ id }: { id: string }) {
  const url = useBlobUrl(id);
  if (!url) return <span className="art-thumb-empty" aria-hidden="true" />;
  return <img className="art-thumb" src={url} alt="" />;
}

/** 素材格里的缩略图（有图才挂，不拿空 id 去查）。 */
function CardThumb({ id }: { id: string }) {
  const url = useBlobUrl(id);
  return url ? <img className="art-card-img" src={url} alt="" /> : <span className="art-card-img" />;
}

/**
 * 一个素材格：有图显示缩略图、名字和像素尺寸；没有就虚线框写「缺这张」。
 * 点格子＝换图，右上角 × ＝摘掉——一排卡片替掉了原来的「选图 / 摘掉」按钮。
 */
function MediaCard({ label, media, selected, onPick, onClear, clearTitle }: {
  label: string; media?: MediaMeta; selected: boolean;
  onPick: () => void; onClear: () => void;
  /** × 实际删掉什么，和格子名字不一定一样（墙皮 × 会连墙顶/门/窗一起摘）。 */
  clearTitle?: string;
}) {
  return (
    <div className={`art-card${selected ? ' sel' : ''}${media ? '' : ' miss'}`}>
      <button className="art-card-pic" onClick={onPick}
        title={media ? `${label}：${media.name}（${media.w ?? '?'}×${media.h ?? '?'}）` : `${label}：还没选，点这里挑`}>
        {media ? <CardThumb id={media.id} /> : <span className="art-card-add"><b>＋</b><i>缺这张</i></span>}
      </button>
      {media && <button className="art-card-x" title={clearTitle ?? `摘掉${label}`} onClick={onClear}>×</button>}
      <div className="art-card-name">{label}</div>
      <div className="art-card-size">{media ? `${media.w ?? '?'}×${media.h ?? '?'}` : '—'}</div>
    </div>
  );
}

function checker(ctx: CanvasRenderingContext2D, w: number, h: number) {
  const s = 12;
  for (let y = 0; y < h; y += s)
    for (let x = 0; x < w; x += s) {
      ctx.fillStyle = (Math.round(x / s) + Math.round(y / s)) % 2 === 0 ? '#1e2029' : '#191b22';
      ctx.fillRect(x, y, s, s);
    }
}

export function ArtStudio({ map }: { map: GameMap }) {
  const world = useWorld();
  const objects = map.objects.filter((o) => o.kind === 'object' && !isArchitectureObject(o));
  const [selId, setSelId] = useState<string | null>(null);
  const [pick, setPick] = useState<PickSlot | null>(null);
  // 窄屏（≤1120）时左右两栏收成竖条，点开再展开：三栏硬挤在 1024 上，中间预览只剩三百多。
  const [narrow, setNarrow] = useState(false);
  const [showList, setShowList] = useState(true);
  const [showSlots, setShowSlots] = useState(true);
  useEffect(() => {
    const mq = window.matchMedia('(max-width: 1120px)');
    const sync = () => {
      setNarrow(mq.matches);
      if (mq.matches) { setShowList(false); setShowSlots(false); }
    };
    sync();
    mq.addEventListener('change', sync);
    return () => mq.removeEventListener('change', sync);
  }, []);
  const wallMode = selId === WALL_ROW;
  const tokenId = selId?.startsWith(TOKEN_PREFIX) ? selId.slice(TOKEN_PREFIX.length) : null;
  const token = tokenId ? map.tokens.find((t) => t.id === tokenId) ?? null : null;
  const obj = wallMode || token ? null : objects.find((o) => o.id === selId) ?? objects[0] ?? null;
  const group = obj ? map.groups?.find((g) => g.objectId === obj.id) : undefined;
  const tex = group?.texture;
  const images = world.media.filter((m) => m.mime.startsWith('image/'));
  // 图片是异步解码的：解码完成会推进 revision，预览靠它重画一次。
  const texRev = useSyncExternalStore(subscribeTexture, textureRevision);
  // 墙面四件套的状态点：填了的实心，缺的虚线框——不用点进去就知道缺哪张。
  const wallDots = [
    { k: '皮', on: !!map.wallSkin?.mediaId },
    { k: '顶', on: !!map.wallSkin?.topMediaId },
    { k: '门', on: !!map.wallSkin?.doorMediaId },
    { k: '窗', on: !!map.wallSkin?.windowMediaId },
  ];

  const choose = (mediaId: string) => {
    if (pick === 'wall') { setMapWallSkin(map.id, { mediaId }); setPick(null); return; }
    if (pick === 'wall-top') { setMapWallSkin(map.id, { topMediaId: mediaId }); setPick(null); return; }
    if (pick === 'wall-door') { setMapWallSkin(map.id, { doorMediaId: mediaId }); setPick(null); return; }
    if (pick === 'wall-window') { setMapWallSkin(map.id, { windowMediaId: mediaId }); setPick(null); return; }
    if (pick === 'shadow') { if (obj) setObjectShadow(map.id, obj.id, { mediaId }); setPick(null); return; }
    if (pick?.startsWith('tok-walk-') && token) {
      const dir = pick === 'tok-walk-down' ? 'down' : pick === 'tok-walk-up' ? 'up' : 'side';
      setTokenWalkSheet(map.id, token.id, dir, mediaId);
      setPick(null);
      return;
    }
    if (pick?.startsWith('tok-') && token) {
      const dir = pick === 'tok-down' ? 'down' : pick === 'tok-up' ? 'up' : 'side';
      setTokenArt(map.id, token.id, { [dir]: mediaId });
      setPick(null);
      return;
    }
    if (!obj || !pick) return;
    if (pick === 'top') setObjectTexture(map.id, obj.id, mediaId, tex?.fit ?? 'fill');
    else setObjectFrontTexture(map.id, obj.id, mediaId);
    setPick(null);
  };

  return (
    <div className={`art-studio${narrow ? ' narrow' : ''}`}>
      {narrow && (
        <div className="art-tools">
          <button className={`art-chip-btn${showList ? ' on' : ''}`} aria-expanded={showList}
            onClick={() => setShowList((v) => !v)}>物件 {showList ? '▾' : '▸'}</button>
          <span className="art-tools-now">
            {wallMode ? '🧱 墙面（整张图）' : token ? `🧍 ${token.name}` : obj ? `${obj.icon} ${obj.name}` : '还没选'}
          </span>
          <button className={`art-chip-btn${showSlots ? ' on' : ''}`} aria-expanded={showSlots}
            onClick={() => setShowSlots((v) => !v)}>素材 {showSlots ? '▾' : '▸'}</button>
        </div>
      )}
      <div className="art-cols">
      {(!narrow || showList) && <aside className="art-list">
        <div className="art-list-head">
          <select value={map.id} onChange={(e) => setUI({ mapId: e.target.value })} aria-label="选地图">
            {world.maps.map((m) => <option key={m.id} value={m.id}>{m.layer} · {m.name}</option>)}
          </select>
          <div className="muted">{objects.length} 件物件</div>
        </div>
        <button className={`art-row ${wallMode ? 'on' : ''}`} onClick={() => { setSelId(WALL_ROW); setPick(null); }}>
          <span className="art-row-name">🧱 墙面（整张图）</span>
          <span className="art-row-tags">
            {wallDots.map(({ k, on }) => <span key={k} className={`art-dot${on ? ' on' : ' miss'}`}>{k}</span>)}
          </span>
        </button>
        {map.tokens.map((t) => (
          <button key={t.id} className={`art-row ${token?.id === t.id ? 'on' : ''}`} onClick={() => { setSelId(TOKEN_PREFIX + t.id); setPick(null); }}>
            <span className="art-row-name">🧍 {t.name}</span>
            <span className="art-row-tags">
              {t.art?.down && <span className="tag">正</span>}
              {t.art?.up && <span className="tag">背</span>}
              {t.art?.side && <span className="tag tag-front">侧</span>}
              {t.art?.height ? <span className="muted">{t.art.height}格</span> : null}
            </span>
          </button>
        ))}
        {objects.map((o) => {
          const g = map.groups?.find((x) => x.objectId === o.id);
          return (
            <button key={o.id} className={`art-row ${obj?.id === o.id ? 'on' : ''}`} onClick={() => { setSelId(o.id); setPick(null); }}>
              <span className="art-row-name">{o.icon} {o.name}</span>
              <span className="art-row-tags">
                {g?.texture && <span className="tag">顶</span>}
                {g?.texture?.frontMediaId && <span className="tag tag-front">立</span>}
                {o.artHeight ? <span className="muted">{o.artHeight}格</span> : <span className="muted">{o.height}m</span>}
              </span>
            </button>
          );
        })}
        {objects.length === 0 && <div className="hint">这张图还没有物件。先在「编辑」里画点东西。</div>}
      </aside>}

      <div className="art-center">
        {wallMode ? <WallShowcase skin={map.wallSkin} rev={texRev} />
          : token ? <TokenShowcase token={token} rev={texRev} />
          : obj ? <div className="art-showcase"><Showcase obj={obj} tex={tex} rev={texRev} /></div>
          : <div className="hint">选一件物件</div>}
        <div className="art-note">
          {wallMode
            ? '一段墙的预览，右边特意放了一扇窗一扇门：缺哪张素材，就在那个格子上画虚线框。端头按像素裁切，中段拉伸或平铺。'
            : token ? '脚底就是锚点：立绘底边对在脚印中心，高度按格算，朝西用侧面镜像。'
            : '左边是平面（对照），右边是假俯视，两张用同一个缩放。横向宽度两边必须一样——这就是「横向锁死脚印」。'}
        </div>
      </div>

      {(!narrow || showSlots) && <aside className="art-slots">
        {wallMode ? (
          <WallSlots map={map} pick={pick} setPick={setPick} images={images} choose={choose} />
        ) : token ? (
          <TokenSlots map={map} token={token} pick={pick} setPick={setPick} images={images} choose={choose} />
        ) : obj ? (
          <ObjectSlots map={map} obj={obj} tex={tex} pick={pick} setPick={setPick} images={images} choose={choose} />
        ) : (
          <div className="hint">选一件物件</div>
        )}
      </aside>}
      </div>
    </div>
  );
}

const WALL_LABEL: Partial<Record<PickSlot, string>> = { wall: '墙皮', 'wall-top': '墙顶', 'wall-door': '门扇', 'wall-window': '窗' };

/**
 * 墙面面板：四张并排的素材卡替代原来的七个等权槽位。
 * 缺哪张在卡上写着，选图面板就贴在卡片带下面——不用滚到面板最底再滚回来。
 */
function WallSlots({ map, pick, setPick, images, choose }: {
  map: GameMap; pick: PickSlot | null;
  setPick: (v: PickSlot | null) => void;
  images: PickImage[];
  choose: (id: string) => void;
}) {
  const world = useWorld();
  const skin = map.wallSkin;
  const media = (id?: string) => (id ? world.media.find((m) => m.id === id) : undefined);
  const filled = [skin?.mediaId, skin?.topMediaId, skin?.doorMediaId, skin?.windowMediaId].filter(Boolean).length;
  const missing = [
    skin?.mediaId ? null : '墙皮',
    skin?.topMediaId ? null : '墙顶',
    skin?.doorMediaId ? null : '门扇',
    skin?.windowMediaId ? null : '窗',
  ].filter(Boolean) as string[];
  const open = (slot: PickSlot) => setPick(pick === slot ? null : slot);
  const wallPicker = pick === 'wall' || pick === 'wall-top' || pick === 'wall-door' || pick === 'wall-window';
  return (
    <>
      <div className="art-head">
        <h3 className="art-title">🧱 墙面（整张图）</h3>
        <span className={`art-chip${missing.length ? ' warn' : ''}`}>
          {filled} / 4 张{missing.length ? `　缺${missing.join('、')}` : '　齐了'}
        </span>
      </div>

      <div className="art-strip">
        <MediaCard label="墙皮" media={media(skin?.mediaId)} selected={pick === 'wall'}
          onPick={() => open('wall')}
          clearTitle="摘掉整张墙皮（墙皮、墙顶、门扇、窗都回到空缺）"
          onClear={() => { setMapWallSkin(map.id, { mediaId: null }); setPick(null); }} />
        <MediaCard label="墙顶" media={media(skin?.topMediaId)} selected={pick === 'wall-top'}
          onPick={() => open('wall-top')}
          onClear={() => { setMapWallSkin(map.id, { topMediaId: null }); setPick(null); }} />
        <MediaCard label="门扇" media={media(skin?.doorMediaId)} selected={pick === 'wall-door'}
          onPick={() => open('wall-door')}
          onClear={() => { setMapWallSkin(map.id, { doorMediaId: null }); setPick(null); }} />
        <MediaCard label="窗" media={media(skin?.windowMediaId)} selected={pick === 'wall-window'}
          onPick={() => open('wall-window')}
          onClear={() => { setMapWallSkin(map.id, { windowMediaId: null }); setPick(null); }} />
      </div>

      <p className="art-hint">墙皮铺正面，墙顶铺墙厚；门扇盖门、窗盖玻璃。点卡片换图，右上角 × 摘掉。</p>

      {wallPicker && pick && (
        <div className="art-picker">
          <div className="art-picker-head">给「{WALL_LABEL[pick]}」选素材</div>
          <MediaGrid images={images} slot="wall" onPick={choose} />
        </div>
      )}

      <details className="art-fold">
        <summary>参数（一般不动）<span>立面高 {skin?.height ?? 1.6} · 端头 {skin?.cap ?? 24} · 平铺 {skin?.tile ?? 0}</span></summary>
        <div className="art-fold-body">
          <label className="art-field">立面高（格）
            <input className="art-num" type="number" step="0.1" min="0.2" max="6" disabled={!skin}
              value={skin?.height ?? 1.6}
              onChange={(e) => skin && setMapWallSkin(map.id, { height: Number(e.target.value) })} />
          </label>
          <div className="hint">默认 1.6 格。墙皮比这个高或矮，改这里。</div>
          <label className="art-field">端头宽（像素）
            <input className="art-num" type="number" step="1" min="0" max="512" disabled={!skin}
              value={skin?.cap ?? 24}
              onChange={(e) => skin && setMapWallSkin(map.id, { cap: Number(e.target.value) })} />
          </label>
          <div className="hint">素材左右各多少像素是转角细节，原样画；中间拉伸，填了平铺宽就改平铺。</div>
          <label className="art-field">平铺宽（像素）
            <input className="art-num" type="number" step="1" min="0" max="4096" disabled={!skin}
              value={skin?.tile ?? 0}
              onChange={(e) => skin && setMapWallSkin(map.id, { tile: Number(e.target.value) })} />
          </label>
          <div className="hint">填 0 = 中间拉伸。填一个像素宽 = 中间按这块宽度平铺、保持比例——长墙上的砖才不会被拉宽。素材要能左右拼接。</div>
        </div>
      </details>
    </>
  );
}

/** 物件面板：三张卡（顶视图 / 立面图 / 影子层）+ 折叠的数值参数。 */
function ObjectSlots({ map, obj, tex, pick, setPick, images, choose }: {
  map: GameMap; obj: MapObject;
  tex?: { mediaId: string; fit?: TextureFit; frontMediaId?: string; rotate?: TextureRotation; flipX?: boolean };
  pick: PickSlot | null;
  setPick: (v: PickSlot | null) => void;
  images: PickImage[];
  choose: (id: string) => void;
}) {
  const world = useWorld();
  const media = (id?: string) => (id ? world.media.find((m) => m.id === id) : undefined);
  const fit = tex?.fit ?? 'fill';
  const textureGroupId = map.groups?.find((g) => g.objectId === obj.id)?.id;
  const open = (slot: PickSlot) => setPick(pick === slot ? null : slot);
  const picking = pick === 'top' || pick === 'front' || pick === 'shadow';
  return (
    <>
      <h3 className="art-title">{obj.icon} {obj.name}</h3>

      <div className="art-strip">
        <MediaCard label="顶视图" media={media(tex?.mediaId)} selected={pick === 'top'}
          onPick={() => open('top')}
          clearTitle="清掉整个外观（顶视图 + 立面图）"
          onClear={() => { clearObjectTexture(map.id, obj.id); setPick(null); }} />
        <MediaCard label="立面图" media={media(tex?.frontMediaId)} selected={pick === 'front'}
          onPick={() => open('front')}
          onClear={() => { setObjectFrontTexture(map.id, obj.id, null); setPick(null); }} />
        <MediaCard label="影子层" media={media(obj.shadow?.mediaId)} selected={pick === 'shadow'}
          onPick={() => open('shadow')}
          onClear={() => { setObjectShadow(map.id, obj.id, { mediaId: null }); setPick(null); }} />
      </div>

      <p className="art-hint">顶视图铺在顶面；给了立面图才立起来。影子层是脚底一条软影，没有就画椭圆。</p>

      {picking && pick && (
        <div className="art-picker">
          <div className="art-picker-head">给「{pick === 'top' ? '顶视图' : pick === 'front' ? '立面图' : '影子层'}」选素材</div>
          <MediaGrid images={images} slot={SLOT_OF[pick]} onPick={choose} />
        </div>
      )}

      <details className="art-fold">
        <summary>参数（一般不动）<span>立面高 {obj.artHeight ?? '自动'} · 铺法 {fit === 'fill' ? '拉伸' : '保比例'}</span></summary>
        <div className="art-fold-body">
          <label className="art-field">立面高（格）
            <input className="art-num" type="number" step="0.1" min="0" max="6"
              value={obj.artHeight ?? ''} placeholder={String(Math.min(6, Math.round(obj.height * 0.75 * 10) / 10))}
              onChange={(e) => setObjectArtHeight(map.id, obj.id, e.target.value === '' ? null : Number(e.target.value))} />
          </label>
          <div className="hint">物理高度 {obj.height}m；画出来多高由这里定，和物理高度脱钩，上限 6 格。</div>
          <label className="art-field">铺法
            <select value={fit} disabled={!tex}
              onChange={(e) => tex && setObjectTexture(map.id, obj.id, tex.mediaId, e.target.value as TextureFit)}>
              <option value="fill">拉伸铺满</option>
              <option value="contain">保持比例</option>
            </select>
          </label>
          <label className="art-field">方向
            <select value={tex?.rotate ?? 0} disabled={!tex || !textureGroupId}
              onChange={(e) => textureGroupId && setCellGroupOrientation(map.id, textureGroupId, { rotate: Number(e.target.value) as TextureRotation })}>
              {TEXTURE_ROTATIONS.map((r) => <option key={r} value={r}>{r}°</option>)}
            </select>
          </label>
          <label className="art-field">镜像
            <input type="checkbox" checked={!!tex?.flipX} disabled={!tex || !textureGroupId}
              onChange={(e) => textureGroupId && setCellGroupOrientation(map.id, textureGroupId, { flipX: e.target.checked })} />
          </label>
          {obj.shadow && (
            <div className="art-triple">
              <label>横移<input className="art-num" type="number" step="0.01" value={obj.shadow.dx ?? 0}
                onChange={(e) => setObjectShadow(map.id, obj.id, { dx: Number(e.target.value) })} /></label>
              <label>下移<input className="art-num" type="number" step="0.01" value={obj.shadow.dy ?? 0.02}
                onChange={(e) => setObjectShadow(map.id, obj.id, { dy: Number(e.target.value) })} /></label>
              <label>高<input className="art-num" type="number" step="0.05" value={obj.shadow.h ?? 0.35}
                onChange={(e) => setObjectShadow(map.id, obj.id, { h: Number(e.target.value) })} /></label>
            </div>
          )}
        </div>
      </details>
    </>
  );
}

const TOKEN_LABEL: Partial<Record<PickSlot, string>> = { 'tok-down': '正面', 'tok-up': '背面', 'tok-side': '侧面' };

/** 棋子面板：三张卡（正/背/侧）+ 走图折叠 + 参数折叠；选图同样按用途筛。 */
function TokenSlots({ map, token, pick, setPick, images, choose }: {
  map: GameMap; token: Token; pick: PickSlot | null;
  setPick: (v: PickSlot | null) => void;
  images: PickImage[];
  choose: (id: string) => void;
}) {
  const world = useWorld();
  const art = token.art;
  const media = (id?: string) => (id ? world.media.find((m) => m.id === id) : undefined);
  const open = (slot: PickSlot) => setPick(pick === slot ? null : slot);
  const walkDirs = ['down', 'up', 'side'] as const;
  const walkCount = walkDirs.filter((k) => art?.walk?.[k]).length;
  const picking = !!pick?.startsWith('tok-');
  // 立绘按「高度几格」画、宽度跟图片比例走：横图（比如 256×77 的床立面）当立绘会拉成好几格宽。
  // 不拦着，但要在卡片下面说清楚，别等它出现在地图上才发现。
  const drawnHeight = art?.height ?? 2;
  const wide = walkDirs
    .map((k) => ({ k, m: media(art?.[k]) }))
    .filter((x): x is { k: typeof walkDirs[number]; m: MediaMeta & { w: number; h: number } } => !!x.m?.w && !!x.m.h && x.m.w / x.m.h > 1.25)
    .map((x) => ({ ...x, cells: Math.round((drawnHeight * (x.m.w / x.m.h)) * 10) / 10 }));
  return (
    <>
      <h3 className="art-title">🧍 {token.name}</h3>

      <div className="art-strip">
        <MediaCard label="正面" media={media(art?.down)} selected={pick === 'tok-down'}
          onPick={() => open('tok-down')}
          onClear={() => { setTokenArt(map.id, token.id, { down: null }); setPick(null); }} />
        <MediaCard label="背面" media={media(art?.up)} selected={pick === 'tok-up'}
          onPick={() => open('tok-up')}
          onClear={() => { setTokenArt(map.id, token.id, { up: null }); setPick(null); }} />
        <MediaCard label="侧面" media={media(art?.side)} selected={pick === 'tok-side'}
          onPick={() => open('tok-side')}
          onClear={() => { setTokenArt(map.id, token.id, { side: null }); setPick(null); }} />
      </div>

      <p className="art-hint">正面朝南、背面朝北；只画朝东一张，朝西自动水平镜像。没有正面就退回圆盘。</p>
      {wide.map((w) => (
        <p key={w.k} className="art-warn">
          {w.k === 'down' ? '正面' : w.k === 'up' ? '背面' : '侧面'}用的是横图（{w.m.w}×{w.m.h}）：
          按 {drawnHeight} 格高画出来约 {w.cells} 格宽。立绘一般用竖图；真要用就先把「画出来多高」调小。
        </p>
      ))}

      {picking && pick && (
        <div className="art-picker">
          <div className="art-picker-head">
            {pick.startsWith('tok-walk-') ? '给走图选帧条' : `给「${TOKEN_LABEL[pick]}」选立绘`}
          </div>
          <MediaGrid images={images} slot="token" onPick={choose} />
        </div>
      )}

      <details className="art-fold">
        <summary>走图（横向帧条）<span>{walkCount ? `${walkCount} / 3 张` : '没设'} · {art?.walk?.cols ?? 4} 帧 / {art?.walk?.fps ?? 8} fps</span></summary>
        <div className="art-fold-body">
          {walkDirs.map((k) => (
            <div key={k} className="art-walk-row">
              <span>{k === 'down' ? '正面' : k === 'up' ? '背面' : '侧面'}</span>
              <span className="muted">{media(art?.walk?.[k])?.name ?? '未设置'}</span>
              <button className="small" onClick={() => open(`tok-walk-${k}` as PickSlot)}>
                {pick === `tok-walk-${k}` ? '收起' : '选图'}
              </button>
              {art?.walk?.[k] && <button className="danger small" onClick={() => setTokenWalkSheet(map.id, token.id, k, null)}>摘掉</button>}
            </div>
          ))}
          <div className="art-triple">
            <label>帧数<input className="art-num" type="number" step="1" min="1" max="12" value={art?.walk?.cols ?? 4}
              onChange={(e) => setTokenWalkSettings(map.id, token.id, { cols: Number(e.target.value) })} /></label>
            <label>fps<input className="art-num" type="number" step="1" min="1" max="30" value={art?.walk?.fps ?? 8}
              onChange={(e) => setTokenWalkSettings(map.id, token.id, { fps: Number(e.target.value) })} /></label>
          </div>
          <div className="hint">每个方向一张横条，引擎按帧等分横切。没有走图时，走动只上下颠一颠。</div>
        </div>
      </details>

      <details className="art-fold">
        <summary>参数（一般不动）<span>画出来 {art?.height ?? 2} 格</span></summary>
        <div className="art-fold-body">
          <label className="art-field">画出来多高（格）
            <input className="art-num" type="number" step="0.1" min="0.5" max="6"
              value={art?.height ?? 2}
              onChange={(e) => setTokenArt(map.id, token.id, { height: Number(e.target.value) })} />
          </label>
          <div className="hint">脚底锚点不动。默认 2 格，和人物身高无关。</div>
        </div>
      </details>
    </>
  );
}

function TokenShowcase({ token, rev }: { token: Token; rev: number }) {
  const ref = useRef<HTMLCanvasElement>(null);
  useEffect(() => {
    const canvas = ref.current; if (!canvas) return;
    const dpr = window.devicePixelRatio || 1;
    const W = 320, H = 340;
    canvas.width = Math.round(W * dpr); canvas.height = Math.round(H * dpr);
    const ctx = canvas.getContext('2d'); if (!ctx) return;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    checker(ctx, W, H);
    const feetY = H - 50;
    // 脚底标记
    ctx.strokeStyle = 'rgba(255,209,102,.5)';
    ctx.lineWidth = 1;
    ctx.setLineDash([3, 3]);
    ctx.beginPath(); ctx.ellipse(W / 2, feetY, 28, 9, 0, 0, Math.PI * 2); ctx.stroke();
    ctx.setLineDash([]);
    const art = token.art;
    const scale = 3;
    const h = Math.min(6, art?.height ?? 2) * CS * scale;
    const dirs: ['down' | 'up' | 'side', string][] = [['down', '正'], ['up', '背'], ['side', '侧']];
    const shown = dirs.filter(([k]) => art?.[k]);
    if (shown.length === 0) {
      ctx.fillStyle = '#8d8a82';
      ctx.font = '13px system-ui, sans-serif';
      ctx.textAlign = 'center';
      ctx.fillText('还没有立绘：现在画的是圆盘', W / 2, H - 70);
      return;
    }
    // 有几张就并排几张，方便看三面是否同一套
    const slotW = W / shown.length;
    shown.forEach(([k, label], i) => {
      const img = textureImage(art![k]!);
      const cx = slotW * i + slotW / 2;
      const iw = img?.naturalWidth ?? 0, ih = img?.naturalHeight ?? 0;
      if (iw && ih) {
        const w = (h * iw) / ih;
        ctx.drawImage(img!, cx - w / 2, feetY - h, w, h);
      }
      ctx.fillStyle = '#8d8a82';
      ctx.font = '11px system-ui, sans-serif';
      ctx.textAlign = 'center';
      ctx.fillText(label, cx, H - 14);
    });
  }, [token, token.art?.down, token.art?.up, token.art?.side, token.art?.height, rev]);
  return <div className="art-prev"><div className="art-prev-label">立绘（脚底锚点）</div><canvas ref={ref} /></div>;
}

function WallShowcase({ skin, rev }: { skin?: WallSkin; rev: number }) {
  const ref = useRef<HTMLCanvasElement>(null);
  useEffect(() => {
    const canvas = ref.current; if (!canvas) return;
    const dpr = window.devicePixelRatio || 1;
    const W = 640, H = 420;
    canvas.width = Math.round(W * dpr); canvas.height = Math.round(H * dpr);
    const ctx = canvas.getContext('2d'); if (!ctx) return;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    checker(ctx, W, H);
    const scale = 2.6, y = 3;
    // 6 格：4 格墙 + 1 格窗 + 1 格门。缺哪张素材，就空出一个虚线框——
    // 不用切回地图，才知道「这套墙还差门扇」。
    const parts: ArchitectureFragment[] = [
      { x: 0, y, w: 4, h: 1, material: 'wall' },
      { x: 4, y, w: 1, h: 1, material: 'glass' },
      { x: 5, y, w: 1, h: 1, material: 'door' },
    ];
    ctx.save();
    ctx.translate(70, 40);
    ctx.scale(scale, scale);
    for (const part of parts) drawWallFragment(ctx, part, scale, 1, skin, (id) => textureImage(id));
    if (skin?.mediaId) {
      const wallH = (skin.height && skin.height > 0 ? Math.min(6, skin.height) : WALL_CELLS) * CS;
      const base = (y + 1) * CS;
      const holes = [
        !skin.windowMediaId ? { x: 4, label: '缺窗' } : null,
        !skin.doorMediaId ? { x: 5, label: '缺门扇' } : null,
      ].filter(Boolean) as Array<{ x: number; label: string }>;
      for (const hole of holes) {
        const x = hole.x * CS + CS * 0.08;
        ctx.save();
        ctx.fillStyle = 'rgba(0,0,0,.22)';
        ctx.strokeStyle = '#c8a165';
        ctx.lineWidth = 1 / scale;
        ctx.setLineDash([4 / scale, 4 / scale]);
        ctx.fillRect(x, base - wallH, CS * 0.84, wallH);
        ctx.strokeRect(x, base - wallH, CS * 0.84, wallH);
        ctx.setLineDash([]);
        ctx.fillStyle = '#d3b27c';
        ctx.font = `${12 / scale}px system-ui, sans-serif`;
        ctx.textAlign = 'center';
        ctx.fillText(hole.label, x + CS * 0.42, base - wallH / 2);
        ctx.restore();
      }
    }
    ctx.restore();
    if (!skin) {
      ctx.fillStyle = '#8d8a82';
      ctx.font = '13px system-ui, sans-serif';
      ctx.fillText('还没有墙皮：这是现在的色块墙', 24, H - 18);
    }
  }, [skin?.mediaId, skin?.cap, skin?.height, skin?.tile, skin?.doorMediaId, skin?.windowMediaId, rev]);
  return <div className="art-prev art-prev-wide"><div className="art-prev-label">墙立面（6 格长，含门和窗）</div><canvas ref={ref} /></div>;
}

function Showcase({ obj, tex, rev }: { obj: MapObject; tex?: { mediaId: string; fit?: TextureFit; opacity?: number; frontMediaId?: string; rotate?: TextureRotation; flipX?: boolean }; rev: number }) {
  const flatRef = useRef<HTMLCanvasElement>(null);
  const volRef = useRef<HTMLCanvasElement>(null);

  useEffect(() => {
    // 两张图用**同一个缩放**，这样横向宽度一眼能对上——「横向锁死脚印」才看得出来。
    const W = 320, H = 340, pad = 40;
    const g = isVolume(obj) ? volumeGeom(obj) : null;
    const bw = Math.max(1, obj.w * CS);
    const bh = g ? g.wallH + g.topH + CS * 0.25 : Math.max(1, obj.h * CS);
    const scale = Math.min(6, Math.max(0.4, Math.min((W - pad * 2) / bw, (H - pad * 2) / Math.max(1, bh))));

    const paint = (canvas: HTMLCanvasElement | null, draw: (ctx: CanvasRenderingContext2D) => void) => {
      if (!canvas) return;
      const dpr = window.devicePixelRatio || 1;
      canvas.width = Math.round(W * dpr); canvas.height = Math.round(H * dpr);
      const ctx = canvas.getContext('2d'); if (!ctx) return;
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      checker(ctx, W, H);
      draw(ctx);
    };
    const imageOf = (id: string) => textureImage(id);

    paint(flatRef.current, (ctx) => {
      ctx.save();
      ctx.translate((W - bw * scale) / 2, (H - Math.max(1, obj.h * CS) * scale) / 2);
      ctx.scale(scale, scale);
      ctx.translate(-obj.x * CS, -obj.y * CS);
      drawObject(ctx, obj, false, scale, scale, false, false, tex, imageOf);
      ctx.restore();
    });
    paint(volRef.current, (ctx) => {
      if (!g) {
        ctx.fillStyle = '#8d8a82';
        ctx.font = '13px system-ui, sans-serif';
        ctx.textAlign = 'center';
        ctx.fillText('这件没有高度，先填立面高', W / 2, H / 2);
        return;
      }
      const x0 = g.L, x1 = g.R;
      const y0 = g.base - g.wallH - g.topH, y1 = g.base + CS * 0.2;
      ctx.save();
      ctx.translate(W / 2 - ((x0 + x1) / 2) * scale, H / 2 - ((y0 + y1) / 2) * scale);
      ctx.scale(scale, scale);
      ctx.strokeStyle = 'rgba(255,209,102,.35)';
      ctx.lineWidth = 1 / scale;
      ctx.setLineDash([3 / scale, 3 / scale]);
      ctx.strokeRect(obj.x * CS, obj.y * CS, obj.w * CS, obj.h * CS);
      ctx.setLineDash([]);
      drawVolumeObject(ctx, obj, false, scale, 1, tex, imageOf);
      ctx.restore();
    });
  }, [obj, tex?.mediaId, tex?.frontMediaId, tex?.fit, tex?.rotate, tex?.flipX, obj.artHeight, obj.height, obj.w, obj.h, rev]);

  return (
    <>
      <div className="art-prev">
        <div className="art-prev-label">平面</div>
        <canvas ref={flatRef} />
      </div>
      <div className="art-prev">
        <div className="art-prev-label">假俯视</div>
        <canvas ref={volRef} />
      </div>
    </>
  );
}
