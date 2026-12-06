import { useId, type ReactNode } from 'react';

export function Row({ label, children }: { label: string; children: ReactNode }) {
  const id = useId();
  return (
    <div className="row" role="group" aria-labelledby={`${id}-label`}>
      <span className="row-label" id={`${id}-label`}>{label}</span>
      <span className="row-body">{children}</span>
    </div>
  );
}

export function Txt({ value, onChange, placeholder, list }: { value: string; onChange: (v: string) => void; placeholder?: string; list?: string }) {
  return <input value={value} placeholder={placeholder} list={list} onChange={(e) => onChange(e.target.value)} />;
}

export function Num({ value, onChange, step = 1, min, max, ariaLabel }: { value: number; onChange: (v: number) => void; step?: number; min?: number; max?: number; ariaLabel?: string }) {
  return (
    <input
      type="number" value={value} step={step} min={min} max={max} aria-label={ariaLabel}
      onChange={(e) => { const n = parseFloat(e.target.value); if (Number.isFinite(n)) onChange(n); }}
    />
  );
}

export function Area({ value, onChange, rows = 3, placeholder }: { value: string; onChange: (v: string) => void; rows?: number; placeholder?: string }) {
  return <textarea value={value} rows={rows} placeholder={placeholder} onChange={(e) => onChange(e.target.value)} />;
}

export function Check({ value, onChange, label }: { value: boolean; onChange: (v: boolean) => void; label: string }) {
  return (
    <label className="check">
      <input type="checkbox" checked={value} onChange={(e) => onChange(e.target.checked)} /> {label}
    </label>
  );
}

export function Section({ title, children, extra }: { title: string; children: ReactNode; extra?: ReactNode }) {
  return (
    <div className="section">
      <div className="section-head"><span>{title}</span>{extra}</div>
      {children}
    </div>
  );
}
