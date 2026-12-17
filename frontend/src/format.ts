// Pure formatting + parsing helpers (no DOM, no chain).

export const STATE_NAMES = ['None', 'Open', 'Closed', 'Settling', 'Settled', 'Aborted'] as const;

export function stateName(s: number): string {
  return STATE_NAMES[s] ?? `State(${s})`;
}

/** Format an integer amount with `decimals` into a grouped decimal string (no float maths). */
export function fmtUnits(v: bigint, decimals = 6, dp = 2): string {
  const neg = v < 0n;
  const a = neg ? -v : v;
  const base = 10n ** BigInt(decimals);
  const whole = a / base;
  let frac = (a % base).toString().padStart(decimals, '0');
  if (dp <= 0) frac = '';
  else if (dp < decimals) frac = frac.slice(0, dp);
  else if (dp > decimals) frac = frac.padEnd(dp, '0');
  const w = whole.toString().replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  return `${neg ? '-' : ''}${w}${dp > 0 ? '.' + frac : ''}`;
}

/** Convenience: token amount at 6 dp. */
export function fmtAmount(v: bigint, dp = 2): string {
  return fmtUnits(v, 6, dp);
}

/** Price ticks (quote per base, 6 dp) -> "600.00". */
export function fmtPrice(ticks: bigint): string {
  return fmtUnits(ticks, 6, 2);
}

/** Ratio with SCALE 1e6 -> percent string, e.g. 740000 -> "74.00%". */
export function fmtPct(ratioE6: bigint): string {
  return (Number(ratioE6) / 10_000).toFixed(2) + '%';
}

export function shortAddr(a?: string): string {
  return !a ? '' : `${a.slice(0, 6)}…${a.slice(-4)}`;
}

export function shortHash(h?: string): string {
  return !h ? '' : `${h.slice(0, 8)}…${h.slice(-4)}`;
}

/** Strict decimal input -> base units (6 dp) or null. */
export function parseUnitsStrict(input: string, decimals = 6): bigint | null {
  const t = input.trim();
  if (t === '' || t === '.' || !/^\d*(\.\d{0,6})?$/.test(t)) return null;
  const [w, f = ''] = t.split('.');
  const frac = (f + '0'.repeat(decimals)).slice(0, decimals);
  try {
    return BigInt(w || '0') * 10n ** BigInt(decimals) + BigInt(frac || '0');
  } catch {
    return null;
  }
}

export function fmtCountdown(totalSecs: number): string {
  if (totalSecs <= 0) return '00:00';
  const m = Math.floor(totalSecs / 60);
  const s = totalSecs % 60;
  if (m >= 60) {
    const h = Math.floor(m / 60);
    return `${h}h ${String(m % 60).padStart(2, '0')}m`;
  }
  return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
}

export function shortTime(tsSec: number): string {
  try {
    return new Date(tsSec * 1000).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
  } catch {
    return String(tsSec);
  }
}
