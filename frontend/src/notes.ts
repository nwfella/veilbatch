// Local notes: the trader's own order inputs (side/size/limit) kept in this browser only.
// The chain stores only ciphertexts; these notes are a convenience so /portfolio can label
// "your own order". They are never sent anywhere.

export interface LocalNote {
  side: 'buy' | 'sell';
  amount: string;
  limit: string;
}

const KEY = 'vb.orderNotes.v1';

export function getNotes(): Record<string, LocalNote> {
  try {
    const raw = localStorage.getItem(KEY);
    return raw ? (JSON.parse(raw) as Record<string, LocalNote>) : {};
  } catch {
    return {};
  }
}

export function noteKey(batchId: bigint | string, index: number): string {
  return `${String(batchId)}:${index}`;
}

export function saveNote(batchId: bigint | string, index: number, note: LocalNote): void {
  const all = getNotes();
  all[noteKey(batchId, index)] = note;
  try {
    localStorage.setItem(KEY, JSON.stringify(all));
  } catch {
    /* storage full / blocked — notes are optional */
  }
}

// Per-batch settlement evidence (tx hashes) so the stepper can show proof after a reload.
const EV_KEY = 'vb.evidence.v1';

export function loadEvidence(batchId: string): Record<string, string[]> {
  try {
    const raw = localStorage.getItem(EV_KEY);
    const all = raw ? (JSON.parse(raw) as Record<string, Record<string, string[]>>) : {};
    return all[batchId] ?? {};
  } catch {
    return {};
  }
}

export function saveEvidence(batchId: string, ev: Record<string, string[]>): void {
  try {
    const raw = localStorage.getItem(EV_KEY);
    const all = raw ? (JSON.parse(raw) as Record<string, Record<string, string[]>>) : {};
    all[batchId] = ev;
    localStorage.setItem(EV_KEY, JSON.stringify(all));
  } catch {
    /* ignore */
  }
}
