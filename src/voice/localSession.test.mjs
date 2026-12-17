import test from 'node:test';
import assert from 'node:assert/strict';
import { createLocalSession, LOCAL_VOICE_ROUTES } from './localSession.js';

/** Frames the fake microphone replays: silence, a spoken burst, then silence. */
const quiet = (n) => new Float32Array(n);
const loud = (n, amplitude = 0.2) =>
  Float32Array.from({ length: n }, (_, i) => amplitude * Math.sin(i * 0.5));

class FakeSocket {
  constructor(url, protocols) {
    this.url = url;
    this.protocols = protocols;
    this.sent = [];
    this.readyState = 1;
    FakeSocket.open.push(this);
    // A real socket reports the handshake after the caller attached its
    // handlers; the session sends its settings on that event.
    queueMicrotask(() => this.onopen?.());
  }

  static open = [];

  send(text) {
    this.sent.push(JSON.parse(text));
  }

  close() {
    this.readyState = 3;
    this.onclose?.();
  }

  /** Pretend the model sent one message. */
  receive(value) {
    this.onmessage?.({ data: JSON.stringify(value) });
  }

  types() {
    return this.sent.map((message) => message.type);
  }
}

function harness({
  status = { configured: true, voice: 'serena', duplex: { ready: false } },
  transcription = { text: '把东京塔的航班都关掉' },
  reply = '已关闭东京塔的航班图层',
  replies,
  speechBytes = new Uint8Array([1, 2, 3]),
  onSpeech,
  retryAnswer,
} = {}) {
  const calls = { status: 0, transcribe: [], speech: [], chat: [], played: [] };
  FakeSocket.open.length = 0;
  const mic = { frames: [], started: 0, stopped: 0 };
  const session = createLocalSession({
    emit: (event) => calls.events?.push(event),
    runAction: async () => ({ ok: true }),
    ...(retryAnswer ? { retryAnswer } : {}),
    fetchImpl: async (url, options = {}) => {
      const path = String(url).split('?')[0];
      if (path === LOCAL_VOICE_ROUTES.status) {
        calls.status++;
        return { ok: true, status: 200, json: async () => status };
      }
      if (path === LOCAL_VOICE_ROUTES.transcribe) {
        calls.transcribe.push(new Uint8Array(options.body));
        const body = JSON.stringify(transcription);
        return {
          ok: true,
          status: 200,
          text: async () => body,
          json: async () => transcription,
        };
      }
      if (path === LOCAL_VOICE_ROUTES.speech) {
        calls.speech.push(JSON.parse(options.body));
        onSpeech?.();
        return {
          ok: true,
          status: 200,
          headers: { get: () => 'audio/wav' },
          arrayBuffer: async () => speechBytes.buffer,
        };
      }
      if (path === LOCAL_VOICE_ROUTES.chat) {
        calls.chat.push(JSON.parse(options.body));
        // The chat loop streams the reply off `response.body`, so this route
        // answers with a real Response rather than a hand-rolled shape.
        const next = replies?.length
          ? replies.shift()
          : {
            content: { role: 'assistant', content: reply },
            finishReason: 'stop',
          };
        return new Response(JSON.stringify(next), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      throw Error(`unexpected route ${path}`);
    },
    WebSocketClass: FakeSocket,
    capture: ({ onFrame }) => {
      mic.started++;
      mic.onFrame = onFrame;
      return {
        stop: () => {
          mic.stopped++;
        },
      };
    },
    play: (bytes) => {
      calls.played.push(bytes);
      return { stop: () => calls.playStopped++ };
    },
  });
  calls.events = [];
  return { session, calls, mic };
}

/** Let queued promises run; the session awaits status, transcription and speech. */
const settle = async (times = 12) => {
  for (let i = 0; i < times; i++)
    await new Promise((resolve) => setTimeout(resolve, 0));
};

test('a machine without a local model says so instead of pretending to listen', async () => {
  const h = harness({ status: { configured: false } });
  await h.session.start({});
  await settle();
  const states = h.calls.events
    .filter((event) => event.type === 'state')
    .map((event) => event.state);
  assert.equal(states.at(-1), 'error');
  const detail = h.calls.events
    .filter((event) => event.type === 'state')
    .at(-1).detail;
  assert.match(detail, /GEV_LOCAL_VOICE_URL/);
  // Nothing was opened: no microphone, so nothing to release either.
  assert.deepEqual([h.mic.started, h.mic.stopped], [0, 0]);
});

test('a spoken turn is sent at the rate dictation wants and comes back as words', async () => {
  const h = harness();
  await h.session.start({});
  await settle();
  // 24 kHz frames: 200 ms of speech passes the turn gate, then 800 ms of
  // silence clears the 600 ms hold that ends a turn (bridge measurements).
  for (let index = 0; index < 5; index++) h.mic.onFrame(loud(960));
  for (let index = 0; index < 20; index++) h.mic.onFrame(quiet(960));
  await settle();

  assert.equal(h.calls.transcribe.length, 1);
  const wav = h.calls.transcribe[0];
  const view = new DataView(wav.buffer, wav.byteOffset, wav.byteLength);
  assert.equal(String.fromCharCode(...wav.slice(0, 4)), 'RIFF');
  // "fmt " chunk sample rate at byte 24: dictation wants 16 kHz, not the 24 kHz captured.
  assert.equal(view.getUint32(24, true), 16000);

  assert.equal(h.calls.chat.length, 1);
  assert.match(
    JSON.stringify(h.calls.chat[0].messages),
    /把东京塔的航班都关掉/,
  );
  assert.equal(h.calls.speech.length, 1);
  assert.equal(h.calls.speech[0].text, '已关闭东京塔的航班图层');
  assert.equal(h.calls.played.length, 1);
  const transcripts = h.calls.events.filter(
    (event) => event.type === 'transcript',
  );
  assert.deepEqual(
    transcripts.map((event) => [event.role, event.text]),
    [
      ['user', '把东京塔的航班都关掉'],
      ['assistant', '已关闭东京塔的航班图层'],
    ],
  );
});

// A round that asks for a tool may also talk; its text is the opening of the
// answer, not an answer of its own.
const toolRound = (text) => ({
  content: {
    role: 'assistant',
    content: text,
    tool_calls: [
      { id: 'c-0', type: 'function', function: { name: 'fly_to', arguments: '{}' } },
    ],
  },
});

test('a turn that talks while it works still says the answer once', async () => {
  const closing = '我先把地图挪过去。\n\n东京没有地震警报';
  const h = harness({
    replies: [
      toolRound('我先把地图挪过去。'),
      { content: { role: 'assistant', content: '东京没有地震警报' }, finishReason: 'stop' },
    ],
  });
  await h.session.start({});
  await settle();
  for (let index = 0; index < 5; index++) h.mic.onFrame(loud(960));
  for (let index = 0; index < 20; index++) h.mic.onFrame(quiet(960));
  await settle();

  assert.equal(h.calls.chat.length, 2);
  // The caption keeps both rounds; the voice gets one, at the end.
  const spoken = h.calls.events.filter(
    (event) => event.type === 'transcript' && event.role === 'assistant',
  );
  assert.deepEqual(
    spoken.map((event) => [event.interim, event.text]),
    [
      [true, '我先把地图挪过去。'],
      [false, closing],
    ],
  );
  assert.equal(h.calls.speech.length, 1);
  assert.equal(h.calls.speech[0].text, closing);
});

test('a live talk opens the socket without the key and never asks for turn detection', async () => {
  const h = harness({
    status: {
      configured: true,
      duplex: { ready: true, model: 'Omni', voice: 'chelsie' },
    },
  });
  await h.session.start({});
  await settle();
  const socket = FakeSocket.open[0];
  assert.equal(socket.url, LOCAL_VOICE_ROUTES.realtime);
  assert.deepEqual(socket.protocols, ['realtime']);
  const update = socket.sent.find(
    (message) => message.type === 'session.update',
  );
  assert.equal(update.session.turn_detection, null);
  assert.equal(update.session.voice, 'chelsie');
  // The microphone keeps feeding the open socket even while nothing is said.
  h.mic.onFrame(loud(960));
  assert.ok(socket.types().includes('input_audio_buffer.append'));
});

test('interrupting a live reply stops the audio and reports how far it got', async () => {
  const h = harness({
    status: {
      configured: true,
      duplex: { ready: true, model: 'Omni', voice: 'chelsie' },
    },
  });
  await h.session.start({});
  await settle();
  const socket = FakeSocket.open[0];
  socket.receive({
    type: 'response.output_item.added',
    item: { id: 'item_42' },
  });
  // 24 kHz PCM16 silence, 0.5 s of it: 24000 samples.
  const halfSecond = btoa(String.fromCharCode(...new Uint8Array(48000)));
  socket.receive({ type: 'response.audio.delta', delta: halfSecond });
  await settle();
  assert.equal(h.calls.played.length, 1);

  for (let index = 0; index < 5; index++) h.mic.onFrame(loud(960)); // 200 ms of cut-in
  await settle();
  const types = socket.types();
  assert.ok(types.includes('response.cancel'), types.join(','));
  const truncate = socket.sent.find(
    (message) => message.type === 'conversation.item.truncate',
  );
  assert.equal(truncate.item_id, 'item_42');
  assert.ok(
    Number.isInteger(truncate.audio_end_ms) && truncate.audio_end_ms >= 0,
  );
  assert.ok(h.calls.events.some((event) => event.type === 'interruption'));
});

test('both error shapes the model can send reach the page with their reason', async () => {
  const nested = harness({
    status: { configured: true, duplex: { ready: true, model: 'Omni' } },
  });
  await nested.session.start({});
  await settle();
  FakeSocket.open[0].receive({
    type: 'error',
    error: { code: 'bad', message: 'voice is not one of chelsie' },
  });
  await settle();
  assert.match(
    nested.calls.events.filter((e) => e.type === 'state').at(-1).detail,
    /voice is not one of chelsie/,
  );

  const flat = harness({
    status: { configured: true, duplex: { ready: true, model: 'Omni' } },
  });
  await flat.session.start({});
  await settle();
  FakeSocket.open[0].receive({ type: 'error', detail: 'model is not loaded' });
  await settle();
  assert.match(
    flat.calls.events.filter((e) => e.type === 'state').at(-1).detail,
    /model is not loaded/,
  );
});

test('a live answer refused because the model was still talking asks once more', async () => {
  const h = harness({
    status: { configured: true, duplex: { ready: true, model: 'Omni' } },
    retryAnswer: (run) => run(),
  });
  await h.session.start({});
  await settle();
  const socket = FakeSocket.open[0];
  for (let i = 0; i < 40; i++) h.mic.onFrame(loud(128));
  for (let i = 0; i < 200; i++) h.mic.onFrame(quiet(128));
  await settle();
  const asked = () =>
    socket.sent.filter((message) => message.type === 'response.create').length;
  assert.equal(asked(), 1, 'the closed turn asks for an answer');
  // The endpoint is still finishing the previous answer and refuses this one.
  socket.receive({
    type: 'error',
    error: { message: 'a response is already in progress' },
  });
  await settle();
  assert.equal(asked(), 2, 'the answer is asked for a second time');
  assert.ok(
    !h.calls.events.some((event) => event.state === 'error'),
    'one refusal is not the user\u2019s news',
  );
  // A second refusal is: the page hears why the talk went quiet.
  socket.receive({
    type: 'error',
    error: { message: 'a response is already in progress' },
  });
  await settle();
  assert.ok(h.calls.events.some((event) => event.state === 'error'));
});

test('stopping releases the microphone and the socket', async () => {
  const h = harness({
    status: { configured: true, duplex: { ready: true, model: 'Omni' } },
  });
  await h.session.start({});
  await settle();
  h.session.stop({});
  assert.equal(h.mic.stopped, 1);
  assert.equal(FakeSocket.open[0].readyState, 3);
});
