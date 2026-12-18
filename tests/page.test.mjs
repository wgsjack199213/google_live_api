import test from "node:test";
import assert from "node:assert/strict";
import {readFile} from "node:fs/promises";
import {parseHTML} from "linkedom";
import {mount} from "../web/main.mjs";
import {CallError} from "../web/live.mjs";

test("voice menu defaults to Fola and stays fixed during a call", async () => {
  const {document} = parseHTML(await readFile("web/index.html", "utf8"));
  const get = id => document.getElementById(id);
  let call;
  const close = mount(document, {configured: true, rtsp: true}, {
    draw: image => image && {time: performance.now()},
    camera: (_, show) => show("camera"),
    microphone: async () => ({getAudioTracks: () => [{enabled: true}]}),
    run: async args => {
      call = args;
      args.onStatus("live");
      await new Promise(resolve => args.signal.addEventListener("abort", resolve));
    },
  });
  try {
    const voice = get("voice");
    assert.deepEqual([...voice.options].map(option => option.value), [
      "Fola", "Daro", "Milo", "Hali", "Lora", "Cleo", "Finn", "Arlo", "Gero", "Tari", "Neno", "Olin",
    ]);
    assert.equal(voice.value, "Fola");
    assert.equal(voice.disabled, false);
    Object.defineProperty(voice, "value", {configurable: true, get: () => "Lora"});
    get("camera").click();
    get("start").click();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(call.voice, "Lora");
    assert.equal(voice.disabled, true);
    close();
    assert.equal(voice.disabled, false);
    assert.equal(voice.value, "Lora");
  } finally {
    close();
  }
});

test("memory notice, configured window and playback are separate from camera capture", async () => {
  const {document} = parseHTML(await readFile("web/index.html", "utf8"));
  const get = id => document.getElementById(id);
  const memory = {before: 5, after: 1};
  let call, display;
  const close = mount(document, {configured: true, rtsp: true, memory}, {
    draw: image => image && {time: performance.now(), source: image},
    camera: (_, show) => { display = show; show("camera"); },
    microphone: async () => ({getAudioTracks: () => [{enabled: true}]}),
    run: async args => {
      call = args;
      args.onStatus("live");
      await new Promise(resolve => args.signal.addEventListener("abort", resolve));
    },
  });
  try {
    assert.match(document.querySelector("footer").textContent, /保存.*回放.*Google/);
    get("camera").click();
    get("start").click();
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(call.memory, memory);
    const composite = document.createElement("canvas");
    call.onMemory("recall_memory", {status: "pending"});
    call.onPlayback(composite);
    assert.match(get("memoryStatus").textContent, /回放/);
    display("new original");
    assert.equal(call.frame().source, "new original");
    assert.ok(get("video").hidden);
    assert.equal(get("playback").firstElementChild, composite);
    call.onMemory("save_memory", {status: "partial", frame_count: 3, target: 6});
    assert.match(get("memoryStatus").textContent, /不完整.*3\/6/);
    display(null);
    assert.ok(get("empty").hidden);
    display("resumed");
    call.onPlayback(null);
    assert.equal(get("video").hidden, false);
    call.onMemory("recall_memory", {status: "pending"});
    close();
    assert.doesNotMatch(get("memoryStatus").textContent, /正在/);
    call.onPlayback(composite);
    assert.equal(get("playback").childElementCount, 0);
  } finally {
    close();
  }
});

test("captions follow new text only while the reader is at the bottom", async t => {
  const {document} = parseHTML(await readFile("web/index.html", "utf8"));
  const get = id => document.getElementById(id);
  const panel = get("captions");
  // linkedom does not lay out text. Simulate 100px per paragraph.
  Object.defineProperties(panel, {
    clientHeight: {value: 100},
    scrollHeight: {get: () => panel.children.length * 100},
    scrollTop: {value: 0, writable: true},
  });
  let show;
  const close = mount(document, {configured: true, rtsp: true}, {
    draw: image => image && {time: performance.now()},
    rtsp: (_, display) => display({}),
    microphone: async () => ({getAudioTracks: () => [{enabled: true}]}),
    run: ({onCaption, signal}) => {
      show = onCaption;
      return new Promise(resolve => signal.addEventListener("abort", resolve));
    },
  });
  t.after(close);
  get("rtsp").click();
  const call = get("start").onclick();
  await new Promise(resolve => setImmediate(resolve));
  const rows = [
    {id: "a", source: "user", text: "问"},
    {id: "b", source: "model", text: "答"},
  ];
  show(rows);
  assert.equal(panel.scrollTop, 100);
  panel.scrollTop = 20;
  rows.push({id: "c", source: "user", text: "再问"});
  show(rows);
  assert.equal(panel.scrollTop, 20);
  panel.scrollTop = 200;
  rows.push({id: "d", source: "model", text: "再答"});
  show(rows);
  assert.equal(panel.scrollTop, 300);
  const retained = panel.children[2];
  rows[3].text += "\n补充";
  show(rows.slice(2));
  assert.equal(panel.firstElementChild, retained);
  assert.equal(panel.textContent, "我再问Gemini再答\n补充");
  assert.match(document.querySelector(".transcript h2").textContent, /最近 5 轮/);
  get("stop").click();
  await call;
  assert.equal(panel.textContent, "");
});

test("connection failure stays visible on the preview until the user retries", async t => {
  const {document} = parseHTML(await readFile("web/index.html", "utf8"));
  const get = id => document.getElementById(id);
  let stopped = false;
  const close = mount(document, {configured: true, rtsp: true}, {
    draw: image => image && {time: performance.now()},
    rtsp: (_, display) => display({}),
    microphone: async signal => {
      signal.addEventListener("abort", () => stopped = true);
      return {getAudioTracks: () => [{enabled: true}]};
    },
    run: async () => { throw new CallError("Google 连接超时，请检查代理。"); },
  });
  t.after(close);
  get("rtsp").click();
  await get("start").onclick();
  assert.ok(stopped);
  assert.equal(get("status").textContent, "连接失败");
  assert.match(get("detail").textContent, /检查代理/);
  get("rtsp").click();
  assert.equal(get("status").textContent, "本地预览");
  assert.doesNotMatch(get("detail").textContent, /检查代理/);
});

test("preview is local; mute, RTSP loss, resume and hangup keep separate lifecycles", async () => {
  const {document} = parseHTML(await readFile("web/index.html", "utf8"));
  const get = id => document.getElementById(id);
  let display, call, micRequests = 0;
  const track = {enabled: true};
  const stream = {getAudioTracks: () => [track]};
  mount(document, {configured: true, rtsp: true}, {
    draw: image => image ? {time: performance.now()} : null,
    rtsp(signal, cb) { display = cb; },
    microphone: async signal => {
      micRequests++;
      signal.addEventListener("abort", () => track.stopped = true);
      return stream;
    },
    run: async args => {
      call = args;
      args.onStatus("live");
      args.onCaption([{source: "user", text: "你好"}]);
      await new Promise(resolve => args.signal.addEventListener("abort", resolve));
    },
  });
  get("rtsp").click();
  assert.ok(get("start").disabled);
  display({});
  assert.equal(micRequests, 0);
  assert.equal(call, undefined);
  assert.equal(get("start").disabled, false);
  get("start").click();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(micRequests, 1);
  assert.match(get("captions").textContent, /你好/);
  get("mute").click();
  assert.equal(track.enabled, false);
  display(null);
  assert.equal(call.frame(), null);
  assert.equal(call.signal.aborted, false);
  display({});
  assert.ok(call.frame());
  get("stop").click();
  assert.ok(track.stopped);
  assert.equal(call.signal.aborted, true);
  assert.equal(get("captions").textContent, "");
  assert.equal(call.frame(), null);
  assert.equal(get("camera").disabled, false);
});
