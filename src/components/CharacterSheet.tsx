// 旧跑团房间「角色预览 / 技能窗」的行为版：先看人，再看技能，再展开技能全文。
// 只吃 PublicSquadCard/PublicSkill，玩家端不会因此带上完整技能库。
import { useState } from 'react';
import type { PublicSkill, PublicSquadCard } from '../core/types';
import { groupPublicSkills } from '../core/skillTree';
import { ATTRS } from '../rules/interaction';

function avatarText(name: string): string {
  return name.slice(0, 1);
}

/** 旧房间的技能说明会先转纯文本；这里不做 dangerouslySetInnerHTML。 */
function plain(value: string | undefined): string {
  if (!value) return '';
  if (typeof DOMParser === 'undefined') return value.replace(/<[^>]*>/g, '');
  return new DOMParser().parseFromString(value, 'text/html').body.textContent ?? '';
}

function Metric({ label, value }: { label: string; value: string | undefined }) {
  return <div className="sheet-metric"><span>{label}</span><b>{value?.trim() || '—'}</b></div>;
}

function SkillDetail({ skill }: { skill: PublicSkill }) {
  const groups = groupPublicSkills([skill]);
  const group = groups[0]?.groups[0];
  return (
    <div className="sheet-skill-detail">
      <div className="sheet-skill-detail-head">
        <div>
          <b>{skill.name}</b>
          <span className="muted"> · {skill.orientation ?? group?.name ?? skill.group}</span>
          {!!skill.tags?.length && <div className="sheet-skill-tags">{skill.tags.join(' · ')}</div>}
        </div>
        <span className="badge">ME {skill.me}</span>
      </div>
      <div className="sheet-metrics">
        <Metric label="ME" value={String(skill.me)} />
        <Metric label="范围" value={skill.range} />
        <Metric label="判定" value={skill.judge} />
        <Metric label="目标" value={skill.target} />
        <Metric label="延时" value={skill.delay} />
        <Metric label="持续" value={skill.duration} />
      </div>
      {plain(skill.summary) && <p className="sheet-skill-summary">{plain(skill.summary)}</p>}
      {plain(skill.detail) && <p className="sheet-skill-text">{plain(skill.detail)}</p>}
      {!plain(skill.summary) && !plain(skill.detail) && plain(skill.desc) && <p className="sheet-skill-text">{plain(skill.desc)}</p>}
      {plain(skill.enhancement) && (
        <div className="sheet-skill-block">
          <div className="sheet-skill-label">增幅</div>
          <div>{plain(skill.enhancement)}</div>
        </div>
      )}
      {!!skill.actions?.length && (
        <div className="sheet-skill-block">
          <div className="sheet-skill-label">动作</div>
          <ul className="sheet-skill-actions">
            {skill.actions.map((a, i) => <li key={`${a}-${i}`}>{plain(a)}</li>)}
          </ul>
        </div>
      )}
    </div>
  );
}

export function CharacterSheet({ card }: { card: PublicSquadCard }) {
  const [openSkill, setOpenSkill] = useState<string | null>(null);
  const tree = groupPublicSkills(card.skills);
  const hpPct = card.hpMax > 0 ? Math.max(0, Math.min(100, (card.hp / card.hpMax) * 100)) : 0;
  const mePct = (card.meMax ?? 0) > 0 ? Math.max(0, Math.min(100, ((card.me ?? 0) / card.meMax!) * 100)) : 0;
  return (
    <div className="character-sheet">
      <div className="sheet-head">
        {card.avatar ? <img className="sheet-avatar" src={card.avatar} alt="" /> : <span className="sheet-avatar sheet-avatar-empty">{avatarText(card.name)}</span>}
        <div className="sheet-head-text">
          <div className="sheet-name">{card.name}{card.dead && <span className="badge warn">死亡</span>}</div>
          <div className="sheet-tags">
            {card.pathway && <span className="chip on">{card.pathway}</span>}
            {card.sequence && <span className="chip">{card.sequence}</span>}
            {card.level !== undefined && <span className="chip">等级 {card.level}</span>}
            {card.tags.filter((t) => t !== card.pathway && t !== card.sequence).map((t) => <span key={t} className="chip">{t}</span>)}
          </div>
        </div>
      </div>

      <div className="sheet-vitals">
        <div className="sheet-vital">
          <span>HP</span>
          <span className="bar"><span className="bar-fill hp" style={{ width: `${hpPct}%` }} /></span>
          <b>{card.hp} / {card.hpMax}</b>
        </div>
        {card.me !== undefined && (
          <div className="sheet-vital">
            <span>ME</span>
            <span className="bar"><span className="bar-fill me" style={{ width: `${mePct}%` }} /></span>
            <b>{card.me}{card.meMax !== undefined ? ` / ${card.meMax}` : ''}</b>
          </div>
        )}
      </div>

      <div className="sheet-section">
        <div className="sheet-section-title">六维</div>
        <div className="sheet-attrs">
          {ATTRS.map((a) => (
            <div key={a} className="sheet-attr">
              <span>{a}</span>
              <b>{card.attributes?.[a] ?? 0}</b>
            </div>
          ))}
        </div>
      </div>

      {card.story && (
        <div className="sheet-section">
          <div className="sheet-section-title">背景故事</div>
          <div className="sheet-story">{plain(card.story)}</div>
        </div>
      )}

      {card.lifeSkill && (card.lifeSkill.title || card.lifeSkill.description) && (
        <div className="sheet-section">
          <div className="sheet-section-title">生活技能</div>
          <div className="sheet-life-skill">
            <b>{card.lifeSkill.title || '生活技能'}</b>
            {plain(card.lifeSkill.description) && <div>{plain(card.lifeSkill.description)}</div>}
          </div>
        </div>
      )}

      <div className="sheet-section">
        <div className="sheet-section-title">技能 <span className="muted">{card.skills.length}</span></div>
        {tree.length === 0
          ? <div className="muted">还没有技能快照。</div>
          : tree.map((path) => (
            <div key={path.pathway} className="sheet-skill-pathway">
              <div className="sheet-skill-pathway-head">{path.pathway}</div>
              {path.groups.map((group) => (
                <div key={group.name} className="sheet-skill-group">
                  <div className="sheet-skill-group-name">{group.name}</div>
                  {group.skills.map((skill) => (
                    <button
                      key={skill.id}
                      className={`sheet-skill-row ${openSkill === skill.id ? 'on' : ''}`}
                      onClick={() => setOpenSkill(openSkill === skill.id ? null : skill.id)}
                      aria-expanded={openSkill === skill.id}
                    >
                      <span className="sheet-skill-row-main">
                        <b>{skill.name}</b>
                        <span className="muted">{plain(skill.desc || skill.summary) || '—'}</span>
                      </span>
                      <span className="badge">ME {skill.me}</span>
                    </button>
                  ))}
                </div>
              ))}
            </div>
          ))}
        {openSkill && (() => {
          const skill = card.skills.find((s) => s.id === openSkill);
          return skill ? <SkillDetail skill={skill} /> : null;
        })()}
      </div>
    </div>
  );
}
