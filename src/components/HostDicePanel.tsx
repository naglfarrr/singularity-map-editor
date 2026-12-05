// GM 侧：同一套面板，但请求在本机结算并广播。
import { useState } from 'react';
import { update, useWorld } from '../core/store';
import { publicSquadOf, rollAsHost } from '../runtime/sync';
import type { DiceScale } from '../core/types';
import { DicePanel } from './DicePanel';

export function HostDicePanel() {
  const w = useWorld();
  const cards = publicSquadOf(w);
  const [actorId, setActorId] = useState<string | null>(w.party[0]?.id ?? null);
  const selectedId = w.party.some((p) => p.id === actorId) ? actorId : w.party[0]?.id ?? null;
  const scale = w.diceScale ?? 20;
  const setScale = (next: DiceScale) => update((d) => { d.diceScale = next; }, { history: false });
  return (
    <DicePanel
      mode="gm"
      cards={cards}
      selectedActorId={selectedId}
      onActorChange={setActorId}
      scale={scale}
      onScaleChange={setScale}
      records={w.diceRecords ?? []}
      onRequest={(request) => { rollAsHost({ ...request, actorPcId: selectedId }); }}
    />
  );
}
