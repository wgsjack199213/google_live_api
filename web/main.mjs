import {CallError, connector, runCall} from "./live.mjs";
import {capture, openCamera, openRTSP, previewCanvas} from "./media.mjs";

function drawWave(doc) {
  const wave = doc.getElementById("wave");
  for (let i = 0; i < 32; i++) {
    const line = doc.createElementNS("http://www.w3.org/2000/svg", "path");
    const points = [];
    for (let x = 0; x <= 800; x += 3) {
      const envelope = Math.exp(-(((x - 400) / 220) ** 2));
      const y = 100 + envelope * (57 * Math.sin(x / 49 + i / 13) + 32 * Math.cos(x / 31 - i / 18));
      points.push(`${x},${y.toFixed(1)}`);
    }
    line.setAttribute("d", "M" + points.join(" "));
    line.setAttribute("opacity", String(0.28 + i / 80));
    wave.append(line);
  }
}

const microphone = signal => capture(signal, {
  audio: {echoCancellation: true, noiseSuppression: true, autoGainControl: true},
  video: false,
});

const labels = {
  idle: "待机", loading: "连接摄像头", preview: "本地预览",
  connecting: "正在连接", switching: "正在连接 WebSocket", live: "通话中", reconnecting: "恢复通话中",
  failed: "连接失败", disconnected: "通话中断",
};

export function mount(doc, config, devices = {}) {
  const get = id => doc.getElementById(id);
  const draw = devices.draw ?? previewCanvas(get("video"));
  const audio = get("audio");
  const playback = get("playback");
  const memoryStatus = get("memoryStatus");
  let memoryOwner, saveMessage = "", recallMessage = "";
  let controller, source, latest, phase = "idle", mic, timer, started, lost = false;
  drawWave(doc);
  get("config").textContent = config.configured ? "已配置 API Key" : "未配置 API Key";
  get("config").classList.toggle("ready", config.configured);
  if (!config.rtsp) {
    get("rtspLabel").textContent = "检查 RTSP_URL 和 FFmpeg";
    get("rtsp").title = "请在 .env 中设置 RTSP_URL 并安装 FFmpeg，然后重启本地应用。";
  }

  function render(error = "") {
    const calling = ["connecting", "switching", "live", "reconnecting"].includes(phase);
    const live = phase === "live";
    const muted = mic && !mic.enabled;
    get("status").textContent = labels[phase];
    get("status").classList.toggle("live", live);
    get("source").hidden = !latest;
    get("source").textContent = source === "rtsp" ? "RTSP" : "MacBook";
    get("video").hidden = !latest || !!playback.firstElementChild;
    get("empty").hidden = !!latest || !!playback.firstElementChild;
    get("prompt").textContent = error ? "请重新选择视频源" : lost ? "画面中断" : source ? "正在获取画面…" : "选择视频源，开始预览";
    get("detail").textContent = error || (lost
      ? source === "rtsp" ? "正在重连原摄像头，请检查网络和 RTSP 地址" : "请检查摄像头，停止后重新选择"
      : "预览仅在本机显示，不会开启麦克风");
    for (const id of ["camera", "rtsp"]) {
      get(id).disabled = calling || (id === "rtsp" && !config.rtsp);
      get(id).setAttribute("aria-pressed", String(source === id));
    }
    get("start").hidden = calling;
    get("start").disabled = phase !== "preview" || !latest || !config.configured;
    get("mute").disabled = !live;
    get("mute").setAttribute("aria-pressed", String(!!muted));
    get("mute").querySelector("span").textContent = muted ? "取消静音" : "静音";
    get("mic").textContent = `Mac 麦克风 · ${mic ? muted ? "已静音" : "已开启" : "未开启"}`;
    get("voice").disabled = calling;
    get("stop").disabled = !source;
    get("stop").classList.toggle("hangup", calling);
    get("stop").querySelector("span").textContent = calling ? "挂断" : "停止预览";
    get("message").textContent = config.configured ? error : "请在 .env 配置 Google API Key 并重启，当前仅可预览。";
  }

  function reportMemory(name, result) {
    if (name === "save_memory") {
      saveMessage = {
        pending: "正在保存记忆…",
        saved: `记忆已保存 · ${result.frame_count} 帧`,
        partial: `已保存不完整片段 · ${result.frame_count}/${result.target} 帧`,
      }[result.status] ?? "记忆保存失败";
    } else {
      recallMessage = {
        pending: "正在查找记忆…",
        playing: "记忆回放 · 左侧实时 / 右侧历史",
        not_found: "没有找到匹配的记忆",
        completed: `记忆回放完成 · ${result.frames_sent} 帧`,
        interrupted: "记忆回放已中断",
        timeout: "记忆回放超时",
      }[result.status] ?? "记忆回放失败";
    }
    memoryStatus.textContent = [saveMessage, recallMessage].filter(Boolean).join("　");
  }

  function close(message = "") {
    controller?.abort();
    clearInterval(timer);
    audio.srcObject = null;
    phase = message ? (started == null ? "failed" : "disconnected") : "idle";
    controller = source = latest = mic = started = null;
    lost = false;
    draw(null);
    playback.replaceChildren();
    recallMessage = "";
    memoryStatus.textContent = saveMessage;
    get("captions").replaceChildren();
    get("clock").textContent = "00:00";
    render(message);
  }

  async function select(id) {
    close();
    memoryOwner = null;
    memoryStatus.textContent = saveMessage = "";
    controller = new AbortController();
    const {signal} = controller;
    source = id;
    phase = "loading";
    render();
    const display = image => {
      if (signal.aborted) return;
      const changed = !!latest !== !!image || (!image && !lost);
      latest = draw(image);
      lost = !image;
      if (latest && phase === "loading") phase = "preview";
      if (changed) render();
    };
    timer = setInterval(() => {
      if (latest && performance.now() - latest.time > 2000) display(null);
      if (started != null) {
        const seconds = Math.floor((performance.now() - started) / 1000);
        get("clock").textContent = [Math.floor(seconds / 60), seconds % 60]
          .map(n => String(n).padStart(2, "0")).join(":");
      }
    }, 500);
    try {
      const open = devices[id] ?? (id === "rtsp" ? openRTSP : openCamera);
      await open(signal, display);
    } catch {
      if (!signal.aborted) close("无法打开摄像头。请检查浏览器和 macOS 权限，确认内置摄像头可用。");
    }
  }

  function showCaptions(rows) {
    const panel = get("captions");
    const follow = panel.scrollHeight - panel.clientHeight - panel.scrollTop <= 2;

    // Keep surviving paragraphs in place so scrolling back remains stable.
    while (panel.firstElementChild && panel.firstElementChild.dataset.id !== rows[0]?.id) {
      panel.firstElementChild.remove();
    }
    rows.forEach((row, i) => {
      const existing = panel.children[i];
      if (existing) {
        if (existing.lastChild.data !== row.text) existing.lastChild.data = row.text;
        return;
      }
      const line = doc.createElement("p");
      line.dataset.id = row.id;
      const speaker = doc.createElement("b");
      speaker.textContent = row.source === "user" ? "我" : "Gemini";
      speaker.className = row.source;
      line.append(speaker, row.text);
      panel.append(line);
    });
    if (follow) panel.scrollTop = panel.scrollHeight - panel.clientHeight;
  }

  async function start() {
    if (!controller || phase !== "preview" || !latest) return;
    const {signal} = controller;
    memoryOwner = signal;
    phase = "connecting";
    render();
    try {
      const stream = await (devices.microphone ?? microphone)(signal);
      signal.throwIfAborted();
      if (!latest) throw new CallError("画面已中断，请重新预览后再开始。");
      [mic] = stream.getAudioTracks();
      mic.onended = () => { if (!signal.aborted) close("麦克风已断开，请检查音频设备。"); };
      const onStatus = next => {
        if (signal.aborted || phase === next) return;
        phase = next;
        if (next === "live") started ??= performance.now();
        render();
      };
      const voice = get("voice").value;
      await (devices.run ?? runCall)({
        signal, voice,
        connect: connector(stream, audio, signal, onStatus, voice),
        frame: () => latest,
        memory: config.memory,
        onPlayback(canvas) {
          if (signal.aborted) return;
          if (canvas) {
            playback.replaceChildren(canvas);
            reportMemory("recall_memory", {status: "playing"});
          } else playback.replaceChildren();
          render();
        },
        onMemory(name, result) {
          // A pending local save can finish after hangup, but never update a new preview.
          if (memoryOwner !== signal || (signal.aborted && name !== "save_memory")) return;
          reportMemory(name, result);
        },
        onCaption: showCaptions,
        onStatus,
      });
      if (!signal.aborted) close();
    } catch (err) {
      if (signal.aborted) return;
      if (err instanceof CallError) close(err.message);
      else if (!mic) close("无法使用麦克风，请检查浏览器和 macOS 麦克风权限。");
      else close("Gemini 通话连接异常，请检查网络和浏览器代理后重试。");
    }
  }

  get("camera").onclick = () => select("camera");
  get("rtsp").onclick = () => select("rtsp");
  get("start").onclick = start;
  get("stop").onclick = () => close();
  get("mute").onclick = () => {
    if (mic) mic.enabled = !mic.enabled;
    render();
  };
  render();
  return close;
}
