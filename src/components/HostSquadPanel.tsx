// 主持台的小队面板：浮在地图左侧；和玩家端共用 SquadPanel。
import { useWorld } from '../core/store';
import { publicSquadOf } from '../runtime/sync';
import { SquadPanel } from './SquadPanel';
import { useModalEscape } from './useModalEscape';

export function HostSquadPanel({ onClose }: { onClose?: () => void }) {
  const world = useWorld();
  const cards = publicSquadOf(world);
  useModalEscape(!!onClose, () => onClose?.());
  return (
    <div className="host-squad-panel">
      <div className="map-squad-head">
        <b>小队面板</b>
        <span className="muted">鼠标划过角色名看详情 · 点技能展开</span>
        {onClose && <button className="small" onClick={onClose}>关闭</button>}
      </div>
      {cards.length === 0
        ? <div className="muted">队伍里还没有角色。</div>
        : <SquadPanel cards={cards} />}
    </div>
  );
}
