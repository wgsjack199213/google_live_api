import test from "node:test";
import assert from "node:assert/strict";
import {CallError, connector, VideoSender} from "../web/live.mjs";

async function memoryReply(session, sent) {
  const reply = {event_type: "function_result", call_id: "offline", name: "recall_memory",
    is_error: false, result: {status: "not_found"}};
  await session.send(reply);
  assert.deepEqual(sent.at(-1), reply);
}

function failedRTC(t, status = 200) {
  const rtc = globalThis.RTCPeerConnection;
  const ws = globalThis.WebSocket;
  const sent = [];
  let socket, closed = false;
  t.after(() => Object.assign(globalThis, {RTCPeerConnection: rtc, WebSocket: ws}));
  const fetch = t.mock.method(globalThis, "fetch", async url => {
    if (url === "/api/session") {
      return Response.json({interactionId: "same", authToken: "auth_tokens/temporary"});
    }
    return Response.json({answer_sdp: "answer"}, {status});
  });
  globalThis.RTCPeerConnection = class extends EventTarget {
    createDataChannel() { return {readyState: "connecting", close() {}}; }
    async createOffer() { return {sdp: "offer"}; }
    async setLocalDescription() {}
    async setRemoteDescription() {
      this.iceConnectionState = "failed";
      this.dispatchEvent(new Event("iceconnectionstatechange"));
    }
    close() { closed = true; }
  };
  globalThis.WebSocket = class {
    constructor(url) {
      socket = this;
      this.url = new URL(url);
      queueMicrotask(() => this.onopen());
    }
    send(message) { sent.push(JSON.parse(message)); }
    close() { this.closed = true; }
    receive(event) { this.onmessage({data: JSON.stringify(event)}); }
  };
  return {sent, fetch, get socket() { return socket; }, get rtcClosed() { return closed; }};
}

test("ICE failure reuses one interaction over WSS and waits for Google confirmation", async t => {
  const net = failedRTC(t);
  const phases = [];
  const connect = connector({getTracks: () => []}, {}, new AbortController().signal, s => phases.push(s));
  const pending = connect();
  let ready = false;
  pending.then(() => ready = true, () => {});
  await new Promise(resolve => setImmediate(resolve));
  assert.ok(net.rtcClosed);
  assert.ok(net.socket, "WebSocket should open after WebRTC fails");
  assert.equal(ready, false);
  assert.equal(net.socket.url.protocol, "wss:");
  assert.equal(net.socket.url.searchParams.get("auth_token"), "auth_tokens/temporary");
  assert.deepEqual(net.sent, [{event_type: "interaction.connect", id: "same"}]);
  assert.ok(phases.includes("switching"));
  net.socket.receive({event_type: "interaction.connected"});
  const {id, session, openAudio} = await pending;
  assert.equal(id, "same");
  assert.equal(typeof openAudio, "function");
  assert.equal(net.fetch.mock.callCount(), 2);
  await new VideoSender().tick(session, {time: 0, jpeg: () => "image"}, 0);
  assert.equal(net.sent.at(-1).event_type, "input.video.append");
  await memoryReply(session, net.sent);
  await session.cancel();
  assert.ok(net.socket.closed);
});

test("WebRTC HTTP 429 surfaces immediately without starting a fallback", async t => {
  const net = failedRTC(t, 429);
  const connect = connector({getTracks: () => []}, {}, new AbortController().signal);
  await assert.rejects(connect(), e => e instanceof CallError && /429/.test(e.message));
  assert.equal(net.socket, undefined);
});

test("hangup while waiting for WSS confirmation closes the socket", async t => {
  const net = failedRTC(t);
  const controller = new AbortController();
  const pending = connector({getTracks: () => []}, {}, controller.signal)();
  const rejected = assert.rejects(pending, {name: "AbortError"});
  await new Promise(resolve => setImmediate(resolve));
  controller.abort();
  await rejected;
  assert.ok(net.socket.closed);
});

test("bundled Google SDK negotiates the WebRTC endpoint and sends video on events", async t => {
  const requests = [];
  const sent = [];
  const original = globalThis.RTCPeerConnection;
  t.after(() => { globalThis.RTCPeerConnection = original; });
  t.mock.method(globalThis, "fetch", async (url, init) => {
    requests.push([String(url), JSON.parse(init.body)]);
    return Response.json(requests.length === 1
      ? {interactionId: "local-test", authToken: "auth_tokens/temporary"}
      : {answer_sdp: "offline-answer"});
  });
  globalThis.RTCPeerConnection = class extends EventTarget {
    addTrack(track) { return {track}; }
    addTransceiver() {}
    createDataChannel(name) {
      assert.equal(name, "events");
      this.channel = {readyState: "open", bufferedAmount: 0,
        send: data => sent.push(JSON.parse(data)), close() {}};
      return this.channel;
    }
    async createOffer() { return {sdp: "offline-offer"}; }
    async setLocalDescription(offer) { this.localDescription = offer; }
    async setRemoteDescription(answer) {
      assert.equal(answer.sdp, "offline-answer");
      this.channel.onopen?.();
      this.dispatchEvent(Object.assign(new Event("track"), {track: {kind: "audio"}}));
    }
    close() {}
  };
  const mic = {kind: "audio", enabled: true};
  const stream = {getTracks: () => [mic]};
  const audio = {play: t.mock.fn()};
  const {session} = await connector(stream, audio, new AbortController().signal)();
  try {
    assert.ok(audio.play.mock.callCount() > 0);
    assert.equal(requests[0][0], "/api/session");
    assert.deepEqual(requests[0][1], {voice: "Fola"});
    assert.match(requests[1][0], /\/v1beta\/interactions\/local-test:webrtc/);
    assert.deepEqual(requests[1][1], {offer_sdp: "offline-offer"});
    await new VideoSender().tick(session, {time: 0, jpeg: () => "demo"}, 0);
    assert.equal(sent[0].event_type, "input.video.append");
    await memoryReply(session, sent);
  } finally {
    await session.cancel();
  }
});
