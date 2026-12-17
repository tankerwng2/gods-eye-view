import { WebSocketServer, WebSocket as UpstreamWebSocket } from 'ws';
import { createLocalChatHandler } from './local-voice-chat.js';

/**
 * Local voice: the microphone, the words and the spoken reply stay on this
 * machine. The page talks to these routes only; the model's own key is read
 * here and never sent to the browser, which also lets a container reach a
 * model that runs on the host beside it.
 */
const LOCAL_VOICE_ROUTES = Object.freeze({
  status: '/api/local-voice/status',
  chat: '/api/local-voice/chat',
  transcribe: '/api/local-voice/transcribe',
  speech: '/api/local-voice/speech',
  realtime: '/api/local-voice/realtime',
});

/** One recorded turn, capped: 16 kHz mono PCM16 is 32 KB/s (the 2.9 s test clip
 * used on 12-17 is ~93 KB at that rate), so this is ~13 minutes — past a turn. */
const MAX_RECORDING_BYTES = 25 * 1024 * 1024;
/** One spoken reply, capped: 24 kHz mono PCM16 is ~48 KB/s, so this is ~2.8 minutes. */
const MAX_REPLY_BYTES = 8 * 1024 * 1024;

function readConfig(environment) {
  const baseUrl = String(environment.GEV_LOCAL_VOICE_URL || '')
    .trim()
    .replace(/\/+$/, '');
  if (!baseUrl) return null;
  return {
    baseUrl,
    key: String(
      environment.GEV_LOCAL_VOICE_KEY || environment.OMLX_LOCAL_KEY || '',
    ).trim(),
    sttModel: String(
      environment.GEV_LOCAL_STT_MODEL || 'Qwen3-ASR-1.7B-8bit',
    ).trim(),
    ttsModel: String(
      environment.GEV_LOCAL_TTS_MODEL || 'Qwen3-TTS-12Hz-0.6B-Base-bf16',
    ).trim(),
    voice: String(environment.GEV_LOCAL_TTS_VOICE || 'serena').trim(),
    // The talker samples its own pacing: measured 12-17 the same sentence came
    // out at 3.9 s, 4.9 s and 7.0 s, once with a spoken "hmm" in front, which
    // sounds like a different person. At zero it is byte-identical every call,
    // so the steady reading is the default and a warmer one is opt-in.
    ttsTemperature: Number.isFinite(Number(environment.GEV_LOCAL_TTS_TEMPERATURE))
      ? Math.max(0, Number(environment.GEV_LOCAL_TTS_TEMPERATURE))
      : 0,
    // Live talk answers in the talk model's own voice, and that set has no
    // `serena`. Answering in a different person because 21 GB stayed resident
    // is worse than no interruption, so live talk takes an explicit yes.
    duplexTalk: String(environment.GEV_LOCAL_DUPLEX_TALK || '').trim() === '1',
    realtimeModel: String(
      environment.GEV_LOCAL_REALTIME_MODEL ||
      'Qwen3-Omni-30B-A3B-Instruct-4bit',
    ).trim(),
    // Words and the spoken answer run on the talk model unless another is named.
    chatModel:
      String(environment.GEV_LOCAL_CHAT_MODEL || '').trim() ||
      String(
        environment.GEV_LOCAL_REALTIME_MODEL ||
        'Qwen3-Omni-30B-A3B-Instruct-4bit',
      ).trim(),
  };
}

async function readBody(req, limit) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > limit) throw Error(`Body is larger than ${limit} bytes`);
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

function json(res, status, value) {
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.end(JSON.stringify(value));
}

/** The model's own error is either nested (`error.message`) or flat (`detail`). */
function upstreamReason(text) {
  try {
    const parsed = JSON.parse(text);
    return parsed?.error?.message || parsed?.detail || parsed?.error || text;
  } catch {
    return text;
  }
}

function localVoicePlugin({
  environment = process.env,
  fetchImpl = (...args) => fetch(...args),
  WebSocketClass = UpstreamWebSocket,
  // A page asks on every click while the talk model is still loading (minutes),
  // so a short cache keeps that wait to a few probes instead of one per click.
  statusCacheMs = 5000,
  now = Date.now,
} = {}) {
  const config = readConfig(environment);
  let statusCache = null;

  async function readStatus() {
    if (statusCache && now() - statusCache.at < statusCacheMs)
      return statusCache.value;
    const fallback = {
      configured: true,
      sttModel: config.sttModel,
      ttsModel: config.ttsModel,
      voice: config.voice,
      realtimeModel: config.realtimeModel,
      chatModel: config.chatModel,
      duplex: { ready: false, model: config.realtimeModel, reason: '' },
    };
    try {
      const response = await fetchImpl(`${config.baseUrl}/v1/models/status`, {
        headers: config.key ? { Authorization: `Bearer ${config.key}` } : {},
        signal: AbortSignal.timeout(5000),
      });
      if (!response.ok) throw Error(`status ${response.status}`);
      const data = await response.json();
      const models = Array.isArray(data?.models) ? data.models : [];
      const live = models.find(
        (model) => model?.loaded && model?.id === config.realtimeModel,
      );
      const value = {
        ...fallback,
        duplex: live
          ? config.duplexTalk
            ? { ready: true, model: config.realtimeModel, reason: '' }
            : {
              ...fallback.duplex,
              reason: `${config.realtimeModel} is loaded; set GEV_LOCAL_DUPLEX_TALK=1 to answer in its own voice`,
            }
          : {
            ...fallback.duplex,
            reason: `${config.realtimeModel} is not loaded yet`,
          },
      };
      statusCache = { at: now(), value };
      return value;
    } catch {
      // An unreachable model is a plain "not ready", never a broken page.
      statusCache = {
        at: now(),
        value: {
          ...fallback,
          duplex: { ...fallback.duplex, reason: 'local model is unreachable' },
        },
      };
      return statusCache.value;
    }
  }

  async function transcribe(req, res) {
    let audio;
    try {
      audio = await readBody(req, MAX_RECORDING_BYTES);
    } catch (error) {
      return json(res, 413, { error: { message: error.message } });
    }
    if (!audio.length)
      return json(res, 400, { error: { message: 'No audio was recorded' } });
    const form = new FormData();
    form.set('model', config.sttModel);
    form.set('file', new Blob([audio], { type: 'audio/wav' }), 'turn.wav');
    form.set('response_format', 'json');
    try {
      const response = await fetchImpl(
        `${config.baseUrl}/v1/audio/transcriptions`,
        {
          method: 'POST',
          headers: config.key ? { Authorization: `Bearer ${config.key}` } : {},
          body: form,
        },
      );
      const text = await response.text();
      if (!response.ok)
        return json(res, 502, {
          error: {
            message: upstreamReason(text) || `status ${response.status}`,
          },
        });
      let parsed = null;
      try {
        parsed = JSON.parse(text);
      } catch {
        parsed = { text };
      }
      return json(res, 200, { text: String(parsed?.text ?? '') });
    } catch (error) {
      return json(res, 502, {
        error: { message: `Local dictation failed: ${error.message}` },
      });
    }
  }

  async function speech(req, res) {
    let payload;
    try {
      payload = JSON.parse(
        (await readBody(req, MAX_REPLY_BYTES)).toString('utf8') || '{}',
      );
    } catch (error) {
      return json(res, 400, {
        error: { message: `Speech needs text: ${error.message}` },
      });
    }
    const input = String(payload?.text || '').trim();
    if (!input) return json(res, 400, { error: { message: 'Nothing to say' } });
    try {
      const response = await fetchImpl(`${config.baseUrl}/v1/audio/speech`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          ...(config.key ? { Authorization: `Bearer ${config.key}` } : {}),
        },
        body: JSON.stringify({
          model: config.ttsModel,
          input,
          voice: config.voice,
          temperature: config.ttsTemperature,
        }),
      });
      if (!response.ok) {
        const reason = upstreamReason(await response.text());
        return json(res, 502, {
          error: { message: reason || `status ${response.status}` },
        });
      }
      res.statusCode = 200;
      res.setHeader(
        'Content-Type',
        response.headers.get('content-type') || 'audio/wav',
      );
      res.end(Buffer.from(await response.arrayBuffer()));
    } catch (error) {
      json(res, 502, {
        error: { message: `Local speech failed: ${error.message}` },
      });
    }
  }

  /** Bridge the page's socket to the model's, adding the key the model asks for. */
  function bridgeRealtime(req, socket) {
    const protocols = config.key
      ? [`openai-insecure-api-key.${config.key}`, 'realtime']
      : ['realtime'];
    const upstream = new WebSocketClass(
      `${config.baseUrl.replace(/^http/, 'ws')}/v1/realtime?model=${encodeURIComponent(
        config.realtimeModel,
      )}`,
      protocols,
    );
    const page = new WebSocketServer({ noServer: true });
    page.handleUpgrade(req, socket, Buffer.alloc(0), (client) => {
      const close = () => {
        client.close();
        try {
          upstream.close();
        } catch {
          /* Already gone. */
        }
      };
      client.addEventListener('close', () => upstream.close());
      client.addEventListener('error', close);
      client.addEventListener('message', (event) => {
        if (upstream.readyState === 1) upstream.send(event.data);
      });
      upstream.addEventListener('open', () => {
        /* The model speaks only after the page sends its session settings. */
      });
      upstream.addEventListener('message', (event) => {
        if (client.readyState === 1) client.send(event.data);
      });
      upstream.addEventListener('error', () => {
        client.close(1011, 'local model refused the connection');
      });
      upstream.addEventListener('close', close);
    });
  }

  const plugin = { name: 'local-voice' };
  if (!config) return plugin;
  const chat = createLocalChatHandler({
    resolveConfig: () => config,
    fetchImpl,
  });

  const install = (middlewares) => {
    middlewares.use(LOCAL_VOICE_ROUTES.status, async (req, res) => {
      if (req.method !== 'GET')
        return json(res, 405, { error: { message: 'Use GET' } });
      json(res, 200, await readStatus());
    });
    middlewares.use(LOCAL_VOICE_ROUTES.transcribe, (req, res) => {
      if (req.method !== 'POST')
        return json(res, 405, { error: { message: 'Use POST' } });
      void transcribe(req, res);
    });
    middlewares.use(LOCAL_VOICE_ROUTES.speech, (req, res) => {
      if (req.method !== 'POST')
        return json(res, 405, { error: { message: 'Use POST' } });
      void speech(req, res);
    });
    // The shared chat handler answers with its own status codes and shape.
    middlewares.use(LOCAL_VOICE_ROUTES.chat, (req, res) => void chat(req, res));
  };

  plugin.configureServer = (server) => {
    install(server.middlewares);
    server.httpServer?.on('upgrade', (req, socket, head) => {
      const path = String(req.url || '').split('?')[0];
      if (path !== LOCAL_VOICE_ROUTES.realtime) return;
      bridgeRealtime(req, socket);
    });
  };
  plugin.configurePreviewServer = plugin.configureServer;
  return plugin;
}

export { localVoicePlugin, LOCAL_VOICE_ROUTES };
