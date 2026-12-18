import type { StoreApi } from 'zustand';
import { z } from 'zod';

import { afterDelay } from '@/lib/timing/afterDelay';
import { flattenAssistantTextParts } from '@/lib/messages/messageText';
import type { DirectoryStore } from '@/sync/child-store';
import { getSyncChildStores } from '@/sync/sync-refs';
import { getSessionLastAssistantModel } from '@/sync/session-actions';
import { useConfigStore } from '@/stores/useConfigStore';
import { useContextStore } from '@/stores/contextStore';

import { useLiveVoiceStore } from './live-voice-store';

export const mintResponseSchema = z.object({
  data: z.object({ transport: z.object({ sdp: z.string().optional() }).optional() }).optional(),
  message: z.string().optional(),
  error: z.string().optional(),
});

export const HARD_JOB_TIMEOUT_MS = 5 * 60 * 1000;
export const PROMPT_TIMEOUT_MS = 30_000;

export const waitForIce = (pc: RTCPeerConnection, timeoutMs: number): Promise<void> => {
  if (pc.iceGatheringState === 'complete') return Promise.resolve();
  return new Promise((resolve) => {
    let cancelTimeout = () => {};
    const done = () => {
      cancelTimeout();
      pc.removeEventListener('icegatheringstatechange', check);
      resolve();
    };
    const check = () => {
      if (pc.iceGatheringState === 'complete') done();
    };
    cancelTimeout = afterDelay(timeoutMs, done);
    pc.addEventListener('icegatheringstatechange', check);
  });
};

export const withTimeout = async <T>(promise: Promise<T>, ms: number, message: string): Promise<T> => {
  let cancelTimeout = () => {};
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        cancelTimeout = afterDelay(ms, () => reject(new Error(message)));
      }),
    ]);
  } finally {
    cancelTimeout();
  }
};

export const resolveDirectoryStore = (directory: string): StoreApi<DirectoryStore> | null => {
  if (!directory) return null;
  try {
    return getSyncChildStores().getChild(directory) ?? null;
  } catch {
    return null;
  }
};

export const readMessageIds = (directory: string, sessionId: string): Set<string> => {
  const store = resolveDirectoryStore(directory);
  if (!store) return new Set();
  const messages = store.getState().message[sessionId] ?? [];
  return new Set(messages.map((message) => message.id));
};

export const readLastAssistantMessage = (
  store: StoreApi<DirectoryStore>,
  sessionId: string,
): { id: string; text: string } | null => {
  const state = store.getState();
  const messages = state.message[sessionId];
  if (!messages || messages.length === 0) return null;
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (message?.role !== 'assistant') continue;
    return { id: message.id, text: flattenAssistantTextParts(state.part[message.id] ?? []) };
  }
  return null;
};

export const resolveSessionStatus = (sessionId: string, directory: string): 'busy' | 'idle' => {
  const store = resolveDirectoryStore(directory);
  if (!store) return 'idle';
  const state = store.getState();
  const status = state.session_status[sessionId]?.type;
  if (status === 'busy' || status === 'retry') return 'busy';
  const messages = state.message[sessionId] ?? [];
  const last = messages[messages.length - 1];
  if (last?.role === 'assistant' && last.time.completed == null) {
    return 'busy';
  }
  return 'idle';
};

type SendConfig = {
  providerID: string | undefined;
  modelID: string | undefined;
  agent: string | undefined;
};

export const resolveSendConfig = (sessionId: string): SendConfig => {
  const lastUsed = getSessionLastAssistantModel(sessionId);
  const config = useConfigStore.getState();
  const agent = useLiveVoiceStore.getState().agentName
    ?? useContextStore.getState().getSessionAgentSelection(sessionId)
    ?? config.currentAgentName
    ?? undefined;
  return {
    providerID: lastUsed?.providerID ?? config.currentProviderId ?? undefined,
    modelID: lastUsed?.modelID ?? config.currentModelId ?? undefined,
    agent,
  };
};
