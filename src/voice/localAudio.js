/**
 * Browser plumbing for the local voice path: one microphone reader at 24 kHz and
 * one speaker. The session itself (localSession.js) holds no Web Audio calls so
 * it can be tested without a browser.
 */

/** Microphone → 24 kHz float frames handed to `onFrame` as they arrive. */
export function createLocalCapture({
  onFrame,
  sampleRate = 24000, // the rate the local talk model accepts (localVoiceProtocol.js)
  AudioContextClass = globalThis.AudioContext,
  getUserMedia = (constraints) =>
    globalThis.navigator.mediaDevices.getUserMedia(constraints),
} = {}) {
  let context = null;
  let stream = null;
  let node = null;
  let stopped = false;

  const stop = () => {
    if (stopped) return;
    stopped = true;
    node?.disconnect();
    stream?.getTracks().forEach((track) => track.stop());
    void context?.close();
    node = null;
    stream = null;
    context = null;
  };

  const start = async () => {
    stream = await getUserMedia({
      audio: {
        channelCount: 1,
        echoCancellation: true,
        noiseSuppression: true,
      },
    });
    context = new AudioContextClass({ sampleRate });
    await context.audioWorklet.addModule(
      new URL('./localCaptureWorklet.js', import.meta.url),
    );
    if (stopped) return stop();
    const source = context.createMediaStreamSource(stream);
    node = new AudioWorkletNode(context, 'gev-local-capture');
    node.port.onmessage = (event) => onFrame(event.data);
    source.connect(node);
    // A worklet with no downstream node is optimised away in some browsers.
    node.connect(context.destination);
  };

  void start();
  return { stop };
}

/**
 * Speakers. `playBytes` decodes a server reply (WAV); `playSamples` puts raw
 * 24 kHz PCM straight on the timeline for a live turn. Both return a handle
 * whose `stop` silences that one reply, which is what an interruption needs.
 */
export function createLocalPlayback({
  AudioContextClass = globalThis.AudioContext,
  sampleRate = 24000,
} = {}) {
  let context = null;
  const ensure = () => (context ??= new AudioContextClass({ sampleRate }));

  const output = (buffer) => {
    const audio = ensure();
    const source = audio.createBufferSource();
    source.buffer = buffer;
    source.connect(audio.destination);
    void audio.resume();
    source.start();
    let stopped = false;
    return {
      stop: () => {
        if (stopped) return;
        stopped = true;
        try {
          source.stop();
        } catch {
          /* Already finished. */
        }
      },
    };
  };

  return {
    async playBytes(bytes) {
      const audio = ensure();
      return output(await audio.decodeAudioData(bytes.buffer.slice(0)));
    },
    playSamples(int16) {
      const audio = ensure();
      const buffer = audio.createBuffer(1, int16.length, sampleRate);
      buffer.copyToChannel(
        Float32Array.from(int16, (sample) => sample / 32768),
        0,
      );
      return output(buffer);
    },
    stop() {
      void context?.close();
      context = null;
    },
  };
}
