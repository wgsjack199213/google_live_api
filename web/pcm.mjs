// The 16 kHz AudioContext resamples the microphone. Leave the output silent.
class MicPCM extends AudioWorkletProcessor {
  frame = new Int16Array(800);
  offset = 0;

  process(inputs, outputs) {
    const samples = inputs[0][0];
    for (let i = 0; i < outputs[0][0].length; i++) {
      const value = samples?.[i] ?? 0;
      this.frame[this.offset++] = Math.max(-32768, Math.min(32767, value * 32768));
      if (this.offset === this.frame.length) {
        this.port.postMessage(this.frame, [this.frame.buffer]);
        this.frame = new Int16Array(800);
        this.offset = 0;
      }
    }
    return true;
  }
}

registerProcessor("mic-pcm", MicPCM);
