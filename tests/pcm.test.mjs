import test from "node:test";
import assert from "node:assert/strict";
import * as media from "../web/media.mjs";

test("worklet frames 50 ms of signed PCM16, including silence without input", async t => {
  let Processor;
  const frames = [];
  globalThis.AudioWorkletProcessor = class {
    port = {postMessage: frame => frames.push(frame)};
  };
  globalThis.registerProcessor = (_, ctor) => Processor = ctor;
  t.after(() => {
    delete globalThis.AudioWorkletProcessor;
    delete globalThis.registerProcessor;
  });
  await import("../web/pcm.mjs");
  const mic = new Processor();
  const samples = new Float32Array(128);
  samples.set([-2, 0, 1]);
  mic.process([[samples]], [ [new Float32Array(128)] ]);
  for (let i = 0; i < 12; i++) mic.process([[]], [[new Float32Array(128)]]);
  assert.equal(frames.length, 2);
  assert.equal(frames[0].length, 800);
  assert.deepEqual([...frames[0].slice(0, 3)], [-32768, 0, 32767]);
  assert.ok(frames[1].every(value => value === 0));
});

test("WebSocket audio sends mic PCM, schedules 24 kHz replies and closes on hangup", async t => {
  const sent = [], played = [];
  let input, closed = false;
  globalThis.AudioContext = class {
    constructor(options) { assert.equal(options.sampleRate, 16000); }
    currentTime = 1;
    audioWorklet = {addModule: async () => {}};
    async resume() {}
    createMediaStreamSource() { return {connect() {}}; }
    createBuffer(channels, length, rate) {
      assert.equal(channels, 1);
      assert.equal(rate, 24000);
      const samples = new Float32Array(length);
      return {duration: length / rate, getChannelData: () => samples};
    }
    createBufferSource() {
      return {connect() {}, start() { played.push(this.buffer.getChannelData(0)[0]); }};
    }
    async close() { closed = true; }
  };
  globalThis.AudioWorkletNode = class {
    port = {};
    constructor() { input = this; }
    connect() {}
  };
  t.after(() => {
    delete globalThis.AudioContext;
    delete globalThis.AudioWorkletNode;
  });
  const controller = new AbortController();
  const audio = await media.socketAudio({}, {send: async e => sent.push(e)}, controller.signal);
  input.port.onmessage({data: Int16Array.of(-32768, 0)});
  assert.deepEqual(sent, [{event_type: "input.audio.append", data: "AIAAAA=="}]);
  audio.play("AIA=");
  assert.deepEqual(played, [-1]);
  controller.abort();
  assert.ok(closed);
  assert.equal(input.port.onmessage, null);
});
