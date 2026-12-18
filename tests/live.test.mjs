import test from "node:test";
import assert from "node:assert/strict";
import { Captions, runCall, VideoSender } from "../web/live.mjs";
import { openCamera, openRTSP } from "../web/media.mjs";

test("overlapping captions retain the speaker and discard interim text", () => {
  const captions = new Captions();
  const emit = (id, kind, data) => captions.update({
    event_type: `output.transcript.${kind}`, transcript_id: id, ...data,
  });
  emit("a", "start", {source: "model"});
  emit("a", "delta", {text: "你"});
  emit("b", "start", {source: "user"});
  emit("b", "delta", {text: "等", transcription_type: "interim"});
  emit("b", "delta", {text: "嗯"});
  emit("a", "delta", {text: "好"});
  assert.deepEqual(captions.rows.map(r => [r.source, r.text]), [["model", "你好"], ["user", "嗯"]]);
});

test("history keeps five exchanges including the current question, not five lines", () => {
  const captions = new Captions();
  function say(id, source, text) {
    const emit = (kind, data) => captions.update({
      event_type: `output.transcript.${kind}`, transcript_id: id, ...data,
    });
    emit("start", {source});
    emit("delta", {text});
    emit("stop");
  }
  const longReply = "完整保留这段文字。".repeat(20) + "\n下一段";
  const expected = [];
  for (let n = 1; n <= 5; n++) {
    const reply = n === 2 ? longReply : `答${n}`;
    say(`q${n}`, "user", `问${n}`);
    say(`a${n}`, "model", reply);
    expected.push(`问${n}`, reply);
  }
  assert.deepEqual(captions.rows.map(r => r.text), expected);
  say("more", "model", "补充");
  say("q6", "user", "问6");
  say("detail", "user", "追问细节");
  assert.deepEqual(captions.rows.map(r => r.text), [...expected.slice(2), "补充", "问6", "追问细节"]);
});

test("skip duplicate, stale and congested frames without backfilling", async () => {
  const sent = [];
  const channel = {readyState: "open", bufferedAmount: 0};
  const session = {transport: {dataChannel: channel}, send: e => sent.push(e)};
  const sender = new VideoSender();
  const frame = {time: 0, jpeg: () => "jpeg"};
  await sender.tick(session, frame, 0);
  await sender.tick(session, {...frame, time: 500}, 500);
  await sender.tick(session, frame, 1000);
  await sender.tick(session, {...frame, time: 700}, 3000);
  channel.bufferedAmount = 100;
  await sender.tick(session, {...frame, time: 3100}, 3100);
  channel.bufferedAmount = 0;
  await sender.tick(session, null, 3300);
  await sender.tick(session, {...frame, time: 3500}, 3500);
  assert.equal(sent.length, 2);
  assert.deepEqual(sent[0], {event_type: "input.video.append", mime_type: "image/jpeg", data: "jpeg"});
});

test("reconnect uses the original interaction, and hangup releases the transport", async () => {
  const calls = [];
  const controller = new AbortController();
  await runCall({
    signal: controller.signal,
    connect: async id => {
      calls.push(id);
      return {
        id: "same",
        session: {
          async *receive() {
            if (!id) yield {event_type: "interaction.requires_reconnection"};
            else controller.abort();
          },
          detach() { calls.push("detach"); },
          async cancel() { calls.push("cancel"); },
        },
      };
    },
    onStatus() {}, onCaption() {}, frame: () => null,
  });
  assert.deepEqual(calls, [undefined, "detach", "same", "cancel"]);
});

test("WebSocket calls play Google PCM and release audio on disconnect", async () => {
  const events = [];
  await assert.rejects(runCall({
    signal: new AbortController().signal,
    connect: async () => ({
      id: "test",
      session: {
        async *receive() { yield {event_type: "output.audio.append", data: "AQI="}; },
        detach() { events.push("detach"); },
      },
      openAudio: async () => ({
        play(data) { events.push(data); },
        close() { events.push("close"); },
      }),
    }),
    onStatus: s => events.push(s), frame: () => null, onCaption() {},
  }), /断开/);
  assert.deepEqual(events, ["connecting", "live", "AQI=", "close", "detach"]);
});

test("camera permission resolved after closing cannot revive a preview", async () => {
  const controller = new AbortController();
  let stopped = false;
  const media = {getUserMedia: async () => {
    controller.abort();
    return {getTracks: () => [{stop() { stopped = true; }}]};
  }};
  await assert.rejects(openCamera(controller.signal, () => {}, media), {name: "AbortError"});
  assert.ok(stopped);
});

test("an external webcam cannot silently replace the MacBook camera", async () => {
  const controller = new AbortController();
  const track = {label: "USB Webcam", stop() { this.stopped = true; }};
  const media = {
    getUserMedia: async () => ({getVideoTracks: () => [track], getTracks: () => [track]}),
    enumerateDevices: async () => [{kind: "videoinput", label: track.label}],
  };
  await assert.rejects(openCamera(controller.signal, () => {}, media), /built-in camera/);
  assert.equal(track.stopped, true);
});

test("RTSP stops displaying frames immediately on loss and closes on abort", async () => {
  const controller = new AbortController();
  const updates = [];
  const ws = {close() { this.closed = true; }};
  openRTSP(controller.signal, frame => updates.push(frame), () => ws, async () => ({close() {}}));
  await ws.onmessage({data: new Blob()});
  assert.ok(updates[0]);
  await ws.onmessage({data: "offline"});
  assert.equal(updates.at(-1), null);
  controller.abort();
  assert.equal(ws.closed, true);
});

test("RTSP retries replace the socket and stopping cancels pending retries", t => {
  t.mock.timers.enable({apis: ["setTimeout"]});
  const controller = new AbortController();
  const sockets = [];
  function connect() {
    const ws = {close: t.mock.fn()};
    sockets.push(ws);
    return ws;
  }
  openRTSP(controller.signal, () => {}, connect, async () => {});
  sockets[0].onclose();
  t.mock.timers.tick(2000);
  assert.equal(sockets.length, 2);
  sockets[1].onclose();
  controller.abort();
  t.mock.timers.tick(2000);
  assert.equal(sockets.length, 2);
  for (const ws of sockets) assert.equal(ws.close.mock.callCount(), 0);
});
