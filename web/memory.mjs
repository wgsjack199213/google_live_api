async function post(action, body, signal) {
  const form = body instanceof FormData;
  const response = await fetch(`/api/memory/${action}`, {
    method: "POST", signal, body: form ? body : JSON.stringify(body),
    headers: form ? {} : {"Content-Type": "application/json"},
  });
  if (!response.ok) throw new Error("Memory request failed");
  return action === "frame" ? response.blob() : response.json();
}

export class FrameBuffer {
  history = [];
  pending = new Set();

  constructor({before, after}, started = 0) {
    this.lastFrame = started;
    this.target = before + after;
    this.before = before * 1000;
    this.after = after * 1000;
  }

  close() {
    this.history.length = 0;
    for (const request of this.pending) request.finish();
  }

  sample(frame, now = performance.now()) {
    this.history = this.history.filter(s => s.time >= now - this.before);
    if (!frame || frame.time <= this.lastFrame || now - frame.time > 1500) return;
    this.lastFrame = frame.time;
    // Freeze the pixels now: the preview canvas is reused for every camera frame.
    const data = frame.jpeg(Infinity);
    if (!data) return;
    const shot = {time: now, data};
    this.history.push(shot);
    for (const request of this.pending) {
      if (now < request.end) request.shots.push(shot);
    }
  }

  async #collect(now) {
    const end = now + this.after;
    const shots = this.history.filter(s => s.time >= now - this.before && s.time < end);
    if (this.after) {
      const {promise, resolve} = Promise.withResolvers();
      const request = {shots, end, finish: resolve};
      this.pending.add(request);
      const timer = setTimeout(resolve, this.after);
      await promise;
      clearTimeout(timer);
      this.pending.delete(request);
    }
    // Timer jitter can place an extra sample just inside the window.
    return shots.slice(0, this.target);
  }

  async save(keywords, now = performance.now()) {
    const recorded_at = Date.now();
    const shots = await this.#collect(now);
    if (!shots.length) throw new Error("没有可保存的画面");
    const body = new FormData();
    body.append("metadata", JSON.stringify({
      keywords, recorded_at, offsets: shots.map(s => Math.floor(s.time - now)),
    }));
    for (const shot of shots) {
      const bytes = Uint8Array.from(atob(shot.data), c => c.charCodeAt(0));
      body.append("frame", new Blob([bytes], {type: "image/jpeg"}), "frame.jpg");
    }
    const clip = await post("save", body, AbortSignal.timeout(10000));
    return {status: clip.status, memory_id: clip.id, frame_count: clip.offsets.length, target: clip.target};
  }
}

export class MemoryPlayer {
  #jobs = new Set();
  #active;

  constructor(display = () => {}) {
    this.display = display;
  }

  get playing() {
    return !!this.#active;
  }

  fail() {
    this.#active?.abort("failed");
  }

  close() {
    clearTimeout(this.hide);
    for (const job of this.#jobs) job.abort("interrupted");
    this.#active = this.current = null;
    this.display(null);
  }

  #activate(job) {
    // Only take over once the first image decodes. Cancel older pending lookups too.
    for (const older of this.#jobs) {
      if (older === job) break;
      older.abort("interrupted");
    }
    this.#active = job;
  }

  async #playFrame(job, clip, index) {
    const {signal} = job;
    const blob = await post("frame", {id: clip.id, index}, signal);
    const image = await createImageBitmap(blob);
    try {
      signal.throwIfAborted();
      if (index === 0) this.#activate(job);
      const {promise, resolve} = Promise.withResolvers();
      signal.onabort = resolve;
      this.current = {image, index, total: clip.offsets.length, recordedAt: clip.recorded_at, resolve};
      await promise;
      signal.throwIfAborted();
    } finally {
      signal.onabort = null;
      image.close();
    }
  }

  async recall(keywords) {
    const job = new AbortController();
    const {signal} = job;
    this.#jobs.add(job);
    const timeout = setTimeout(() => job.abort("timeout"), 15000);
    const result = {frames_sent: 0};
    try {
      const clip = await post("recall", {keywords}, signal);
      signal.throwIfAborted();
      if (clip.status === "not_found") return {status: "not_found"};
      result.memory_id = clip.id;
      result.recorded_at = clip.recorded_at;
      result.total_frames = clip.offsets.length;
      while (result.frames_sent < result.total_frames) {
        await this.#playFrame(job, clip, result.frames_sent);
        result.frames_sent++;
      }
      result.status = "completed";
      this.hide = setTimeout(() => this.display(null), 1000);
    } catch {
      result.status = signal.reason ?? "failed";
    } finally {
      clearTimeout(timeout);
      this.#jobs.delete(job);
      if (this.#active === job) {
        this.#active = this.current = null;
        if (result.status !== "completed") this.display(null);
      }
    }
    return result;
  }

  sent(item, canvas) {
    if (this.current !== item) return;
    this.current = null;
    clearTimeout(this.hide);
    this.display(canvas);
    item.resolve();
  }
}

export async function executeTool(event, buffer, player, notify) {
  const {call_id, name, arguments: args} = event;
  let result;
  try {
    notify(name, {status: "pending"});
    if (name === "save_memory") result = await buffer.save(args.keywords);
    else if (name === "recall_memory") result = await player.recall(args.keywords);
    else result = {status: "unknown_tool"};
  } catch {
    result = {status: "failed"};
  }
  notify(name, result);
  const is_error = ["failed", "timeout", "unknown_tool"].includes(result.status);
  return {event_type: "function_result", call_id, name, is_error, result};
}
