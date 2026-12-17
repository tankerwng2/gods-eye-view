/**
 * Microphone frames for the local voice path.
 * The capture context is created at 24 kHz, so the browser's own sample-rate
 * conversion happens before this node; the worklet only forwards what it gets.
 */
class LocalCaptureProcessor extends AudioWorkletProcessor {
  process(inputs) {
    const input = inputs[0]?.[0];
    if (input?.length) this.port.postMessage(input.slice(0));
    return true;
  }
}

registerProcessor('gev-local-capture', LocalCaptureProcessor);
