import {GoogleGenAI, InteractionWebRTCTransport} from "./genai.js";
import {socketAudio} from "./media.mjs";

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

  async tick(session, frame, now = performance.now()) {
    const {dataChannel, peerConnection} = session.transport ?? {};
    if (this.sending || !frame || frame.time <= this.lastFrame || now - frame.time > 1500 ||
        now - this.lastSent < 1000) return;
    if (session.transport && (dataChannel?.readyState !== "open" || dataChannel.bufferedAmount > 0)) return;
    const limit = Math.min(peerConnection?.sctp?.maxMessageSize || 65536, 65536);
    const data = frame.jpeg(limit - 256);
    if (!data) return;
    this.lastFrame = frame.time;
    this.lastSent = now;
    this.sending = true;
    try {
      await session.send({event_type: "input.video.append", mime_type: "image/jpeg", data});
    } finally {
      this.sending = false;
    }
  }
}

async function credentials(interactionId, signal) {
  try {
    const response = await fetch(interactionId ? "/api/reconnect" : "/api/session", {
      method: "POST",
      headers: {"Content-Type": "application/json"},
      body: JSON.stringify({interactionId}),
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

export function connector(stream, audio, signal, onStatus = () => {}) {
  let useSocket = false;
  return async interactionId => {
    const {interactionId: id, authToken} = await credentials(interactionId, signal);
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

export async function runCall({signal, connect, frame, onStatus, onCaption}) {
  const video = new VideoSender();
  const captions = new Captions();
  let interactionId;
  connections: while (!signal.aborted) {
    onStatus(interactionId ? "reconnecting" : "connecting");
    const {id, session, openAudio} = await connect(interactionId);
    const cancel = () => void session.cancel().catch(() => session.detach());
    if (signal.aborted) return cancel();
    signal.addEventListener("abort", cancel, {once: true});
    let sound, timer;
    try {
      if (openAudio) {
        try {
          sound = await openAudio();
        } catch {
          throw new CallError("已连接 Google，但无法启动音频。请重启本地服务并使用最新版 Chrome。");
        }
      }
      if (signal.aborted) return;
      onStatus("live");
      timer = setInterval(() => {
        video.tick(session, frame()).catch(() => session.detach());
      }, 200);
      for await (const event of session.receive()) {
        if (signal.aborted) return;
        if (event.event_type === "output.audio.append" && event.data) {
          sound?.play(event.data);
          continue;
        }
        if (event.event_type === "interaction.requires_reconnection") {
          interactionId = id;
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
      clearInterval(timer);
      sound?.close();
      signal.removeEventListener("abort", cancel);
      if (!signal.aborted) session.detach();
    }
  }
}
