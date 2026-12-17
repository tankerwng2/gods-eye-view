import { createTextChat } from './textChat.js';
import { createLocalCapture, createLocalPlayback } from './localAudio.js';
import {
  DOWN_SAMPLE,
  UP_SAMPLE,
  createTurnDetector,
  decimate,
  fromBase64,
  toBase64,
  toInt16,
  wavBytes,
} from './localVoiceProtocol.js';

/** Everything the page may call; the model's own address and key stay on the server. */
export const LOCAL_VOICE_ROUTES = Object.freeze({
  status: '/api/local-voice/status',
  transcribe: '/api/local-voice/transcribe',
  speech: '/api/local-voice/speech',
  chat: '/api/local-voice/chat',
  realtime: '/api/local-voice/realtime',
});

/** ~700 ms at 24 kHz: the pre-roll keeps the first words after the turn gate fires. */
const PRE_ROLL_FRAMES = 35;
/** 48000 samples at 24 kHz is one second of speech. */
const SAMPLES_PER_MS = DOWN_SAMPLE / 1000;

/**
 * Voice that never leaves the machine: dictation, the text turn and the spoken
 * reply all go through the server's local routes. Without a model loaded for a
 * live talk it records a turn, sends the words to the same action tools the
 * cloud providers use, and reads the answer back; with one loaded it holds a
 * single open socket and can be interrupted mid-sentence.
 */
export function createLocalSession({
  emit = () => { },
  runAction,
  routes = LOCAL_VOICE_ROUTES,
  fetchImpl = (...args) => fetch(...args),
  WebSocketClass = globalThis.WebSocket,
  capture = (options) => createLocalCapture(options),
  play = null,
  createChat = createTextChat,
  sampleRate = DOWN_SAMPLE,
  detector = createTurnDetector,
  // A live answer refused because the previous one was still finishing is
  // retried on this scheduler; oMLX needs the gap to close the old response.
  retryAnswer = (run) => setTimeout(run, 400),
  signal,
  ...chatOptions
} = {}) {
  const turn = detector({ sampleRate });
  let mode = 'idle';
  let mic = null;
  let socket = null;
  let chat = null;
  let active = false;
  let preRoll = [];
  let recorded = [];
  let recording = false;
  let speaking = null;
  let replyItemId = null;
  let playedMs = 0;
  let answerPending = false;
  let answerRetried = false;

  const send = (message) => {
    if (socket?.readyState === 1) socket.send(JSON.stringify(message));
  };

  let playback = null;
  /**
   * Speakers appear on the first reply. A recorded answer arrives as WAV, a
   * live turn as raw 24 kHz samples, and the browser decodes only the first.
   */
  const output = (payload) => {
    playback ??= createLocalPlayback({ sampleRate: DOWN_SAMPLE });
    return payload instanceof Int16Array
      ? playback.playSamples(payload)
      : playback.playBytes(payload);
  };
  /** Decoding is async; the handle still stops the reply once it exists. */
  const track = (handle) => ({
    stop: () => Promise.resolve(handle).then((player) => player?.stop?.()),
  });
  const playAudio = play ?? output;

  async function loadStatus() {
    const response = await fetchImpl(routes.status);
    if (!response.ok)
      throw Error(`Local voice status failed (${response.status}).`);
    const status = await response.json();
    if (!status?.configured)
      throw Error(
        'Local voice is not configured: set GEV_LOCAL_VOICE_URL on the server.',
      );
    return status;
  }

  /** The reply arrives as text from the chat loop; here it becomes speech. */
  const speak = async (text) => {
    if (!active || !text.trim()) return;
    try {
      const response = await fetchImpl(routes.speech, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ text }),
      });
      if (!response.ok) {
        const reason = await response.text();
        emit({
          type: 'state',
          state: 'error',
          detail: `Local speech failed: ${reason}`,
        });
        return;
      }
      speaking = track(playAudio(new Uint8Array(await response.arrayBuffer())));
    } catch (error) {
      emit({
        type: 'state',
        state: 'error',
        detail: `Local speech failed: ${error.message}`,
      });
    }
  };

  const relay = (event) => {
    if (
      event?.type === 'transcript' &&
      event.role === 'assistant' &&
      // Only the closing round is the answer; earlier ones carry the same
      // opening sentence again, and reading both says it twice.
      !event.interim &&
      mode === 'half'
    )
      void speak(event.text);
    emit(event);
  };

  async function transcribeTurn() {
    const chunks = recorded;
    recorded = [];
    recording = false;
    const samples = chunks.reduce((total, chunk) => total + chunk.length, 0);
    if (!samples) return;
    const merged = new Int16Array(samples);
    let offset = 0;
    for (const chunk of chunks) {
      merged.set(chunk, offset);
      offset += chunk.length;
    }
    const pcm = decimate(merged, sampleRate, UP_SAMPLE);
    if (!pcm.length) return;
    emit({ type: 'state', state: 'executing' });
    const response = await fetchImpl(routes.transcribe, {
      method: 'POST',
      body: wavBytes(pcm, UP_SAMPLE),
    });
    const body = await response.text();
    if (!response.ok) {
      emit({
        type: 'state',
        state: 'error',
        detail: `Local dictation failed: ${body}`,
      });
      return;
    }
    const text = String(JSON.parse(body || '{}')?.text || '').trim();
    if (!active) return;
    emit({ type: 'state', state: 'listening' });
    if (!text) return;
    // The chat loop shows the user's words itself, as it does for typed turns.
    await chat.sendText(text);
  }

  function interrupt() {
    answerPending = false;
    answerRetried = false;
    speaking?.stop?.();
    speaking = null;
    send({ type: 'response.cancel' });
    if (replyItemId)
      send({
        type: 'conversation.item.truncate',
        item_id: replyItemId,
        content_index: 0,
        // How far the playback had reached when the user cut in.
        audio_end_ms: Math.max(0, Math.round(playedMs)),
      });
    emit({ type: 'interruption' });
  }

  function onFrame(frame) {
    if (!active) return;
    const samples = toInt16(frame);
    for (const event of turn.feed(samples)) {
      if (event.type === 'speech_started') {
        if (speaking) interrupt();
        if (mode === 'live') continue;
        recording = true;
        recorded = [...preRoll];
      }
      if (event.type !== 'speech_stopped') continue;
      // Half-duplex ends a turn here; a live talk tells the model to answer.
      if (mode === 'live') {
        answerPending = true;
        answerRetried = false;
        send({ type: 'input_audio_buffer.commit' });
        send({ type: 'response.create' });
      } else if (recording) void transcribeTurn();
    }
    if (mode === 'live') {
      send({ type: 'input_audio_buffer.append', audio: toBase64(samples) });
      return;
    }
    if (recording) recorded.push(samples);
    preRoll.push(samples);
    if (preRoll.length > PRE_ROLL_FRAMES) preRoll.shift();
  }

  function startLive(status) {
    mode = 'live';
    socket = new WebSocketClass(routes.realtime, ['realtime']);
    socket.onopen = () => {
      send({
        type: 'session.update',
        // The local endpoint refuses server-side turn detection, so the client
        // decides when a turn ends (see localVoiceProtocol.js).
        session: {
          modalities: ['text', 'audio'],
          voice: status.duplex?.voice || 'chelsie',
          turn_detection: null,
          input_audio_format: 'pcm16',
          output_audio_format: 'pcm16',
        },
      });
      emit({ type: 'state', state: 'listening' });
    };
    socket.onmessage = (event) => {
      let message = null;
      try {
        message = JSON.parse(event.data);
      } catch {
        return;
      }
      if (message.type === 'response.output_item.added') {
        replyItemId = message.item?.id || null;
        playedMs = 0;
      }
      if (message.type === 'response.audio.delta' && message.delta) {
        answerPending = false;
        answerRetried = false;
        const pcm = fromBase64(message.delta);
        playedMs += pcm.length / SAMPLES_PER_MS;
        speaking = track(playAudio(pcm));
      }
      if (message.type === 'input_audio_buffer.speech_started') interrupt();
      if (
        message.type === 'conversation.item.input_audio_transcription.completed'
      ) {
        const text = String(message.transcript || '').trim();
        if (text) emit({ type: 'transcript', role: 'user', text, final: true });
      }
      if (message.type === 'response.audio_transcript.done') {
        const text = String(message.transcript || '').trim();
        if (text)
          emit({ type: 'transcript', role: 'assistant', text, final: true });
      }
      if (message.type === 'error') {
        // The local endpoint answers with either shape, and only one carries the reason.
        const detail =
          message.error?.message || message.detail || 'the local model refused';
        // Interrupting a reply that was still finishing lands the new ask on a
        // busy endpoint: ask once more instead of going silent on the user.
        if (
          answerPending &&
          !answerRetried &&
          /already in progress/i.test(detail)
        ) {
          answerRetried = true;
          retryAnswer(() => {
            if (active && mode === 'live' && answerPending)
              send({ type: 'response.create' });
          });
          return;
        }
        answerPending = false;
        emit({ type: 'state', state: 'error', detail });
      }
    };
    socket.onerror = () =>
      emit({
        type: 'state',
        state: 'error',
        detail: 'Local voice socket failed.',
      });
    socket.onclose = () => {
      if (!active) return;
      emit({ type: 'state', state: 'idle', detail: 'Voice off' });
    };
  }

  return {
    capabilities: { costControls: false, pushToTalk: true },
    async start() {
      let status = null;
      try {
        status = await loadStatus();
      } catch (error) {
        emit({ type: 'state', state: 'error', detail: error.message });
        return;
      }
      active = true;
      turn.reset();
      preRoll = [];
      recorded = [];
      mic = capture({ onFrame, sampleRate });
      if (status.duplex?.ready) return startLive(status);
      mode = 'half';
      chat = createChat({
        ...chatOptions,
        provider: 'local',
        emit: relay,
        runAction,
        fetchImpl,
        chatEndpoint: routes.chat,
        signal,
      });
      await chat.start?.();
      emit({ type: 'state', state: 'listening' });
    },
    stop() {
      active = false;
      mode = 'idle';
      recording = false;
      recorded = [];
      replyItemId = null;
      speaking?.stop?.();
      speaking = null;
      mic?.stop?.();
      mic = null;
      if (socket) {
        const closing = socket;
        socket = null;
        closing.close();
      }
      chat?.stop?.({ preserveStatus: true });
      turn.reset();
    },
    getStartOptions: () => ({}),
    async sendText(text) {
      if (!active) return false;
      await chat.sendText(text);
      return true;
    },
    sendMapEvent(event) {
      chat?.sendMapEvent?.(event);
    },
    cancelTurn: () => chat?.cancelTurn?.(),
  };
}
