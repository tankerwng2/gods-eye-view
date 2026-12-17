import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { WebSocketServer } from 'ws';
import { localVoicePlugin, LOCAL_VOICE_ROUTES } from './local-voice.js';

/** A request to the plugin's own route, through a real connect-style server. */
function listen(plugin, { environment, fetchImpl, WebSocketClass } = {}) {
  const middlewares = {
    use: (path, handler) => middlewares.routes.set(path, handler),
  };
  middlewares.routes = new Map();
  const http = createServer((req, res) => {
    // Connect semantics: the first registered route whose path prefixes the URL.
    const path = String(req.url || '').split('?')[0];
    for (const [prefix, handler] of middlewares.routes) {
      if (path.startsWith(prefix)) return handler(req, res);
    }
    res.statusCode = 404;
    res.end('not handled here');
  });
  const upgrades = [];
  http.on('upgrade', (req, socket, head) => {
    for (const onUpgrade of upgrades) onUpgrade(req, socket, head);
  });
  const server = { middlewares, httpServer: http };
  const instance = localVoicePlugin({ environment, fetchImpl, WebSocketClass });
  // A plugin with nothing to offer registers no hook, exactly as Vite sees it.
  instance.configureServer?.(server);
  return new Promise((resolve) =>
    http.listen(0, '127.0.0.1', () =>
      resolve({
        port: http.address().port,
        routes: middlewares.routes,
        instance,
        // Pooled keep-alive sockets would otherwise keep the runner alive.
        close: () =>
          new Promise((done) => {
            http.closeAllConnections();
            http.close(done);
          }),
      }),
    ),
  );
}

const post = (port, path, body, headers = {}) =>
  fetch(`http://127.0.0.1:${port}${path}`, {
    method: 'POST',
    body,
    headers: { 'content-type': 'application/octet-stream', ...headers },
  });

const configured = {
  GEV_LOCAL_VOICE_URL: 'http://127.0.0.1:9',
  GEV_LOCAL_VOICE_KEY: 'local-key',
  GEV_LOCAL_STT_MODEL: 'Qwen3-ASR-test',
  GEV_LOCAL_TTS_MODEL: 'Qwen3-TTS-test',
  GEV_LOCAL_TTS_VOICE: 'serena',
  GEV_LOCAL_REALTIME_MODEL: 'Omni-test',
};

test('an unconfigured machine registers no local voice route at all', async () => {
  const h = await listen(localVoicePlugin, { environment: {} });
  assert.equal(h.routes.size, 0);
  const status = await fetch(
    `http://127.0.0.1:${h.port}/api/local-voice/status`,
  );
  assert.equal(status.status, 404);
  await h.close();
});

test('the status route names the models and says whether a live talk is possible', async () => {
  const calls = [];
  const fetchImpl = async (url, options) => {
    calls.push({ url, options });
    return {
      ok: true,
      status: 200,
      json: async () => ({
        models: [
          { id: 'Omni-test', loaded: true },
          { id: 'Qwen3-ASR-test', loaded: true },
        ],
      }),
    };
  };
  const h = await listen(localVoicePlugin, {
    environment: { ...configured, GEV_LOCAL_DUPLEX_TALK: '1' },
    fetchImpl,
  });
  const body = await (
    await fetch(`http://127.0.0.1:${h.port}${LOCAL_VOICE_ROUTES.status}`)
  ).json();
  assert.deepEqual(
    {
      configured: body.configured,
      sttModel: body.sttModel,
      ttsModel: body.ttsModel,
      voice: body.voice,
      duplexReady: body.duplex.ready,
      duplexModel: body.duplex.model,
    },
    {
      configured: true,
      sttModel: 'Qwen3-ASR-test',
      ttsModel: 'Qwen3-TTS-test',
      voice: 'serena',
      duplexReady: true,
      duplexModel: 'Omni-test',
    },
  );
  // The key never travels to the browser.
  const sent = await (
    await fetch(`http://127.0.0.1:${h.port}${LOCAL_VOICE_ROUTES.status}`)
  ).text();
  assert.ok(!sent.includes('local-key'), sent);
  assert.equal(calls[0].options.headers.Authorization, 'Bearer local-key');
  await h.close();
});

test('dictation forwards the recorded audio and returns the words', async () => {
  let seen = null;
  const fetchImpl = async (url, options) => {
    seen = { url, body: options.body };
    const body = JSON.stringify({ text: '东京塔现在几点关门' });
    return {
      ok: true,
      status: 200,
      text: async () => body,
      json: async () => JSON.parse(body),
    };
  };
  const h = await listen(localVoicePlugin, {
    environment: configured,
    fetchImpl,
  });
  const response = await post(
    h.port,
    LOCAL_VOICE_ROUTES.transcribe,
    new Uint8Array([1, 2, 3, 4]),
  );
  assert.deepEqual(await response.json(), { text: '东京塔现在几点关门' });
  assert.equal(seen.url, 'http://127.0.0.1:9/v1/audio/transcriptions');
  assert.equal(seen.body.get('model'), 'Qwen3-ASR-test');
  const file = seen.body.get('file');
  assert.equal(file.size, 4);
  assert.equal(file.name, 'turn.wav');
  await h.close();
});

test('the upstream refusing dictation reaches the page as its own reason', async () => {
  const fetchImpl = async () => ({
    ok: false,
    status: 400,
    text: async () => '{"error":{"message":"Model not found: nope"}}',
  });
  const h = await listen(localVoicePlugin, {
    environment: configured,
    fetchImpl,
  });
  const response = await post(
    h.port,
    LOCAL_VOICE_ROUTES.transcribe,
    new Uint8Array([1]),
  );
  const body = await response.json();
  assert.equal(response.status, 502);
  assert.match(body.error.message, /Model not found: nope/);
  await h.close();
});

// The talk model samples its own pace: the same sentence measured 3.9 s once
// and 7.0 s (with a spoken "hmm" in front) the next, which sounds like another
// person. The route pins a low temperature so one voice stays one voice.
test('speech asks for a steady delivery and takes the override', async () => {
  const seen = [];
  const fetchImpl = async (url, options) => {
    seen.push(JSON.parse(options.body));
    return {
      ok: true,
      status: 200,
      headers: { get: () => 'audio/wav' },
      arrayBuffer: async () => new Uint8Array([1]).buffer,
    };
  };
  for (const [environment, wanted] of [
    [configured, 0],
    [{ ...configured, GEV_LOCAL_TTS_TEMPERATURE: '0.7' }, 0.7],
  ]) {
    const h = await listen(localVoicePlugin, { environment, fetchImpl });
    await post(
      h.port,
      LOCAL_VOICE_ROUTES.speech,
      JSON.stringify({ text: '你好' }),
      { 'content-type': 'application/json' },
    );
    assert.equal(seen.at(-1).voice, 'serena');
    assert.equal(seen.at(-1).temperature, wanted);
    await h.close();
  }
  assert.equal(seen.length, 2);
});

// A loaded 21 GB model used to flip the answer into that model's own voice
// mid-conversation; a resident model is not the person asking for it.
test('a loaded talk model stays off until live talk is asked for', async () => {
  const fetchImpl = async () => ({
    ok: true,
    status: 200,
    json: async () => ({ models: [{ id: 'Omni-test', loaded: true }] }),
  });
  const h = await listen(localVoicePlugin, {
    environment: configured,
    fetchImpl,
  });
  const body = await (
    await fetch(`http://127.0.0.1:${h.port}${LOCAL_VOICE_ROUTES.status}`)
  ).json();
  assert.equal(body.duplex.ready, false);
  assert.match(body.duplex.reason, /GEV_LOCAL_DUPLEX_TALK/);
  await h.close();
});

test('speech returns the spoken audio bytes with their type', async () => {
  let seen = null;
  const fetchImpl = async (url, options) => {
    seen = { url, body: JSON.parse(options.body) };
    return {
      ok: true,
      status: 200,
      headers: { get: () => 'audio/wav' },
      arrayBuffer: async () => new Uint8Array([9, 8, 7]).buffer,
    };
  };
  const h = await listen(localVoicePlugin, {
    environment: configured,
    fetchImpl,
  });
  const response = await post(
    h.port,
    LOCAL_VOICE_ROUTES.speech,
    JSON.stringify({ text: '你好' }),
    { 'content-type': 'application/json' },
  );
  assert.equal(response.headers.get('content-type'), 'audio/wav');
  assert.deepEqual(
    [...new Uint8Array(await response.arrayBuffer())],
    [9, 8, 7],
  );
  assert.equal(seen.url, 'http://127.0.0.1:9/v1/audio/speech');
  assert.deepEqual(seen.body, {
    model: 'Qwen3-TTS-test',
    input: '你好',
    voice: 'serena',
    temperature: 0,
  });
  await h.close();
});

test('a live talk carries the key as a subprotocol and the page never sees it', async (t) => {
  const upstream = { calls: [] };
  const server = new WebSocketServer({ port: 0, host: '127.0.0.1' });
  t.after(
    () =>
      new Promise((done) => {
        for (const client of server.clients) client.terminate();
        server.close(done);
      }),
  );
  const accepted = new Promise((resolve) =>
    server.on('connection', (socket, request) => {
      upstream.calls.push({
        url: request.url,
        protocol: socket.protocol,
        header: request.headers['sec-websocket-protocol'],
      });
      socket.send(JSON.stringify({ type: 'session.created' }));
      socket.on('message', (raw) => {
        // Echo one turn back so the test can prove both directions.
        if (JSON.parse(raw).type === 'input_audio_buffer.commit')
          socket.send(JSON.stringify({ type: 'input_audio_buffer.committed' }));
      });
      resolve(socket);
    }),
  );
  const upstreamPort =
    server.address()?.port ??
    (await new Promise((resolve) =>
      server.once('listening', () => resolve(server.address().port)),
    ));
  const environment = {
    ...configured,
    GEV_LOCAL_VOICE_URL: `http://127.0.0.1:${upstreamPort}`,
  };
  const h = await listen(localVoicePlugin, { environment });
  t.after(h.close);

  const page = new WebSocket(
    `ws://127.0.0.1:${h.port}${LOCAL_VOICE_ROUTES.realtime}`,
    ['realtime'],
  );
  const first = await new Promise((resolve, reject) => {
    page.addEventListener(
      'message',
      (event) => resolve(JSON.parse(event.data)),
      { once: true },
    );
    page.addEventListener('error', reject, { once: true });
  });
  const upstreamSocket = await accepted;
  assert.equal(first.type, 'session.created');
  assert.equal(page.protocol, 'realtime');
  // The key travels only on the upstream handshake, as an offered subprotocol.
  assert.match(upstream.calls[0].header, /openai-insecure-api-key\.local-key/);
  assert.match(upstream.calls[0].header, /(^|,)\s*realtime\s*($|,)/);
  assert.match(upstream.calls[0].url, /^\/v1\/realtime\?model=Omni-test$/);

  page.send(JSON.stringify({ type: 'input_audio_buffer.commit' }));
  const committed = await new Promise((resolve) => {
    page.addEventListener(
      'message',
      (event) => resolve(JSON.parse(event.data)),
      { once: true },
    );
  });
  assert.equal(committed.type, 'input_audio_buffer.committed');

  // Closing the page's side must not leave the upstream socket open.
  page.close();
  await new Promise((resolve) =>
    upstreamSocket.addEventListener('close', resolve, { once: true }),
  );
});

test('typed words reach the local model with the map commands offered', async () => {
  let seen = null;
  const fetchImpl = async (url, options) => {
    seen = { url, headers: options.headers, body: JSON.parse(options.body) };
    return new Response(
      JSON.stringify({
        choices: [
          {
            message: { role: 'assistant', content: '东京塔 22:30 关门' },
            finish_reason: 'stop',
          },
        ],
      }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    );
  };
  const h = await listen(localVoicePlugin, {
    environment: configured,
    fetchImpl,
  });
  const reply = await post(
    h.port,
    LOCAL_VOICE_ROUTES.chat,
    JSON.stringify({ messages: [{ role: 'user', content: '东京塔几点关门' }] }),
    // The chat route answers a page only, so the request looks like one.
    {
      'content-type': 'application/json',
      origin: `http://127.0.0.1:${h.port}`,
      'sec-fetch-site': 'same-origin',
    },
  );
  const data = await reply.json();

  assert.equal(reply.status, 200);
  assert.equal(seen.url, 'http://127.0.0.1:9/v1/chat/completions');
  assert.equal(seen.headers.Authorization, 'Bearer local-key');
  // The talk model answers typed turns too unless another is named.
  assert.equal(seen.body.model, 'Omni-test');
  assert.match(JSON.stringify(seen.body.messages.at(-1)), /东京塔几点关门/);
  // A model on the machine follows the English sheet literally: measured 12-17
  // it answered a Chinese turn in English and spent every tool round without
  // ever finishing, so the local turn carries discipline the cloud turns lack.
  const system = seen.body.messages[0];
  assert.equal(system.role, 'system');
  assert.match(system.content, /language of the user's last message/);
  assert.match(system.content, /never call a tool whose result is already/);
  assert.match(system.content, /did not ask about/);
  assert.ok(
    seen.body.tools.length > 0,
    'the map commands must travel with the turn',
  );
  assert.equal(data.content.content, '东京塔 22:30 关门');
  assert.equal(data.finishReason, 'stop');
  // The key stays in this process.
  assert.ok(!JSON.stringify(data).includes('local-key'), JSON.stringify(data));
  await h.close();
});

test('a reply the local model cannot shape is refused, not shown as an answer', async () => {
  const fetchImpl = async () =>
    new Response(JSON.stringify({ choices: [] }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  const h = await listen(localVoicePlugin, {
    environment: configured,
    fetchImpl,
  });
  const reply = await post(
    h.port,
    LOCAL_VOICE_ROUTES.chat,
    JSON.stringify({ messages: [{ role: 'user', content: '把地图转到东京' }] }),
    {
      'content-type': 'application/json',
      origin: `http://127.0.0.1:${h.port}`,
      'sec-fetch-site': 'same-origin',
    },
  );
  assert.equal(reply.status, 502);
  await h.close();
});
