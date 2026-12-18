import test from "node:test";
import assert from "node:assert/strict";
import {FrameBuffer, MemoryPlayer} from "../web/memory.mjs";
import {VideoSender, runCall} from "../web/live.mjs";

function uploads(t) {
  const forms = [];
  t.mock.method(globalThis, "fetch", async (_, {body}) => {
    const meta = JSON.parse(body.get("metadata"));
    forms.push(meta);
    return Response.json({id: "clip", offsets: meta.offsets, target: 10,
      status: meta.offsets.length === 10 ? "saved" : "partial"});
  });
  return forms;
}

const frame = time => ({time, jpeg: () => btoa(String(time))});

test("only fresh snapshots in [call - 8s, call + 2s) belong to a clip", async t => {
  t.mock.timers.enable({apis: ["setTimeout"]});
  const forms = uploads(t);
  const buffer = new FrameBuffer({before: 8, after: 2});
  for (let time = 0; time <= 10000; time += 1000) buffer.sample(frame(time), time);
  const first = buffer.save(["钥匙"], 10000);
  buffer.sample(frame(11000), 11000);
  buffer.sample(frame(12000), 12000);
  t.mock.timers.tick(2000);
  assert.equal((await first).status, "saved");
  assert.deepEqual(forms[0].offsets, [-8000, -7000, -6000, -5000, -4000, -3000, -2000, -1000, 0, 1000]);
});

test("hangup flushes overlapping saves, not preview, repeated or stale frames", async t => {
  const forms = uploads(t);
  const buffer = new FrameBuffer({before: 8, after: 2}, 500);
  buffer.sample(frame(300), 600);
  buffer.sample(frame(1600), 1600);
  buffer.sample(frame(1600), 2600);
  buffer.sample(frame(1700), 3600);
  const first = buffer.save(["一"], 3700);
  buffer.sample(frame(4600), 4600);
  const second = buffer.save(["二"], 4700);
  buffer.close();
  await Promise.all([first, second]);
  assert.deepEqual(forms.map(m => m.offsets), [[-2100, 900], [-3100, -100]]);
  await assert.rejects(new FrameBuffer({before: 2, after: 0}).save(["空"]), /画面/);
  assert.equal(forms.length, 2);
});

const flush = () => new Promise(resolve => setImmediate(resolve));

function clips(t, logs = []) {
  const closed = [];
  t.mock.timers.enable({apis: ["setTimeout", "setInterval"]});
  t.mock.method(globalThis, "fetch", async (url, {body}) => {
    if (url === "/api/log") {
      logs.push(JSON.parse(body));
      return new Response(null, {status: 204});
    }
    const {keywords, id, index} = JSON.parse(body);
    if (url === "/api/memory/frame") return new Response(`${id}:${index}`);
    assert.equal(url, "/api/memory/recall");
    return Response.json(keywords[0] === "miss" ? {status: "not_found"} :
      {id: keywords[0], recorded_at: 1700000000000, offsets: [-1000, 0]});
  });
  const original = globalThis.createImageBitmap;
  globalThis.createImageBitmap = async blob => {
    const name = await blob.text();
    return {name, width: 640, height: 360, close: () => closed.push(name)};
  };
  t.after(() => { globalThis.createImageBitmap = original; });
  return closed;
}

test("recall advances only after each send, then resolves once and releases images", async t => {
  const closed = clips(t);
  const shown = [];
  const player = new MemoryPlayer(image => shown.push(image));
  let settled = false;
  const result = player.recall(["a"]).then(value => { settled = true; return value; });
  await flush();
  assert.equal(player.current.image.name, "a:0");
  player.sent(player.current, "left+0");
  await flush();
  assert.equal(settled, false);
  assert.equal(player.current.image.name, "a:1");
  player.sent(player.current, "left+1");
  assert.deepEqual(await result, {status: "completed", memory_id: "a",
    recorded_at: 1700000000000, frames_sent: 2, total_frames: 2});
  assert.deepEqual(shown, ["left+0", "left+1"]);
  t.mock.timers.tick(1000);
  assert.equal(shown.at(-1), null);
  assert.deepEqual(closed, ["a:0", "a:1"]);
});

test("miss leaves playback alone; replacement interrupts, ignores stale sends and times out", async t => {
  clips(t);
  const shown = [];
  const player = new MemoryPlayer(image => shown.push(image));
  const first = player.recall(["old"]);
  await flush();
  player.sent(player.current, "old:0");
  await flush();
  const stale = player.current;
  assert.deepEqual(await player.recall(["miss"]), {status: "not_found"});
  assert.equal(player.current, stale);
  const next = player.recall(["next"]);
  await flush();
  assert.equal((await first).status, "interrupted");
  player.sent(stale, "wrong");
  assert.equal(player.current.image.name, "next:0");
  player.sent(player.current, "next:0");
  await flush();
  t.mock.timers.tick(15000);
  const result = await next;
  assert.equal(result.status, "timeout");
  assert.equal(result.frames_sent, 1);
  assert.ok(!shown.includes("wrong"));
  assert.equal(shown.at(-1), null);
  assert.ok(!player.current);
});

function canvasStub(t, labels = [], images = []) {
  const doc = globalThis.document;
  t.after(() => { globalThis.document = doc; });
  globalThis.document = {createElement: () => ({
    getContext: () => ({
      fillRect() {}, fillText(text) { labels.push(text); },
      drawImage(source) { images.push(source.name); },
    }),
    toDataURL() { return "data:image/jpeg;base64," + "a".repeat(this.width === 960 ? 1200 : 900); },
  })};
}

test("one bounded video stream carries LIVE + MEMORY even during camera loss", async t => {
  clips(t);
  const labels = [], images = [], sent = [], screens = [];
  canvasStub(t, labels, images);
  const player = new MemoryPlayer(image => screens.push(image));
  const sender = new VideoSender(player);
  const channel = {readyState: "open", bufferedAmount: 10};
  const session = {transport: {dataChannel: channel, peerConnection: {sctp: {maxMessageSize: 1024}}},
    send: e => sent.push(e)};
  const result = player.recall(["keys"]);
  await flush();
  const live = {time: 900, source: {name: "camera", width: 640, height: 360}, jpeg: () => "plain"};
  await sender.tick(session, live, 950);
  assert.equal(sent.length, 0);
  channel.bufferedAmount = 0;
  await sender.tick(session, live, 1000);
  assert.equal(screens.length, 1);
  assert.ok(screens[0].width < 960);
  assert.ok(images.includes("camera") && images.includes("keys:0"));
  assert.match(labels.join(" "), /LIVE.*MEMORY.*01\/02/);
  await flush();
  await sender.tick(session, null, 1999);
  assert.equal(sent.length, 1);
  await sender.tick(session, null, 2000);
  assert.match(labels.join(" "), /NO SIGNAL/);
  assert.equal((await result).frames_sent, 2);
  assert.equal(sent.length, 2);
  for (const event of sent) {
    assert.equal(event.event_type, "input.video.append");
    assert.ok(JSON.stringify(event).length <= 1024);
  }
});

test("runCall dispatches recall, returns one result after the images and cleans up on reconnect", async t => {
  const logs = [];
  const closed = clips(t, logs);
  canvasStub(t);
  let now = 0;
  t.mock.method(performance, "now", () => now);
  const events = [], views = [], statuses = [];
  const controller = new AbortController();
  const call = {event_type: "function_call", name: "recall_memory", call_id: "a", arguments: {keywords: ["key"]}};
  const connect = async previous => ({
    id: "id", session: {
      async *receive() {
        if (previous) {
          yield {...call, call_id: "b"};
          await flush();
          controller.abort();
          return;
        }
        yield call;
        await flush();
        for (now = 1000; now <= 2000; now += 1000) {
          t.mock.timers.tick(1000);
          await flush();
        }
        yield {...call, call_id: "b"};
        await flush();
        yield {event_type: "interaction.requires_reconnection"};
      },
      send: event => events.push(event), async cancel() {}, detach() {},
    },
  });
  await runCall({signal: controller.signal, connect, frame: () => null,
    onStatus() {}, onCaption() {}, onPlayback: canvas => views.push(canvas),
    onMemory: (name, result) => statuses.push([name, result.status])});
  await flush();
  assert.deepEqual(events.map(e => e.event_type), ["input.video.append", "input.video.append", "function_result"]);
  assert.equal(events[2].call_id, "a");
  assert.equal(events[2].is_error, false);
  assert.equal(events[2].result.status, "completed");
  assert.ok(statuses.some(([name, status]) => name === "recall_memory" && status === "completed"));
  assert.equal(views.filter(Boolean).length, 2);
  assert.equal(views.at(-1), null);
  assert.deepEqual(closed, ["key:0", "key:1", "key:0"]);
  const results = logs.filter(e => e.event_type === "function_result");
  assert.deepEqual(results.map(e => [e.call_id, e.result.status, e.delivery]),
    [["a", "completed", "sent"], ["b", "interrupted", "skipped"]]);
  assert.deepEqual(logs.filter(e => e.event_type === "connection").map(e => e.status),
    ["connected", "reconnecting", "connected", "closed"]);
});
