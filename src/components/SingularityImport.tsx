// 主持人从主站导入角色卡：先读余额/创伤，再追加进队伍；若本场已绑定主站，同时挂进主站场次。
import { useState } from 'react';
import { toast, update, useWorld } from '../core/store';
import type { PC, World } from '../core/types';
import { addRecordParticipants } from '../rules/ledger';
import {
  addPcToMainSession, getCharacterBundle, loadCards, mapRemoteCard,
  readConfig, saveConfig, storedConfig, type RemoteCard,
} from '../runtime/singularity';

const COLORS = ['#e07a5f', '#81b29a', '#f2cc8f', '#3d85c6', '#b07cc6', '#e0a458'];
/** 主持人导入固定走这个主站，避免同一个 PAT 连到旧环境/测试环境。 */
const MAIN_API_BASE = 'https://singularity7.fun/api';

export function SingularityImport({ onClose }: { onClose: () => void }) {
  const w = useWorld();
  const active = (w.records ?? []).find((r) => r.status === 'scheduled');
  const [token, setToken] = useState(() => storedConfig().token);
  const [role, setRole] = useState<'gm' | 'player' | null>(null);
  const [cards, setCards] = useState<RemoteCard[]>([]);
  const [query, setQuery] = useState('');
  const [selected, setSelected] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [status, setStatus] = useState('');

  const existingCharacters = new Set(w.party.map((p) => p.source?.characterId).filter((x): x is string => !!x));
  const activePlayerIds = new Set((active?.participants ?? []).map((p) => w.party.find((x) => x.id === p.pcId)?.source?.playerId).filter((x): x is string => !!x));

  const q = query.trim().toLowerCase();
  const shownCards = q
    ? cards.filter((card) => `${card.name} ${card.playerName ?? ''} ${card.pathwayName ?? ''} ${card.sequenceName ?? ''}`.toLowerCase().includes(q))
    : cards;

  const connect = async () => {
    setBusy(true); setError(''); setStatus('');
    try {
      saveConfig({ baseUrl: MAIN_API_BASE, token });
      if (!readConfig()) throw new Error('主站 PAT 为空');
      const result = await loadCards();
      setRole(result.role);
      setSelected([]);
      setQuery('');
      if (result.role !== 'gm') {
        setCards([]);
        setError('同步记账和主持人导入都需要 GM 账号；这个 PAT 不是 GM');
        return;
      }
      setCards(result.cards);
      setStatus(`GM 连接成功，共 ${result.cards.length} 张角色卡`);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  const toggle = (id: string) => setSelected((prev) => prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id]);

  const importSelected = async () => {
    if (role !== 'gm') return setError('需要 GM PAT 才能导入并同步记账');
    if (!selected.length) return setError('先勾选要追加的角色');
    const activeRecord = active;
    if (activeRecord && !activeRecord.external) return setError('本场没有绑定主站场次；请先结束本场，再从主站开场');
    setBusy(true); setError(''); setStatus('');
    try {
      const usedPlayers = new Set(activePlayerIds);
      const usedCharacters = new Set(existingCharacters);
      let added = 0;
      for (const id of selected) {
        const card = cards.find((c) => c.id === id);
        if (!card) continue;
        if (usedCharacters.has(card.id)) { setError(`${card.name} 已经在队伍里`); break; }
        if (usedPlayers.has(card.playerId)) { setError(`${card.name}：同一玩家只能导入一个 PC`); break; }
        const bundle = await getCharacterBundle(card, role);
        const pc: PC = mapRemoteCard(bundle, COLORS[(w.party.length + added) % COLORS.length]);
        if (activeRecord?.external) {
          const version = await addPcToMainSession(pc, activeRecord.external.sessionId);
          update((d) => {
            d.party.push(pc);
            const record = d.records!.find((r) => r.id === activeRecord.id)!;
            if (record.external) record.external.version = version;
            addRecordParticipants(d as unknown as World, activeRecord.id, [pc.id]);
          });
        } else {
          update((d) => { d.party.push(pc); });
        }
        usedCharacters.add(card.id);
        usedPlayers.add(card.playerId);
        added += 1;
      }
      setSelected([]);
      if (added) {
        setStatus(`已追加 ${added} 个角色`);
        toast(`已从主站追加 ${added} 个角色`);
      }
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="modal-back" onClick={() => { if (!busy) onClose(); }}>
      <div className="modal sg-import" onClick={(e) => e.stopPropagation()}>
        <div className="modal-title">从主站导入角色卡</div>
        <div className="hint">主站地址固定为 {MAIN_API_BASE}。PAT 只保存在当前标签页的 sessionStorage，不会写进工程、邀请或日志。同步记账需要 GM 账号。</div>
        <div className="inline">
          <input aria-label="主站 API 地址（固定）" value={MAIN_API_BASE} readOnly />
          <input aria-label="主站 PAT" type="password" value={token} placeholder="pat_..." onChange={(e) => setToken(e.target.value)} />
          <button className="small" disabled={busy} onClick={() => void connect()}>连接并加载</button>
        </div>
        {status && <div className="hint">{status}</div>}
        {error && <div className="danger-text">{error}</div>}
        {cards.length > 0 && (
          <>
            <div className="sg-tools">
              <input className="sg-search" aria-label="搜索角色卡" value={query} placeholder="搜索角色名 / 玩家 / 途径 / 序列"
                onChange={(e) => setQuery(e.target.value)} />
              <span className="muted">{shownCards.length} / {cards.length}</span>
            </div>
            <div className="sg-cards">
              {shownCards.length === 0 && <div className="muted">没找到匹配的角色卡。</div>}
              {shownCards.map((card) => {
                const used = existingCharacters.has(card.id);
                return (
                  <label key={card.id} className={`sg-card ${used ? 'used' : ''}`}>
                    <input type="checkbox" disabled={used || busy} checked={selected.includes(card.id)} onChange={() => toggle(card.id)} />
                    <span className="sg-card-name">{card.name}</span>
                    <span className="muted">{card.playerName ?? card.playerId.slice(0, 8)} · {card.pathwayName ?? '未设定途径'} · v{card.version}</span>
                    {used && <span className="badge">已在队伍</span>}
                  </label>
                );
              })}
            </div>
          </>
        )}
        <div className="btns">
          <button className="small" disabled={busy || !selected.length} onClick={() => void importSelected()}>追加选中角色</button>
          <button className="small" disabled={busy} onClick={onClose}>完成</button>
        </div>
      </div>
    </div>
  );
}
