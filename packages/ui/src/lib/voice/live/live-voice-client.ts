

import type { StoreApi } from 'zustand';

import type { DirectoryStore } from '@/sync/child-store';
import { subscribeDirectoryForm, subscribeDirectorySessionMessages } from '@/sync/child-store';
import { subscribeSessionStatusTransitions } from '@/sync/global-session-status';
import { abortCurrentOperation } from '@/sync/session-actions';
import { useSessionUIStore } from '@/sync/session-ui-store';
import { getRuntimeKey } from '@/lib/runtime-switch';
import { runtimeFetch } from '@/lib/runtime-fetch';
import { afterDelay } from '@/lib/timing/afterDelay';
import { everyDelay } from '@/lib/timing/everyDelay';

import { useLiveVoiceStore, type VoiceBinding } from './live-voice-store';
import { appendTranscriptDelta, type OpenLines } from './live-voice-transcript';
import {
  HARD_JOB_TIMEOUT_MS,
  PROMPT_TIMEOUT_MS,
  mintResponseSchema,
  readLastAssistantMessage,
  readMessageIds,
  resolveDirectoryStore,
  resolveSendConfig,
  resolveSessionStatus,
  waitForIce,
  withTimeout,
} from './live-voice-runtime';
import {
  DATA_CHANNEL,
  DEFAULT_CLOSE_REASON,
  DEFAULT_INSTRUCTIONS,
  DEFAULT_VOICE,
  INBOUND,
  LIMITS,
  OUTBOUND,
  VOICE_MODEL,
  VOICE_SESSION_ENDPOINT,
  appendInputTurn,
  clampForAppend,
  chunkByBytes,
  describeProtocolError,
  encodeAppend,
  flattenForSpeech,
  isPromptableTask,
  normalizeTaskKey,
  parseInboundEvent,
  progressFragment,
  reconstructTask,
  tailForAppend,
  type AppendPayload,
  type InboundFrame,
  type InputTurn,
  type OutboundType,
} from './realtime-protocol';

type Job = {
  delegationId: string;
  seq: number;
  task: string;
  taskKey: string;
  sessionId: string;
  directory: string;

  buffer: string;

  baselineMessageIds: Set<string>;
  lastThinkingAt: number;
  lastCommentaryAt: number;
  lastSpokenText: string;

  sawStart: boolean;
  finished: boolean;

  interrupted: boolean;
  cancelers: Array<() => void>;
  unsubscribers: Array<() => void>;
};

type TeardownOptions = {

  error?: string;

  reason?: string;
};

class LiveVoiceClient {
  private pc: RTCPeerConnection | null = null;
  private dc: RTCDataChannel | null = null;
  private mic: MediaStream | null = null;
  private audio: HTMLAudioElement | null = null;

  private running = false;

  private inputTurns: InputTurn[] = [];
  private delegatedUpTo = 0;

  private activeJob: Job | null = null;
  private queue: Job[] = [];
  private delegationSeq = 0;
  private recentTasks: Array<{ key: string; at: number }> = [];

  private outbound: AppendPayload[] = [];
  private cancelOutboundTimer: (() => void) | null = null;
  private lastSentKey = '';

  private openLines: OpenLines = { you: null, voice: null };
  private statusUnsubscribers: Array<() => void> = [];

  private readonly store = useLiveVoiceStore;

  isRunning(): boolean {
    return this.running;
  }

  snapshot() {
    return {
      running: this.running,
      status: this.store.getState().status,
      transport: {
        pc: this.pc?.connectionState ?? null,
        dc: this.dc?.readyState ?? null,
      },
      micTracks: this.mic?.getTracks().map((track) => track.readyState) ?? [],
      activeJob: this.activeJob
        ? { id: this.activeJob.delegationId, task: this.activeJob.task, sawStart: this.activeJob.sawStart }
        : null,
      queued: this.queue.length,
      pendingOutbound: this.outbound.length,
    };
  }

  bind(binding: VoiceBinding | null): void {
    if (this.running) return;
    this.store.getState().setBinding(binding);
  }

  async start(): Promise<void> {
    if (this.running) return;

    const store = this.store.getState();
    const binding = store.binding;
    if (!binding) {
      store.setStatus('error');
      store.setError('No chat session is open. Open a session first — voice work runs in it.');
      store.appendTranscript('error', 'No chat session is bound.');
      return;
    }

    this.running = true;
    this.inputTurns = [];
    this.delegatedUpTo = 0;
    this.recentTasks = [];
    this.openLines = { you: null, voice: null };
    store.resetSession();
    store.setBinding(binding);
    store.setStatus('connecting');
    store.setRunning(true);

    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
      });
      this.mic = stream;

      const pc = new RTCPeerConnection();
      this.pc = pc;

      for (const track of stream.getTracks()) pc.addTrack(track, stream);

      pc.ontrack = (event) => {
        const remoteStream = event.streams?.[0] ?? new MediaStream([event.track]);
        this.attachAudio(remoteStream);
      };

      pc.onconnectionstatechange = () => {
        if (pc !== this.pc) return;
        const state = pc.connectionState;
        if (state === 'failed' || state === 'disconnected' || state === 'closed') {
          this.teardown({ error: 'The voice connection dropped. Press Reconnect.' });
        }
      };
      pc.oniceconnectionstatechange = () => {
        if (pc !== this.pc) return;
        const state = pc.iceConnectionState;
        if (state === 'failed' || state === 'closed') {
          this.teardown({ error: 'The voice connection was lost. Press Reconnect.' });
        }
      };

      const dc = pc.createDataChannel(DATA_CHANNEL);
      this.dc = dc;
      dc.onopen = () => {
        if (this.store.getState().status === 'connecting') this.store.getState().setStatus('listening');
      };
      dc.onclose = () => {
        if (dc !== this.dc) return;
        this.teardown({ error: 'The voice event channel closed. Press Reconnect.' });
      };
      dc.onmessage = (event) => this.handleInbound(event.data);

      const offer = await pc.createOffer();
      await pc.setLocalDescription(offer);
      await waitForIce(pc, LIMITS.ICE_TIMEOUT_MS);

      const sdp = pc.localDescription?.sdp ?? '';
      if (!sdp) {
        this.teardown({ error: 'The microphone offer could not be created.' });
        return;
      }

      const response = await runtimeFetch(VOICE_SESSION_ENDPOINT, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        directory: binding.directory,
        body: JSON.stringify({
          model: VOICE_MODEL,
          transport: { type: 'webrtc', sdp },
          session: {
            instructions: DEFAULT_INSTRUCTIONS,
            audio: { output: { voice: this.store.getState().voice || DEFAULT_VOICE } },

            delegation: { type: 'client' },
          },
        }),
      });

      const body: unknown = await response.json().catch(() => null);
      const parsed = mintResponseSchema.safeParse(body);
      const payload = parsed.success ? parsed.data : null;

      if (!response.ok) {
        const detail = payload?.message || payload?.error || `HTTP ${response.status}`;
        this.teardown({ error: `The voice session was refused: ${detail}` });
        return;
      }

      const answerSdp = payload?.data?.transport?.sdp;
      if (!answerSdp) {
        this.teardown({ error: 'The voice session returned no answer.' });
        return;
      }

      await pc.setRemoteDescription({ type: 'answer', sdp: answerSdp });

      this.store.getState().appendTranscript('marker', 'Voice session connected.');

      if (dc.readyState === 'open') this.store.getState().setStatus('listening');
    } catch (error) {
      const message = error instanceof Error && error.name === 'NotAllowedError'
        ? 'Microphone permission was denied. Allow it, then press Start again.'
        : `Could not start voice: ${error instanceof Error ? error.message : String(error)}`;
      this.teardown({ error: message });
    }
  }

  stop(): void {
    this.teardown({});
  }

  async reconnect(): Promise<void> {
    this.teardown({});
    this.store.getState().setStatus('idle');
    await this.start();
  }

  interruptForQuestion(): void {
    const job = this.activeJob;
    const question = this.store.getState().pendingQuestion;
    if (job) {
      this.enqueue(OUTBOUND.INSTRUCTIONS, job.delegationId,
        'Stop. The agent is waiting on a question in the panel; tell the user, then wait.');
      job.interrupted = true;
      this.finishJob(job);
    }
    if (question) {
      void abortCurrentOperation(question.sessionId).catch(() => undefined);
    }
    this.store.getState().setPendingQuestion(null);
    this.store.getState().appendTranscript('marker', 'Interrupted: the agent is waiting on a question.');
    if (this.running) this.store.getState().setStatus('listening');
  }

  clearTranscript(): void {
    this.store.getState().clearTranscript();
    this.openLines = { you: null, voice: null };
  }

  private attachAudio(stream: MediaStream): void {
    if (!this.audio) {
      const audio = document.createElement('audio');
      audio.autoplay = true;
      audio.dataset.liveVoiceRemote = '';
      audio.className = 'sr-only';
      document.body.appendChild(audio);
      this.audio = audio;
    }
    this.audio.srcObject = stream;
    this.audio.muted = false;
    this.audio.volume = 1;
    void this.audio.play().catch((err: unknown) => {
      // Autoplay can require a gesture; pressing Start is one, so a rejection
      // here means the browser still refused. The panel's status pill says
      // connected, so nothing is silently lost — the user hears it after the
      // next click.
      console.warn('[live-voice] remote audio blocked:', err instanceof Error ? err.name : String(err));
      if (document.getElementById('lv-audio-unlock')) return;
      const button = document.createElement('button');
      button.id = 'lv-audio-unlock';
      button.textContent = 'Enable voice audio';
      button.style.position = 'fixed';
      button.style.bottom = '24px';
      button.style.right = '24px';
      button.style.zIndex = '99999';
      button.style.background = '#1f2937';
      button.style.color = '#f9fafb';
      button.style.padding = '10px 16px';
      button.style.borderRadius = '8px';
      button.style.border = 'none';
      button.style.cursor = 'pointer';
      button.onclick = () => {
        void this.audio?.play().then(() => {
          button.remove();
        }).catch((retryErr: unknown) => {
          console.warn('[live-voice] remote audio still blocked:', retryErr instanceof Error ? retryErr.name : String(retryErr));
        });
      };
      document.body.appendChild(button);
    });
  }

  private teardown(options: TeardownOptions): void {
    const wasRunning = this.running;
    this.running = false;

    this.finishAllJobs();

    if (this.cancelOutboundTimer) {
      this.cancelOutboundTimer();
      this.cancelOutboundTimer = null;
    }
    this.outbound = [];
    this.lastSentKey = '';

    for (const unsubscribe of this.statusUnsubscribers) {
      try {
        unsubscribe();
      // oxlint-disable-next-line no-empty
      } catch {
      }
    }
    this.statusUnsubscribers = [];

    if (this.mic) {
      for (const track of this.mic.getTracks()) {
        try {
          track.stop();
        // oxlint-disable-next-line no-empty
        } catch {
        }
      }
      this.mic = null;
    }

    if (this.dc) {
      const dc = this.dc;
      this.dc = null;
      dc.onopen = null;
      dc.onmessage = null;
      dc.onclose = null;
      try {
        dc.close();
      // oxlint-disable-next-line no-empty
      } catch {
      }
    }

    if (this.pc) {
      const pc = this.pc;
      this.pc = null;
      pc.onconnectionstatechange = null;
      pc.oniceconnectionstatechange = null;
      pc.ontrack = null;
      try {
        pc.close();
      // oxlint-disable-next-line no-empty
      } catch {
      }
    }

    if (this.audio) {
      this.audio.pause();
      this.audio.srcObject = null;
      this.audio.remove();
      this.audio = null;
    }

    this.inputTurns = [];
    this.delegatedUpTo = 0;
    this.openLines = { you: null, voice: null };

    const store = this.store.getState();
    store.setRunning(false);
    store.setExpiresAt(null);
    store.setPendingQuestion(null);

    if (options.error) {
      store.setError(options.error);
      store.setStatus('error');
      store.appendTranscript('error', options.error);
      return;
    }
    store.setError(null);
    if (!wasRunning) return;
    if (options.reason) {
      store.setStatus('ended');
      store.appendTranscript('marker', `Voice session ended (${options.reason}).`);
      return;
    }
    store.setStatus('idle');
    store.appendTranscript('marker', 'Voice session stopped.');
  }

  private handleInbound(frame: InboundFrame): void {
    const event = parseInboundEvent(frame);
    if (!event) return;
    const store = this.store.getState();

    switch (event.type) {
      case INBOUND.STARTED: {
        if (event.expires_at !== undefined) store.setExpiresAt(event.expires_at);
        if (this.dc?.readyState === 'open') store.setStatus('listening');
        store.appendTranscript('marker', 'Voice session live.');
        return;
      }

      case INBOUND.CLOSED: {
        const reason = event.reason ?? DEFAULT_CLOSE_REASON;

        this.teardown({ reason });
        return;
      }

      case INBOUND.DELEGATION_CREATED: {
        this.handleDelegation(event.delegation?.id);
        return;
      }

      case INBOUND.INPUT_TRANSCRIPT: {
        const delta = event.delta ?? '';
        if (!delta) return;
        this.inputTurns = appendInputTurn(this.inputTurns, delta, event.start_ms, event.end_ms);
        appendTranscriptDelta(store, this.openLines, 'you', delta, event.end_ms);
        return;
      }

      case INBOUND.OUTPUT_TRANSCRIPT: {
        const delta = event.delta ?? '';
        if (!delta) return;
        appendTranscriptDelta(store, this.openLines, 'voice', delta, event.end_ms);
        return;
      }

      case INBOUND.ERROR: {

        const message = describeProtocolError(event);
        store.setError(message);
        store.appendTranscript('error', message);
        return;
      }

      default:
        return;
    }
  }

  private handleDelegation(delegationId: string | undefined): void {
    const store = this.store.getState();
    if (!delegationId) return;

    const { task, nextCursor } = reconstructTask(this.inputTurns, this.delegatedUpTo);
    this.delegatedUpTo = nextCursor;

    if (!isPromptableTask(task)) {
      store.appendTranscript('marker', 'Delegation with nothing behind it — nothing was prompted.');
      this.settleStatus();
      return;
    }

    const taskKey = normalizeTaskKey(task);
    if (this.isDuplicate(taskKey)) {
      store.appendTranscript('marker', 'Duplicate delegation in flight — ignored.');
      this.settleStatus();
      return;
    }
    this.rememberTask(taskKey);

    const binding = store.binding;
    if (!binding) {
      store.appendTranscript('error', 'No chat session is bound, so the request could not run.');
      store.setError('No chat session is bound.');
      this.settleStatus();
      return;
    }

    this.delegationSeq += 1;
    const directory = binding.directory;
    const job: Job = {
      delegationId,
      seq: this.delegationSeq,
      task,
      taskKey,
      sessionId: binding.sessionId,
      directory,
      buffer: '',
      baselineMessageIds: readMessageIds(directory, binding.sessionId),
      lastThinkingAt: 0,
      lastCommentaryAt: 0,
      lastSpokenText: '',
      sawStart: false,
      finished: false,
      interrupted: false,
      cancelers: [],
      unsubscribers: [],
    };

    store.appendTranscript('marker', `Delegated #${job.seq} — ${task.slice(0, 140)}`);
    store.setLastTask(task);

    this.enqueue(OUTBOUND.THINKING, delegationId, clampForAppend(task));

    this.queue.push(job);
    this.drainQueue();
  }

  private isDuplicate(taskKey: string): boolean {
    const now = Date.now();
    this.recentTasks = this.recentTasks.filter((entry) => now - entry.at < LIMITS.DUPLICATE_WINDOW_MS);
    const busy = Boolean(this.activeJob) || this.queue.length > 0;
    return busy && this.recentTasks.some((entry) => entry.key === taskKey);
  }

  private rememberTask(taskKey: string): void {
    this.recentTasks = this.recentTasks.filter((entry) => entry.key !== taskKey);
    this.recentTasks.push({ key: taskKey, at: Date.now() });
  }

  private drainQueue(): void {
    if (!this.running || this.activeJob || this.queue.length === 0) return;
    const job = this.queue.shift();
    if (!job) return;
    this.activeJob = job;
    void this.runJob(job);
  }

  private async runJob(job: Job): Promise<void> {
    const store = this.store.getState();
    store.setStatus('delegating');

    const childStore = resolveDirectoryStore(job.directory);
    if (!childStore) {
      this.failJob(job, 'This session\'s project is not loaded, so the request could not run.');
      return;
    }

    job.unsubscribers.push(subscribeDirectorySessionMessages(childStore, job.sessionId, () => {
      if (job.finished) return;
      const latest = readLastAssistantMessage(childStore, job.sessionId);
      if (!latest || job.baselineMessageIds.has(latest.id)) return;
      if (latest.text === job.buffer) return;
      job.buffer = latest.text;
      this.maybeSpeakProgress(job);
    }));

    job.unsubscribers.push(subscribeDirectoryForm(childStore, job.sessionId, () => {
      this.notePendingQuestion(childStore, job.sessionId);
    }));
    this.notePendingQuestion(childStore, job.sessionId);

    job.unsubscribers.push(subscribeSessionStatusTransitions((sessionId, activeSessionIds) => {
      if (job.finished || sessionId !== job.sessionId) return;
      if (activeSessionIds.has(sessionId)) {
        job.sawStart = true;
        if (this.activeJob === job) this.store.getState().setStatus('working');
        return;
      }
      if (job.sawStart) this.completeTurn(job);
    }));

    job.cancelers.push(everyDelay(1000, () => {
      if (job.finished || !job.buffer.trim()) return;
      const now = Date.now();
      if (now - job.lastThinkingAt < LIMITS.THINKING_EVERY_MS) return;
      job.lastThinkingAt = now;
      this.enqueue(OUTBOUND.THINKING, job.delegationId, tailForAppend(job.buffer, 1200));
    }));

    job.cancelers.push(afterDelay(LIMITS.QUIESCENCE_MS, () => {
      if (job.finished || job.sawStart) return;
      const status = resolveSessionStatus(job.sessionId, job.directory);
      if (status === 'busy') {
        job.sawStart = true;
        this.store.getState().setStatus('working');
        return;
      }
      this.completeTurn(job);
    }));

    job.cancelers.push(afterDelay(HARD_JOB_TIMEOUT_MS, () => {
      if (job.finished) return;
      this.completeTurn(job);
    }));

    const sent = await this.postPrompt(job);
    if (!sent) return;

    const status = resolveSessionStatus(job.sessionId, job.directory);
    if (status === 'busy') {
      job.sawStart = true;
      this.store.getState().setStatus('working');
    }
  }

  private async postPrompt(job: Job): Promise<boolean> {
    const config = resolveSendConfig(job.sessionId);
    if (!config.providerID || !config.modelID) {
      this.failJob(job, 'No model is selected for this session, so the request could not run.');
      return false;
    }

    try {
      await withTimeout(
        useSessionUIStore.getState().sendMessage(
          job.task,
          config.providerID,
          config.modelID,
          config.agent,
          [],
          undefined,
          undefined,
          undefined,
          'normal',
          {
            target: { runtimeKey: getRuntimeKey(), sessionId: job.sessionId, directory: job.directory },
            sessionId: job.sessionId,
            directory: job.directory,
          },
        ),
        PROMPT_TIMEOUT_MS,
        'The prompt did not reach the agent.',
      );
      this.store.getState().setStatus('working');
      return true;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.failJob(job, `The prompt was not accepted: ${message}`);
      return false;
    }
  }

  private completeTurn(job: Job): void {
    if (job.finished) return;

    const childStore = resolveDirectoryStore(job.directory);
    const latest = childStore ? readLastAssistantMessage(childStore, job.sessionId) : null;
    const fromStore = latest && !job.baselineMessageIds.has(latest.id) ? latest.text : '';
    const spokenAnswer = flattenForSpeech(fromStore || job.buffer);

    this.finishJob(job);

    if (job.interrupted) {
      this.settleStatus();
      return;
    }

    if (!spokenAnswer) {

      this.enqueue(OUTBOUND.COMMENTARY, job.delegationId, 'That is done.');
      this.store.getState().appendTranscript('spoken', 'That is done.');
      this.settleStatus();
      return;
    }

    if (spokenAnswer !== job.lastSpokenText) {
      for (const chunk of chunkByBytes(spokenAnswer, LIMITS.CHUNK_BYTES)) {
        this.enqueue(OUTBOUND.COMMENTARY, job.delegationId, clampForAppend(chunk));
      }
      this.store.getState().appendTranscript('spoken', spokenAnswer);
    }
    this.settleStatus();
  }

  private failJob(job: Job, message: string): void {
    this.finishJob(job);
    const store = this.store.getState();
    store.setError(message);
    store.appendTranscript('error', message);
    this.settleStatus();
  }

  private finishJob(job: Job): void {
    if (job.finished) return;
    job.finished = true;
    for (const cancel of job.cancelers) cancel();
    job.cancelers = [];
    for (const unsubscribe of job.unsubscribers) {
      try {
        unsubscribe();
      // oxlint-disable-next-line no-empty
      } catch {
      }
    }
    job.unsubscribers = [];
    if (this.activeJob === job) this.activeJob = null;
    this.drainQueue();
  }

  private finishAllJobs(): void {
    for (const job of this.queue) this.finishJob(job);
    this.queue = [];
    if (this.activeJob) this.finishJob(this.activeJob);
    this.activeJob = null;
  }

  private settleStatus(): void {
    if (!this.running) return;

    if (this.activeJob) return;
    const status = this.store.getState().status;
    if (status === 'working' || status === 'delegating') {
      this.store.getState().setStatus('listening');
    }
  }

  private maybeSpeakProgress(job: Job): void {
    const now = Date.now();
    if (now - job.lastCommentaryAt < LIMITS.COMMENTARY_EVERY_MS) return;
    const fragment = progressFragment(job.buffer);
    if (!fragment || fragment.length < LIMITS.MIN_SPOKEN_CHARS || fragment === job.lastSpokenText) return;
    job.lastCommentaryAt = now;
    job.lastSpokenText = fragment;
    this.enqueue(OUTBOUND.COMMENTARY, job.delegationId, clampForAppend(fragment));
  }

  private notePendingQuestion(childStore: StoreApi<DirectoryStore>, sessionId: string): void {
    const forms = childStore.getState().form[sessionId] ?? [];
    const first = forms[0];
    if (!first) {
      if (this.store.getState().pendingQuestion?.sessionId === sessionId) {
        this.store.getState().setPendingQuestion(null);
      }
      return;
    }
    const existing = this.store.getState().pendingQuestion;
    if (existing && existing.formId === first.id) return;
    this.store.getState().setPendingQuestion({
      sessionId,
      formId: String(first.id),
      title: first.title || 'The agent is waiting on a question.',
      at: Date.now(),
    });
  }

  private enqueue(type: OutboundType, delegationId: string, content: string): void {
    if (!this.running) return;
    const trimmed = clampForAppend(content);
    if (!trimmed) return;
    const key = `${type}\u0000${trimmed}`;
    if (key === this.lastSentKey) return;
    this.outbound.push({ type, delegation_id: delegationId, content: trimmed });
    this.scheduleOutbound();
  }

  private scheduleOutbound(): void {
    if (this.cancelOutboundTimer || this.outbound.length === 0) return;
    this.cancelOutboundTimer = afterDelay(LIMITS.APPEND_GAP_MS, () => {
      this.cancelOutboundTimer = null;
      this.flushOne();
      this.scheduleOutbound();
    });
  }

  private flushOne(): void {
    const next = this.outbound.shift();
    if (!next) return;
    const dc = this.dc;
    if (!dc || dc.readyState !== 'open') {
      this.outbound = [];
      return;
    }
    try {
      dc.send(encodeAppend(next));
      this.lastSentKey = `${next.type}\u0000${next.content}`;
    } catch (error) {
      this.store.getState().appendTranscript('error',
        `Could not reach the voice session: ${error instanceof Error ? error.message : String(error)}`);
      this.outbound = [];
    }
  }
}

let client: LiveVoiceClient | null = null;

export const getLiveVoiceClient = (): LiveVoiceClient => {
  if (!client) {
    client = new LiveVoiceClient();

    if ('window' in globalThis) {
      window.addEventListener('beforeunload', () => client?.stop());
    }
  }
  return client;
};

declare global {
  interface Window {

    openchamberLiveVoice?: { snapshot: () => ReturnType<LiveVoiceClient['snapshot']> };
  }
}

if ('window' in globalThis) {
  window.openchamberLiveVoice = {
    snapshot: () => getLiveVoiceClient().snapshot(),
  };
}
