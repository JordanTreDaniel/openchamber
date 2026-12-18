

import { z } from 'zod';

export const VOICE_MODEL = 'gpt-live-1';

export const DATA_CHANNEL = 'oai-events';

export const VOICE_SESSION_ENDPOINT = '/api/experimental/voice/session';

export const DEFAULT_VOICE = 'marin';

export const INBOUND = {

  STARTED: 'session.started',

  CLOSED: 'session.closed',

  DELEGATION_CREATED: 'session.delegation.created',

  INPUT_TRANSCRIPT: 'session.input_transcript.delta',
  OUTPUT_TRANSCRIPT: 'session.output_transcript.delta',

  ERROR: 'error',
} as const;

export const OUTBOUND = {

  THINKING: 'session.thinking.append',

  COMMENTARY: 'session.commentary.append',

  INSTRUCTIONS: 'session.instructions.append',
} as const;

export type OutboundType = (typeof OUTBOUND)[keyof typeof OUTBOUND];

type CloseReason = 'close_requested' | 'expired' | 'content' | 'remote_hangup' | 'connection_lost';

export const DEFAULT_CLOSE_REASON: CloseReason = 'close_requested';

export const LIMITS = {

  APPEND_TOKENS: 500,

  APPEND_CHARS: 1400,

  APPEND_BYTES: 1400,

  CHUNK_BYTES: 400,

  APPEND_GAP_MS: 120,

  THINKING_EVERY_MS: 4000,

  COMMENTARY_EVERY_MS: 10000,

  PROGRESS_MAX_CHARS: 110,

  TURN_GAP_MS: 700,

  MIN_SPOKEN_CHARS: 12,

  ICE_TIMEOUT_MS: 4000,

  DUPLICATE_WINDOW_MS: 15000,

  QUIESCENCE_MS: 8000,

  MAX_TRANSCRIPT_ENTRIES: 200,
} as const;

export const DEFAULT_INSTRUCTIONS = [
  'You are the voice of a coding agent working in OpenChamber.',
  'Speak briefly and conversationally, one or two sentences at a time.',
  'When someone asks for work, delegate it rather than guessing at the answer.',
  'Never read out file paths, code, identifiers or long numbers; summarise them instead.',
  'While work is running, narrate progress in short fragments.',
  'Never invent results. If you do not know, say so.',
].join(' ');

type DelegationCreatedEvent = {
  type: typeof INBOUND.DELEGATION_CREATED;
  offset_ms?: number;
  delegation?: { id?: string; type?: string };
};

type TranscriptDeltaEvent = {
  type: typeof INBOUND.INPUT_TRANSCRIPT | typeof INBOUND.OUTPUT_TRANSCRIPT;
  delta?: string;
  start_ms?: number;
  end_ms?: number;
};

type SessionStartedEvent = {
  type: typeof INBOUND.STARTED;
  expires_at?: number;
};

type SessionClosedEvent = {
  type: typeof INBOUND.CLOSED;

  reason?: string;
};

type ProtocolErrorEvent = {
  type: typeof INBOUND.ERROR;
  error?: { code?: string; message?: string; param?: string };
};

type VoiceInboundEvent =
  | DelegationCreatedEvent
  | TranscriptDeltaEvent
  | SessionStartedEvent
  | SessionClosedEvent
  | ProtocolErrorEvent;

const sessionStartedEventSchema = z.object({
  type: z.literal(INBOUND.STARTED),
  expires_at: z.number().optional(),
});

const sessionClosedEventSchema = z.object({
  type: z.literal(INBOUND.CLOSED),
  reason: z.string().optional(),
});

const delegationCreatedEventSchema = z.object({
  type: z.literal(INBOUND.DELEGATION_CREATED),
  offset_ms: z.number().optional(),
  delegation: z.object({ id: z.string().optional(), type: z.string().optional() }).optional(),
});

const transcriptDeltaEventSchema = z.object({
  type: z.union([z.literal(INBOUND.INPUT_TRANSCRIPT), z.literal(INBOUND.OUTPUT_TRANSCRIPT)]),
  delta: z.string().optional(),
  start_ms: z.number().optional(),
  end_ms: z.number().optional(),
});

const protocolErrorEventSchema = z.object({
  type: z.literal(INBOUND.ERROR),
  error: z.object({
    code: z.string().optional(),
    message: z.string().optional(),
    param: z.string().optional(),
  }).optional(),
});

const inboundEventSchema: z.ZodType<VoiceInboundEvent> = z.union([
  sessionStartedEventSchema,
  sessionClosedEventSchema,
  delegationCreatedEventSchema,
  transcriptDeltaEventSchema,
  protocolErrorEventSchema,
]);

export type InboundFrame = string | ArrayBuffer | Blob | null;

export const parseInboundEvent = (frame: InboundFrame): VoiceInboundEvent | null => {
  const text = z.string().safeParse(frame);
  if (!text.success) return null;
  let decoded: unknown;
  try {
    decoded = JSON.parse(text.data);
  } catch {
    return null;
  }
  const event = inboundEventSchema.safeParse(decoded);
  return event.success ? event.data : null;
};

export const describeProtocolError = (event: ProtocolErrorEvent): string => {
  const code = event.error?.code?.trim();
  const message = event.error?.message?.trim();
  const param = event.error?.param?.trim();
  if (message && param) return `${message} (${param})`;
  if (message) return message;
  if (code) return `The voice session reported ${code}.`;
  return 'The voice session reported an error.';
};

export type AppendPayload = {
  type: OutboundType;
  delegation_id: string;
  content: string;
};

export const encodeAppend = (payload: AppendPayload): string => JSON.stringify(payload);

const encoder = new TextEncoder();

const byteLength = (text: string): number => encoder.encode(text).length;

export const chunkByBytes = (text: string, maxBytes: number): string[] => {
  const chunks: string[] = [];
  let current = '';
  let size = 0;
  for (const char of text) {
    const bytes = byteLength(char);
    if (size + bytes > maxBytes && current.length > 0) {
      chunks.push(current);
      current = '';
      size = 0;
    }
    current += char;
    size += bytes;
  }
  if (current.length > 0) chunks.push(current);
  return chunks;
};

export const clampForAppend = (text: string): string => {
  const trimmed = String(text ?? '').trim();
  if (!trimmed) return '';
  let chars = 0;
  let bytes = 0;
  let clamped = '';
  for (const char of trimmed) {
    const charBytes = byteLength(char);
    if (chars + 1 > LIMITS.APPEND_CHARS || bytes + charBytes > LIMITS.APPEND_BYTES) {
      return `${clamped.trimEnd()}…`;
    }
    clamped += char;
    chars += 1;
    bytes += charBytes;
  }
  return trimmed;
};

export const tailForAppend = (text: string, maxChars: number): string => {
  const trimmed = String(text ?? '').trim();
  if (trimmed.length <= maxChars) return trimmed;
  return trimmed.slice(trimmed.length - maxChars);
};

export const flattenForSpeech = (text: string): string => String(text ?? '')
  .replace(/```[a-zA-Z0-9]*\n?/g, ' ')
  .replace(/`+/g, '')
  .replace(/\*\*|__/g, '')
  .replace(/^\s*[-*+]\s+/gm, '')
  .replace(/^\s*#{1,6}\s+/gm, '')
  .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')

  .replace(/^\s*\|?[\s:|-]*-[\s:|-]*\|?\s*$/gm, ' ')
  .replace(/\s*\|\s*/g, ', ')
  .replace(/\s+/g, ' ')
  .trim();

export const progressFragment = (text: string): string => {
  const flat = flattenForSpeech(text);
  if (!flat) return '';
  const firstStop = flat.search(/[.!?]\s/);
  let fragment = firstStop > 20 ? flat.slice(0, firstStop + 1) : flat;
  if (fragment.length > LIMITS.PROGRESS_MAX_CHARS) {
    fragment = `${fragment.slice(0, LIMITS.PROGRESS_MAX_CHARS).replace(/[,;:\s]+\S*$/, '')}…`;
  }
  return fragment;
};

export type InputTurn = {
  text: string;
  startMs?: number;
  endMs?: number;
};

export const appendInputTurn = (
  turns: readonly InputTurn[],
  delta: string,
  startMs?: number,
  endMs?: number,
): InputTurn[] => {
  if (!delta) return [...turns];
  const current = turns[turns.length - 1];

  const gap = current && startMs !== undefined && current.endMs !== undefined
    ? startMs - current.endMs
    : current
      ? 0
      : Number.POSITIVE_INFINITY;
  if (!current || gap > LIMITS.TURN_GAP_MS) {
    return [...turns, { text: delta, startMs, endMs }];
  }
  const merged: InputTurn = { ...current, text: current.text + delta };
  if (endMs !== undefined) merged.endMs = endMs;
  return [...turns.slice(0, -1), merged];
};

const lastSubstantialTurn = (turns: readonly InputTurn[]): string => {
  for (let index = turns.length - 1; index >= 0; index -= 1) {
    const text = turns[index]?.text.trim() ?? '';
    if (text.length >= 3) return text;
  }
  return '';
};

type ReconstructedTask = { task: string; nextCursor: number };

export const reconstructTask = (
  turns: readonly InputTurn[],
  delegatedUpTo: number,
): ReconstructedTask => {
  const pending = turns.slice(delegatedUpTo);
  const task = pending.map((turn) => turn.text.trim()).filter(Boolean).join(' ').trim();
  return {
    task: task || lastSubstantialTurn(turns.slice(0, delegatedUpTo)),
    nextCursor: turns.length,
  };
};

export const normalizeTaskKey = (text: string): string => String(text ?? '')
  .toLowerCase()
  .replace(/[\p{P}\p{S}]+/gu, ' ')
  .replace(/\s+/g, ' ')
  .trim();

export const isPromptableTask = (text: string): boolean => /\p{L}|\p{N}/u.test(String(text ?? ''));
