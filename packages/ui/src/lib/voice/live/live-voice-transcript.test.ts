import { expect, test } from 'bun:test';

import { LIMITS } from './realtime-protocol';
import { useLiveVoiceStore } from './live-voice-store';
import { appendTranscriptDelta } from './live-voice-transcript';

test('transcript deltas extend their speaker row until a turn gap', () => {
  const store = useLiveVoiceStore;
  store.getState().resetSession();
  const openLines = { you: null, voice: null };

  appendTranscriptDelta(store.getState(), openLines, 'you', 'Hello', 100);
  const firstId = store.getState().transcript[0]?.id;
  appendTranscriptDelta(store.getState(), openLines, 'you', ' there', 100 + LIMITS.TURN_GAP_MS);

  expect(store.getState().transcript.map((entry) => entry.text)).toEqual(['Hello there']);
  expect(store.getState().transcript[0]?.id).toBe(firstId);

  appendTranscriptDelta(store.getState(), openLines, 'you', 'New turn', 101 + LIMITS.TURN_GAP_MS * 2);

  expect(store.getState().transcript.map((entry) => entry.text)).toEqual(['Hello there', 'New turn']);
  expect(store.getState().transcript[1]?.id).not.toBe(firstId);
});
