import { useState, type ReactNode } from 'react';
import { EXPLORER } from '../config';
import { shortHash } from '../format';

export type Tone = 'default' | 'accent' | 'ok' | 'warn' | 'danger' | 'info';

export function Chip({ tone = 'default', children, title }: { tone?: Tone; children: ReactNode; title?: string }) {
  return (
    <span className={`chip chip-${tone}`} title={title}>
      {children}
    </span>
  );
}

export function stateTone(state: number): Tone {
  return (['default', 'accent', 'warn', 'info', 'ok', 'danger'] as const)[state] ?? 'default';
}

export function HandleChip({ value, label }: { value?: string; label?: string }) {
  const [copied, setCopied] = useState(false);
  if (!value || /^0x0+$/.test(value)) return <span className="handle muted">—</span>;
  return (
    <button
      type="button"
      className="handle chip"
      title={`${label ? label + ': ' : ''}${value} (click to copy)`}
      onClick={() => {
        navigator.clipboard
          ?.writeText(value)
          .then(() => {
            setCopied(true);
            setTimeout(() => setCopied(false), 1200);
          })
          .catch(() => {});
      }}
    >
      <span aria-hidden>🔒</span>
      <span className="mono">{shortHash(value)}</span>
      {copied ? ' ✓' : ''}
    </button>
  );
}

export function TxLink({ hash, label }: { hash?: string; label?: string }) {
  if (!hash) return null;
  return (
    <a className="txlink mono" href={`${EXPLORER}/tx/${hash}`} target="_blank" rel="noreferrer" title={hash}>
      {label ?? shortHash(hash)} ↗
    </a>
  );
}

export function Spinner() {
  return <span className="spinner" aria-label="working" />;
}

export function Notice({ tone = 'info', children }: { tone?: 'info' | 'warn' | 'err' | 'ok'; children: ReactNode }) {
  if (tone === 'info') return <div className="notice">{children}</div>;
  if (tone === 'warn') return <div className="notice warn">{children}</div>;
  if (tone === 'err') return <div className="notice err">{children}</div>;
  return <div className="notice ok">{children}</div>;
}

export type StepState = 'idle' | 'active' | 'done' | 'error';

export interface StepDef {
  key: string;
  label: string;
  state: StepState;
  detail?: ReactNode;
}

export function Stepper({ steps }: { steps: StepDef[] }) {
  return (
    <ol className="stepper">
      {steps.map((s) => (
        <li key={s.key} className={`step ${s.state}`}>
          <span className={`dot ${s.state}`}>
            {s.state === 'done' ? '✓' : s.state === 'error' ? '!' : s.state === 'active' ? <Spinner /> : '·'}
          </span>
          <div className="stepbody">
            <div className="steplabel">{s.label}</div>
            {s.detail ? <div className="stepdetail small muted">{s.detail}</div> : null}
          </div>
        </li>
      ))}
    </ol>
  );
}

export function StatusLine({ status }: { status?: { tone: 'ok' | 'err' | 'info'; text: ReactNode } }) {
  if (!status) return null;
  const cls = status.tone === 'ok' ? 'ok' : status.tone === 'err' ? 'err' : '';
  return (
    <div className={`notice ${cls}`} role="status">
      {status.text}
    </div>
  );
}
