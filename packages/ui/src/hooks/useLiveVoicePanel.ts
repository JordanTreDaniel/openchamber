import React from 'react';

import { getLiveVoiceClient } from '@/lib/voice/live/live-voice-client';
import type { TranscriptEntry, VoiceBinding } from '@/lib/voice/live/live-voice-store';
import { useGlobalSessionsStore } from '@/stores/useGlobalSessionsStore';

type ChatSelection = {
  sessionId: string | null;
  directory: string | null;
};

export const useLiveVoicePanel = (
  chat: ChatSelection,
  binding: VoiceBinding | null,
  running: boolean,
  transcript: readonly TranscriptEntry[],
): React.RefObject<HTMLElement | null> => {
  const scrollRef = React.useRef<HTMLElement | null>(null);

  React.useEffect(() => {
    if (running || binding || !chat.sessionId || !chat.directory) return;
    const title = useGlobalSessionsStore.getState().activeSessions
      .find((session) => session.id === chat.sessionId)?.title ?? null;
    getLiveVoiceClient().bind({
      sessionId: chat.sessionId,
      directory: chat.directory,
      title,
    });
  }, [binding, chat.directory, chat.sessionId, running]);

  React.useEffect(() => {
    const element = scrollRef.current;
    if (!element) return;
    element.scrollTop = element.scrollHeight;
  }, [transcript]);

  return scrollRef;
};
