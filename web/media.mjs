export async function capture(signal, constraints, media = navigator.mediaDevices) {
  const stream = await media.getUserMedia(constraints);
  const stop = () => stream.getTracks().forEach(track => track.stop());
  if (signal.aborted) stop();
  signal.throwIfAborted();
  signal.addEventListener("abort", stop, {once: true});
  return stream;
}

export async function socketAudio(stream, session, signal) {
  signal.throwIfAborted();
  const context = new AudioContext({sampleRate: 16000});
  let input, closed = false, next = 0;
  function close() {
    if (closed) return;
    closed = true;
    signal.removeEventListener("abort", close);
    if (input) input.port.onmessage = null;
    void context.close();
  }
  signal.addEventListener("abort", close, {once: true});
  try {
    await Promise.all([context.resume(), context.audioWorklet.addModule("./pcm.mjs")]);
    signal.throwIfAborted();
    input = new AudioWorkletNode(context, "mic-pcm", {channelCount: 1, channelCountMode: "explicit"});
    input.port.onmessage = ({data}) => {
      const chunk = btoa(String.fromCharCode(...new Uint8Array(data.buffer)));
      session.send({event_type: "input.audio.append", data: chunk}).catch(() => session.detach());
    };
    context.createMediaStreamSource(stream).connect(input);
    input.connect(context.destination);
  } catch (err) {
    close();
    throw err;
  }
  function play(data) {
    // Duplex emits continuous audio; don't build a long playback backlog.
    if (closed || next - context.currentTime > 0.3) return;
    const bytes = Uint8Array.from(atob(data), c => c.charCodeAt(0));
    const pcm = new Int16Array(bytes.buffer);
    const buffer = context.createBuffer(1, pcm.length, 24000);
    const samples = buffer.getChannelData(0);
    for (let i = 0; i < pcm.length; i++) samples[i] = pcm[i] / 32768;
    const output = context.createBufferSource();
    output.buffer = buffer;
    output.connect(context.destination);
    next = Math.max(context.currentTime, next);
    output.start(next);
    next += buffer.duration;
  }
  return {play, close};
}

export async function openCamera(signal, display, media = navigator.mediaDevices) {
  const constraints = {width: {ideal: 1280}, height: {ideal: 720}};
  let stream = await capture(signal, {video: constraints, audio: false}, media);
  // Device labels are generally hidden until camera permission is granted.
  const internal = /facetime|built[ -]?in|macbook|内建|内置/i;
  if (!internal.test(stream.getVideoTracks()[0].label)) {
    const devices = await media.enumerateDevices();
    signal.throwIfAborted();
    const builtin = devices.find(d => d.kind === "videoinput" && internal.test(d.label));
    stream.getTracks().forEach(track => track.stop());
    if (!builtin) throw new Error("No identifiable built-in camera");
    stream = await capture(signal, {
      video: {...constraints, deviceId: {exact: builtin.deviceId}}, audio: false,
    }, media);
  }
  const video = document.createElement("video");
  video.muted = true;
  video.playsInline = true;
  video.srcObject = stream;
  let callback;
  const draw = () => {
    if (signal.aborted) return;
    display(video);
    callback = video.requestVideoFrameCallback(draw);
  };
  signal.addEventListener("abort", () => {
    if (callback !== undefined) video.cancelVideoFrameCallback(callback);
    video.srcObject = null;
  }, {once: true});
  stream.getVideoTracks()[0].onended = () => display(null);
  await video.play();
  if (!signal.aborted) callback = video.requestVideoFrameCallback(draw);
}

const previewSocket = () => new WebSocket(`ws://${location.host}/api/preview`);

export function openRTSP(signal, display, createSocket = previewSocket, decode = createImageBitmap) {
  let ws, retry;
  let decoding = false;
  let generation = 0;
  const lost = () => {
    generation++;
    if (!signal.aborted) display(null);
  };
  async function onFrame({data}) {
    if (signal.aborted) return;
    if (typeof data === "string") return lost();
    if (decoding) return;
    decoding = true;
    const current = generation;
    let image;
    try {
      image = await decode(data);
      if (!signal.aborted && current === generation) display(image);
    } catch {
      if (current === generation) lost();
    } finally {
      image?.close();
      decoding = false;
    }
  }
  function connect() {
    ws = createSocket();
    ws.onmessage = onFrame;
    ws.onclose = () => {
      ws = null;
      lost();
      if (!signal.aborted) retry = setTimeout(connect, 2000);
    };
  }
  connect();
  signal.addEventListener("abort", () => {
    clearTimeout(retry);
    ws?.close();
  }, {once: true});
}

function encode(canvas, limit, qualities) {
  for (const quality of qualities) {
    const data = canvas.toDataURL("image/jpeg", quality).split(",")[1];
    if (data?.length <= limit) return data;
  }
}

export function composeFrame(live, item, limit) {
  const canvas = document.createElement("canvas");
  const ctx = canvas.getContext("2d", {alpha: false});
  const progress = [item.index + 1, item.total].map(n => String(n).padStart(2, "0")).join("/");
  const date = new Date(item.recordedAt).toLocaleDateString("sv-SE");
  for (const width of [960, 768, 640]) {
    const panel = width / 2;
    const height = panel * 9 / 16;
    canvas.width = width;
    canvas.height = height;
    const bar = Math.round(width / 32);
    ctx.fillStyle = "#090d0e";
    ctx.fillRect(0, 0, width, height);
    function draw(source, x, label, color) {
      if (source) {
        const scale = Math.min(panel / source.width, (height - bar) / source.height);
        const w = source.width * scale, h = source.height * scale;
        ctx.drawImage(source, x + (panel - w) / 2, bar + (height - bar - h) / 2, w, h);
      }
      ctx.fillStyle = color;
      ctx.fillRect(x, 0, panel, bar);
      ctx.fillStyle = "#101315";
      ctx.font = `bold ${Math.floor(bar * 0.68)}px sans-serif`;
      ctx.fillText(label, x + 8, bar * 0.76, panel - 16);
    }
    draw(live, 0, live ? "LIVE" : "LIVE · NO SIGNAL", "#bdfa9f");
    draw(item.image, panel, `MEMORY  ${date}  ${progress}`, "#ffc292");
    const data = encode(canvas, limit, [0.8, 0.6, 0.4]);
    if (data) return {canvas, data};
  }
  throw new Error("拼接画面过大");
}

export function previewCanvas(canvas) {
  const small = document.createElement("canvas");
  const ctx = canvas.getContext("2d", {alpha: false});
  const jpeg = limit => {
    const ratio = Math.min(640 / canvas.width, 360 / canvas.height, 1);
    small.width = Math.round(canvas.width * ratio);
    small.height = Math.round(canvas.height * ratio);
    small.getContext("2d").drawImage(canvas, 0, 0, small.width, small.height);
    return encode(small, limit, [0.8, 0.6, 0.4, 0.2]);
  };
  return image => {
    if (!image) {
      ctx.clearRect(0, 0, canvas.width, canvas.height);
      small.width = 0;
      return null;
    }
    const width = image.videoWidth || image.width;
    const height = image.videoHeight || image.height;
    if (canvas.width !== width) canvas.width = width;
    if (canvas.height !== height) canvas.height = height;
    ctx.drawImage(image, 0, 0);
    return {time: performance.now(), source: canvas, jpeg};
  };
}
