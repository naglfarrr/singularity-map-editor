// 小队面板：列表 + 悬停/聚焦预览 + 完整资料 + 技能嵌套详情。
// 玩家端用抽屉，GM 端用弹窗；两边吃同一份 PublicSquadCard。
import { useEffect, useRef, useState } from 'react';
import type { PublicSquadCard } from '../core/types';
import { CharacterSheet } from './CharacterSheet';
import { useModalEscape } from './useModalEscape';

const HOVER_DELAY_MS = 180;

function hpLabel(card: PublicSquadCard): string {
  return `${card.hp}/${card.hpMax}`;
}

export function SquadPanel({ cards, ownId, onClose }: {
  cards: PublicSquadCard[];
  ownId?: string | null;
  onClose?: () => void;
}) {
  const [selected, setSelected] = useState<string | null>(ownId ?? cards[0]?.id ?? null);
  const hoverTimer = useRef<number | undefined>(undefined);

  useEffect(() => {
    if (selected && cards.some((c) => c.id === selected)) return;
    setSelected(ownId && cards.some((c) => c.id === ownId) ? ownId : cards[0]?.id ?? null);
  }, [cards, ownId, selected]);

  useEffect(() => () => { if (hoverTimer.current !== undefined) window.clearTimeout(hoverTimer.current); }, []);

  const preview = (id: string) => {
    if (hoverTimer.current !== undefined) window.clearTimeout(hoverTimer.current);
    hoverTimer.current = window.setTimeout(() => setSelected(id), HOVER_DELAY_MS);
  };

  const card = cards.find((c) => c.id === selected) ?? null;
  return (
    <div className="squad-panel">
      <div className="squad-list">
        <div className="squad-list-head">
          <b>小队</b><span className="muted">{cards.length} 人</span>
          {onClose && <button className="small" onClick={onClose}>关闭</button>}
        </div>
        {cards.map((c) => (
          <button
            key={c.id}
            className={`squad-row ${c.id === selected ? 'on' : ''} ${c.id === ownId ? 'mine' : ''}`}
            onMouseEnter={() => preview(c.id)}
            onFocus={() => preview(c.id)}
            onClick={() => setSelected(c.id)}
            aria-pressed={c.id === selected}
          >
            {c.avatar ? <img className="squad-avatar" src={c.avatar} alt="" /> : <span className="squad-avatar squad-avatar-empty">{c.name.slice(0, 1)}</span>}
            <span className="squad-row-text">
              <span className="squad-row-name">{c.name}{c.id === ownId && <span className="badge">我</span>}{c.dead && <span className="badge warn">死亡</span>}</span>
              <span className="squad-row-sub">{c.pathway ?? '未设定途径'}{c.sequence ? ` · ${c.sequence}` : ''}</span>
            </span>
            <span className="squad-row-vitals"><span>HP {hpLabel(c)}</span>{c.me !== undefined && <span>ME {c.me}</span>}</span>
          </button>
        ))}
      </div>
      <div className="squad-detail">
        {card ? <CharacterSheet key={card.id} card={card} /> : <div className="muted">队伍里还没有角色。</div>}
      </div>
    </div>
  );
}

export function CharacterPreviewModal({ cards, ownId, onClose }: {
  cards: PublicSquadCard[];
  ownId?: string | null;
  onClose: () => void;
}) {
  useModalEscape(true, onClose);
  return (
    <div className="modal-back" onClick={onClose}>
      <div className="modal squad-modal" onClick={(e) => e.stopPropagation()}>
        <SquadPanel cards={cards} ownId={ownId} onClose={onClose} />
      </div>
    </div>
  );
}
