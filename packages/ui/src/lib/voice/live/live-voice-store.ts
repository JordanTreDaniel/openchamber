

import { create } from 'zustand';

import { LIMITS } from './realtime-protocol';

export type LiveVoiceStatus =

  | 'idle'

  | 'connecting'

  | 'listening'

  | 'delegating'

  | 'working'

  | 'ended'

  | 'error';

export type TranscriptKind = 'you' | 'voice' | 'agent' | 'spoken' | 'marker' | 'error';

export type TranscriptEntry = {
  id: string;
  kind: TranscriptKind;
  text: string;
  at: number;
};

type PendingQuestion = {
  sessionId: string;
  formId: string;
  title: string;
  at: number;
};

export type VoiceBinding = {
  sessionId: string;
  directory: string;
  title: string | null;
};

type LiveVoiceState = {
  status: LiveVoiceStatus;

  running: boolean;
  binding: VoiceBinding | null;

  agentName: string | null;
  voice: string;

  expiresAt: number | null;
  error: string | null;
  transcript: TranscriptEntry[];
  pendingQuestion: PendingQuestion | null;

  lastTask: string | null;

  setStatus: (status: LiveVoiceStatus) => void;
  setRunning: (running: boolean) => void;
  setBinding: (binding: VoiceBinding | null) => void;
  setAgentName: (agentName: string | null) => void;
  setVoice: (voice: string) => void;
  setExpiresAt: (expiresAt: number | null) => void;
  setError: (error: string | null) => void;
  setPendingQuestion: (question: PendingQuestion | null) => void;
  setLastTask: (task: string | null) => void;

  appendTranscript: (kind: TranscriptKind, text: string) => string;

  extendTranscript: (id: string, text: string) => void;
  clearTranscript: () => void;

  resetSession: () => void;
};

let entrySeq = 0;

const nextEntryId = (): string => {
  entrySeq += 1;
  return `lv-${Date.now().toString(36)}-${entrySeq}`;
};

type SessionResetState = Pick<
  LiveVoiceState,
  'status' | 'running' | 'expiresAt' | 'error' | 'transcript' | 'pendingQuestion' | 'lastTask'
>;

const initialSessionState: SessionResetState = {
  status: 'idle',
  running: false,
  expiresAt: null,
  error: null,
  transcript: [],
  pendingQuestion: null,
  lastTask: null,
};

export const useLiveVoiceStore = create<LiveVoiceState>()((set) => ({
  ...initialSessionState,
  binding: null,
  agentName: null,
  voice: 'marin',

  setStatus: (status) => set({ status }),
  setRunning: (running) => set({ running }),
  setBinding: (binding) => set({ binding }),
  setAgentName: (agentName) => set({ agentName }),
  setVoice: (voice) => set({ voice }),
  setExpiresAt: (expiresAt) => set({ expiresAt }),
  setError: (error) => set({ error }),
  setPendingQuestion: (question) => set({ pendingQuestion: question }),
  setLastTask: (lastTask) => set({ lastTask }),

  appendTranscript: (kind, text) => {
    const id = nextEntryId();
    set((state) => {
      const next = [...state.transcript, { id, kind, text, at: Date.now() }];
      return {
        transcript: next.length > LIMITS.MAX_TRANSCRIPT_ENTRIES
          ? next.slice(next.length - LIMITS.MAX_TRANSCRIPT_ENTRIES)
          : next,
      };
    });
    return id;
  },

  extendTranscript: (id, text) => {
    if (!text) return;
    set((state) => {
      let found = false;
      const transcript = state.transcript.map((entry) => {
        if (entry.id !== id) return entry;
        found = true;
        return { ...entry, text: entry.text + text };
      });
      return found ? { transcript } : state;
    });
  },

  clearTranscript: () => set({ transcript: [] }),

  resetSession: () => set({ ...initialSessionState }),
}));
