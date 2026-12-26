const UNLOCK_BUTTON_ID = 'lv-audio-unlock';
const UNLOCK_BUTTON_TEXT = 'Enable voice audio';

export function createRemoteAudioElement(): HTMLAudioElement {
  const audio = document.createElement('audio');
  audio.autoplay = true;
  audio.dataset.liveVoiceRemote = '';
  audio.className = 'sr-only';
  document.body.appendChild(audio);
  return audio;
}

function showUnlockButton(audio: HTMLAudioElement): void {
  if (document.getElementById(UNLOCK_BUTTON_ID)) return;
  const button = document.createElement('button');
  button.id = UNLOCK_BUTTON_ID;
  button.textContent = UNLOCK_BUTTON_TEXT;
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
    void audio.play().then(() => {
      button.remove();
    }).catch((retryError) => {
      console.warn('[live-voice] remote audio still blocked:', retryError instanceof Error ? retryError.name : String(retryError));
    });
  };
  document.body.appendChild(button);
}

export function attachRemoteAudio(audio: HTMLAudioElement, stream: MediaStream): void {
  audio.srcObject = stream;
  audio.muted = false;
  audio.volume = 1;
  void audio.play().catch((error) => {
    console.warn('[live-voice] remote audio blocked:', error instanceof Error ? error.name : String(error));
    showUnlockButton(audio);
  });
}
