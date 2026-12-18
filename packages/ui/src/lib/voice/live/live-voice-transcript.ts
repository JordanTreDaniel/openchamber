import { LIMITS } from './realtime-protocol';

type Speaker = 'you' | 'voice';
type OpenLine = { id: string; endMs: number | null };
export type OpenLines = { you: OpenLine | null; voice: OpenLine | null };

type TranscriptStore = {
  appendTranscript: (kind: Speaker, text: string) => string;
  extendTranscript: (id: string, text: string) => void;
};

export const appendTranscriptDelta = (
  store: TranscriptStore,
  openLines: OpenLines,
  kind: Speaker,
  delta: string,
  endMs?: number,
): void => {
  const open = openLines[kind];
  const gap = open && endMs !== undefined && open.endMs !== null ? endMs - open.endMs : Number.POSITIVE_INFINITY;
  if (!open || gap > LIMITS.TURN_GAP_MS) {
    const id = store.appendTranscript(kind, delta);
    openLines[kind] = { id, endMs: endMs !== undefined ? endMs : null };
    return;
  }
  store.extendTranscript(open.id, delta);
  if (endMs !== undefined) open.endMs = endMs;
};
