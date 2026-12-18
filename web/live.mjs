import {GoogleGenAI, InteractionWebRTCTransport} from "./genai.js";
import {composeFrame, socketAudio} from "./media.mjs";
import {executeTool, FrameBuffer, MemoryPlayer} from "./memory.mjs";

const CONNECT_TIMEOUT_MS = 10_000;

export class Captions {
  turns = [];
  active = new Map();

  get rows() {
    return this.turns.flat();
  }

  update({event_type, transcript_id: id, source, transcription_type, text}) {
    source ??= "model";
    if (event_type === "output.transcript.start") {
      this.active.set(id, {id, source, text: ""});
    } else if (event_type === "output.transcript.stop") {
      this.active.delete(id);
    } else if (event_type === "output.transcript.delta" && transcription_type !== "interim" && text) {
      const row = this.active.get(id) ?? {id, source, text: ""};
      if (!row.text) {
        this.active.set(id, row);
        const last = this.turns.at(-1)?.at(-1);
        if (!last || (row.source === "user" && last.source === "model")) {
          this.turns.push([]);
          if (this.turns.length > 5) this.turns.shift();
        }
        this.turns.at(-1).push(row);
      }
      row.text += text;
      return this.rows;
    }
  }
}

export class VideoSender {
  lastSent = -Infinity;
  lastFrame = -Infinity;
  sending = false;

  constructor(player) {
    this.player = player;
  }

  async tick(session, frame, now = performance.now()) {
    const {dataChannel, peerConnection} = session.transport ?? {};
    if (this.sending || now - this.lastSent < 1000) return;
    if (session.transport && (dataChannel?.readyState !== "open" || dataChannel.bufferedAmount > 0)) return;
    const item = this.player?.current;
    const fresh = frame && now - frame.time <= 1500;
    if (!item && (this.player?.playing || !fresh || frame.time <= this.lastFrame)) return;
    const event = {event_type: "input.video.append", mime_type: "image/jpeg", data: ""};
    const limit = Math.min(peerConnection?.sctp?.maxMessageSize || 65536, 65536);
    // All fields including base64 are ASCII, so one character is one wire byte.
    const budget = limit - JSON.stringify(event).length;
    let composite;
    if (item) {
      try {
        composite = composeFrame(fresh && frame.source, item, budget);
      } catch {
        this.player.fail();
        return;
      }
    }
    event.data = composite ? composite.data : frame.jpeg(budget);
    if (!event.data || event.data.length > budget) return;
    if (fresh) this.lastFrame = frame.time;
    this.lastSent = now;
    this.sending = true;
    try {
      await session.send(event);
      if (item) this.player.sent(item, composite.canvas);
    } finally {
      this.sending = false;
    }
  }
}

async function credentials(interactionId, signal, voice) {
  try {
    const response = await fetch(interactionId ? "/api/reconnect" : "/api/session", {
      method: "POST",
      headers: {"Content-Type": "application/json"},
      body: JSON.stringify(interactionId ? {interactionId} : {voice}),
      signal: AbortSignal.any([signal, AbortSignal.timeout(35000)]),
    });
    const result = await response.json();
    if (!response.ok) throw new CallError(result.error);
    return result;
  } catch (err) {
    signal.throwIfAborted();
    if (err instanceof CallError) throw err;
    throw new CallError(err.name === "TimeoutError" ? "创建 Google 会话超时，请检查网络和代理。" : "本地服务不可用，请重启应用。");
  }
}

async function connectSocket(client, id, signal) {
  let session, timer;
  const detach = () => session?.detach();
  try {
    session = await client.interactions.connect(id, {api_version: "v1beta"}, {timeout_ms: CONNECT_TIMEOUT_MS});
    signal.throwIfAborted();
    signal.addEventListener("abort", detach, {once: true});
    // The SDK resolves on WebSocket upgrade, before Google accepts the interaction.
    timer = setTimeout(detach, CONNECT_TIMEOUT_MS);
    const {value} = await session.receive().next();
    signal.throwIfAborted();
    if (value?.event_type !== "interaction.connected") {
      if (value?.error?.code === 429 || value?.error?.code === "RESOURCE_EXHAUSTED") {
        throw new CallError("Google 限流（429），请稍后再试。");
      }
      throw new CallError("Google 未确认 WebSocket 会话，请稍后重新连接。");
    }
    return session;
  } catch (err) {
    detach();
    signal.throwIfAborted();
    if (err instanceof CallError) throw err;
    throw new CallError("无法通过 WebSocket 连接 Google，请检查浏览器代理是否支持 WSS。");
  } finally {
    clearTimeout(timer);
    signal.removeEventListener("abort", detach);
  }
}

export function connector(stream, audio, signal, onStatus = () => {}, voice = "Fola") {
  let useSocket = false;
  return async interactionId => {
    const {interactionId: id, authToken} = await credentials(interactionId, signal, voice);
    signal.throwIfAborted();
    const client = new GoogleGenAI({apiKey: authToken, apiVersion: "v1beta"});
    if (!useSocket) {
      const transport = new InteractionWebRTCTransport({mediaStream: stream, audioElement: audio});
      const close = () => transport.close();
      signal.addEventListener("abort", close, {once: true});
      try {
        const session = await client.interactions.connect(id,
          {transport, api_version: "v1beta"}, {timeout_ms: CONNECT_TIMEOUT_MS});
        return {id, session};
      } catch (err) {
        close();
        signal.throwIfAborted();
        if (err.httpStatus === 429) throw new CallError("Google 限流（HTTP 429），请稍后再试。");
        if (err.httpStatus === 401 || err.httpStatus === 403) {
          throw new CallError(`Google 拒绝了通话（HTTP ${err.httpStatus}），请检查项目权限。`);
        }
        useSocket = true;
      } finally {
        signal.removeEventListener("abort", close);
      }
    }
    onStatus("switching");
    const session = await connectSocket(client, id, signal);
    return {id, session, openAudio: () => socketAudio(stream, session, signal)};
  };
}

export class CallError extends Error {}

// The Google connection bypasses Python. Forward only diagnostics, never whole SDK events.
async function report(event) {
  try {
    await fetch("/api/log", {
      method: "POST", headers: {"Content-Type": "application/json"},
      body: JSON.stringify(event), keepalive: true,
    });
  } catch {
    // Diagnostics must not block media, cancel a tool, or detach the session.
  }
}

async function dispatchTool(event, {buffer, player, onMemory, send}) {
  const started = performance.now();
  const words = event.arguments?.keywords;
  const keywords = Array.isArray(words)
    ? words.filter(w => typeof w === "string").slice(0, 12).map(w => w.slice(0, 64)) : [];
  void report({event_type: "function_call", name: event.name, call_id: event.call_id, arguments: {keywords}});
  const reply = await executeTool(event, buffer, player, onMemory);
  let delivery = "send_failed";
  try {
    delivery = await send(reply);
  } finally {
    void report({...reply, delivery, elapsed_ms: Math.round(performance.now() - started)});
  }
}

export async function runCall({
  signal, connect, frame, onStatus, onCaption,
  memory = {before: 8, after: 2}, onMemory = () => {}, onPlayback,
}) {
  const player = new MemoryPlayer(onPlayback);
  const video = new VideoSender(player);
  const captions = new Captions();
  const seen = new Set();
  let interactionId;
  connections: while (!signal.aborted) {
    onStatus(interactionId ? "reconnecting" : "connecting");
    let connection;
    try {
      connection = await connect(interactionId);
    } catch (error) {
      void report({event_type: "connection", status: signal.aborted ? "closed" : "failed", transport: "unknown"});
      throw error;
    }
    const {id, session, openAudio} = connection;
    const transport = openAudio ? "WSS" : "WebRTC";
    let exitStatus = "failed";
    const buffer = new FrameBuffer(memory, performance.now());
    let sound, timer, sampler, closed = false;
    function close() {
      if (closed) return;
      closed = true;
      clearInterval(sampler);
      clearInterval(timer);
      buffer.close();
      player.close();
      sound?.close();
      signal.removeEventListener("abort", close);
      if (signal.aborted) void session.cancel().catch(() => session.detach());
      else session.detach();
      void report({event_type: "connection", status: signal.aborted ? "closed" : exitStatus, transport});
    }
    async function send(reply) {
      if (closed) return "skipped";
      await session.send(reply);
      return "sent";
    }
    if (signal.aborted) return close();
    signal.addEventListener("abort", close, {once: true});
    try {
      if (openAudio) {
        try {
          sound = await openAudio();
        } catch {
          throw new CallError("已连接 Google，但无法启动音频。请重启本地服务并使用最新版 Chrome。");
        }
      }
      if (closed) return sound?.close();
      onStatus("live");
      void report({event_type: "connection", status: "connected", transport});
      sampler = setInterval(() => buffer.sample(frame()), 1000);
      timer = setInterval(() => {
        video.tick(session, frame()).catch(close);
      }, 200);
      for await (const event of session.receive()) {
        if (closed) break;
        if (event.event_type === "function_call") {
          if (!event.call_id || seen.has(event.call_id)) continue;
          seen.add(event.call_id);
          void dispatchTool(event, {buffer, player, onMemory, send}).catch(close);
          continue;
        }
        if (event.event_type === "output.audio.append" && event.data) {
          sound?.play(event.data);
          continue;
        }
        if (event.event_type === "interaction.requires_reconnection") {
          interactionId = id;
          exitStatus = "reconnecting";
          continue connections;
        }
        if (event.event_type === "error" || event.event_type === "interaction.failed") {
          throw new CallError("Gemini 返回错误，请检查模型权限和可用配额。");
        }
        const rows = captions.update(event);
        if (rows) onCaption(rows);
      }
      if (!signal.aborted) throw new CallError("通话已断开，请重新选择视频源。");
    } finally {
      close();
    }
  }
}
