import test from "node:test";
import assert from "node:assert/strict";
import { Captions, runCall, VideoSender } from "../web/live.mjs";
import { openCamera, openRTSP } from "../web/media.mjs";

test("a save call uploads an independent live JPEG once, without blocking audio", async t => {
  t.mock.timers.enable({apis: ["setInterval", "setTimeout"]});
  const controller = new AbortController();
  const sent = [], uploads = [], played = [], logs = [];
  let pixels = "original";
  let now = 0;
  t.mock.method(performance, "now", () => now);
  const frame = () => ({time: now, jpeg: () => btoa(pixels)});
  t.mock.method(globalThis, "fetch", async (url, {body}) => {
    if (url === "/api/log") {
      logs.push(JSON.parse(body));
      throw new Error("offline log endpoint");
    }
    uploads.push([url, body]);
    return Response.json({status: "partial", id: "abc", offsets: [-100], target: 10});
  });
  const event = {event_type: "function_call", name: "save_memory", call_id: "1", arguments: {keywords: ["钥匙"]}};
  const session = {
    async *receive() {
      now = 1000;
      t.mock.timers.tick(1000);
      now = 1100;
      pixels = "changed";
      yield {...event, arguments: {...event.arguments, token: "private"}, data: "private"};
      yield event;
      yield {event_type: "output.audio.append", data: "pcm"};
      now = 3100;
      t.mock.timers.tick(2000);
      await new Promise(resolve => setImmediate(resolve));
      controller.abort();
    },
    send: e => sent.push(e), async cancel() {},
  };
  await runCall({
    signal: controller.signal, connect: async () => ({id: "test", session,
      openAudio: () => ({play: data => played.push(data), close() {}})}),
    frame: () => now > 1100 ? null : frame(), onStatus() {}, onCaption() {},
    memory: {before: 8, after: 2},
  });
  assert.deepEqual(played, ["pcm"]);
  assert.equal(uploads.length, 1);
  const [[url, body]] = uploads;
  assert.equal(url, "/api/memory/save");
  assert.deepEqual(JSON.parse(body.get("metadata")).offsets, [-100]);
  assert.equal(await body.get("frame").text(), "original");
  assert.deepEqual(sent.filter(e => e.event_type === "function_result"), [{
    event_type: "function_result", call_id: "1", name: "save_memory", is_error: false,
    result: {status: "partial", memory_id: "abc", frame_count: 1, target: 10},
  }]);
  assert.deepEqual(logs.filter(e => e.event_type.startsWith("function_")), [
    event, {...sent.find(e => e.event_type === "function_result"), delivery: "sent", elapsed_ms: 2000},
  ]);
  assert.doesNotMatch(JSON.stringify(logs), /private|original|pcm/);
});

test("logs distinguish tool failure from inability to deliver its reply", async t => {
  const logs = [];
  t.mock.method(globalThis, "fetch", async (_, {body}) => {
    logs.push(JSON.parse(body));
    return new Response(null, {status: 204});
  });
  const controller = new AbortController();
  const session = {
    async *receive() {
      yield {event_type: "function_call", call_id: "empty", name: "save_memory", arguments: {keywords: ["钥匙"]}};
      await new Promise(resolve => setImmediate(resolve));
      controller.abort();
    },
    send() { throw new Error("sensitive network detail"); },
    detach() {}, async cancel() {},
  };
  await runCall({signal: controller.signal, connect: async () => ({id: "test", session}),
    memory: {before: 2, after: 0}, frame: () => null, onStatus() {}, onCaption() {}});
  const result = logs.find(e => e.event_type === "function_result");
  assert.equal(result.is_error, true);
  assert.equal(result.result.status, "failed");
  assert.equal(result.delivery, "send_failed");
  assert.doesNotMatch(JSON.stringify(logs), /sensitive/);
});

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

test("hangup stops sampling immediately and clears playback only once while the transport drains", async t => {
  t.mock.timers.enable({apis: ["setInterval"]});
  const controller = new AbortController();
  const views = [];
  let reads = 0;
  const session = {
    async *receive() {
      controller.abort();
      t.mock.timers.tick(2000);
      return;
    },
    async cancel() {},
  };
  await runCall({
    signal: controller.signal, connect: async () => ({id: "test", session}),
    onStatus() {}, onCaption() {}, onPlayback: canvas => views.push(canvas),
    frame() { reads++; return null; },
  });
  assert.equal(reads, 0);
  assert.deepEqual(views, [null]);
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
