import { Experiment, MODEL_VERSION, POINT_DT } from "./core.js";
const scope = globalThis;
let experiment = new Experiment(true);
let sentFrames = 0, sentEvents = 0;
let last = performance.now(), budget = 0;
const AUTOSAVE_POINTS = 96e3;
function base64(bytes) {
  let bin = "";
  for (let i = 0; i < bytes.length; i += 32768) bin += String.fromCharCode(...bytes.subarray(i, i + 32768));
  return btoa(bin);
}
const BROADCAST_WINDOW = 18e3;
let broadcastOn = false, broadcastSeq = 0, bSentFrames = 0, bSentEvents = 0, lastBroadcast = 0, broadcastFull = false;
let broadcastRoom = "", broadcastToken = "", broadcastBase = "";
let ipcMode = false;
function broadcastNow() {
  const traceLen = experiment.trace.length;
  const windowStart = Math.max(0, traceLen - BROADCAST_WINDOW);
  const needFull = broadcastFull || bSentFrames > traceLen || bSentFrames < windowStart;
  let payload;
  if (needFull) {
    payload = { type: "full", seq: ++broadcastSeq, state: experiment.state, frames: experiment.trace.slice(windowStart), events: experiment.events };
    bSentFrames = traceLen;
    bSentEvents = experiment.events.length;
  } else {
    payload = { type: "chunk", seq: broadcastSeq, state: experiment.state, frames: experiment.trace.slice(bSentFrames), events: experiment.events.slice(bSentEvents) };
    bSentFrames = traceLen;
    bSentEvents = experiment.events.length;
  }
  payload.room = broadcastRoom;
  payload.token = broadcastToken;
  broadcastFull = false;
  if (ipcMode) {
    scope.postMessage({ type: "broadcast-ipc", path: "/api/broadcast", body: JSON.stringify(payload) });
    return;
  }
  const ctrl = new AbortController();
  const kill = setTimeout(() => ctrl.abort(), 5e3);
  scope.fetch(`${broadcastBase}/api/broadcast`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(payload), signal: ctrl.signal }).then((r) => r.json()).then((d) => {
    clearTimeout(kill);
    scope.postMessage({ type: "broadcast", on: broadcastOn, followers: d.followers ?? 0 });
  }).catch((e) => {
    clearTimeout(kill);
    broadcastOn = false;
    scope.postMessage({ type: "broadcast", on: false, error: true, detail: String(e && e.message || e) });
  });
}
function send(replace = false) {
  if (replace) {
    sentFrames = 0;
    sentEvents = 0;
  }
  scope.postMessage({
    type: "update",
    state: experiment.state,
    activeDrugs: experiment.activeDrugs(),
    frames: experiment.trace.slice(sentFrames),
    events: experiment.events.slice(sentEvents),
    replace
  });
  sentFrames = experiment.trace.length;
  sentEvents = experiment.events.length;
}
function rebaseline() {
  budget = 0;
  last = performance.now();
  if (broadcastOn) {
    bSentFrames = 0;
    bSentEvents = 0;
    broadcastFull = true;
  }
}
scope.onmessage = (event) => {
  const m = event.data;
  switch (m.type) {
    case "init":
      send(true);
      break;
    case "run":
      if (!experiment.state.historyOnly) experiment.state.running = true;
      experiment.state.recorderStarted = true;
      rebaseline();
      send();
      break;
    case "pause":
      experiment.state.running = false;
      budget = 0;
      send();
      break;
    case "speed":
      experiment.state.speed = m.value;
      send();
      break;
    case "advance":
      experiment.advance(m.seconds);
      rebaseline();
      send();
      break;
    case "reset":
      experiment.reset(m.pithed, m.seed ?? experiment.state.seed, m.noise ?? experiment.state.noise);
      rebaseline();
      send(true);
      break;
    case "dose":
      experiment.inject(m.drugId, m.dose);
      send();
      break;
    case "stimulate":
      experiment.stimulate(m.pathway);
      send();
      break;
    case "model":
      experiment.setPithed(m.value);
      send();
      break;
    case "noise":
      experiment.setNoise(m.value);
      send();
      break;
    case "flatten":
      experiment.setFlattenAfterDeath(m.value);
      send();
      break;
    case "snapshot":
      if (m.purpose === "autosave") {
        const { traceLen, data } = experiment.compactTrace(AUTOSAVE_POINTS);
        scope.postMessage({ type: "compact", modelVersion: MODEL_VERSION, state: experiment.state, events: experiment.events, traceLen, traceB64: base64(new Uint8Array(data.buffer)) });
        break;
      }
      scope.postMessage({ type: "snapshot", purpose: m.purpose ?? "download", snapshot: experiment.exportSnapshot() });
      break;
    case "csv":
      scope.postMessage({ type: "csv", trace: experiment.trace, events: experiment.events });
      break;
    case "rat-export":
      scope.postMessage({ type: "rat", buffer: experiment.exportRAT() });
      break;
    case "restore":
      try {
        experiment.restore(m.snapshot);
        rebaseline();
        send(true);
      } catch (error) {
        console.error(error);
        scope.postMessage({ type: "file-error" });
      }
      break;
    case "rat":
      try {
        if (experiment.importRAT(m.buffer)) {
          rebaseline();
          send(true);
        } else scope.postMessage({ type: "file-error" });
      } catch (error) {
        console.error(error);
        scope.postMessage({ type: "file-error" });
      }
      break;
    case "broadcast-on":
      broadcastRoom = m.room ?? "";
      broadcastToken = m.token ?? "";
      broadcastBase = m.base ?? "";
      ipcMode = m.mode === "ipc";
      broadcastOn = true;
      broadcastSeq += 1;
      bSentFrames = 0;
      bSentEvents = 0;
      broadcastFull = true;
      lastBroadcast = 0;
      broadcastNow();
      break;
    // 桌面版 ipc 推送的结果回执(主线程 invoke 后转发)
    case "broadcast-ipc-result": {
      let followers = 0, detail = "";
      try {
        const j = JSON.parse(m.body);
        followers = j.followers ?? 0;
        if (m.status === 403) detail = "403 Forbidden";
      } catch {
        detail = "\u54CD\u5E94\u89E3\u6790\u5931\u8D25";
      }
      if (m.status && m.status >= 400) {
        broadcastOn = false;
        scope.postMessage({ type: "broadcast", on: false, error: true, detail: detail || "HTTP " + m.status });
      } else scope.postMessage({ type: "broadcast", on: broadcastOn, followers });
      break;
    }
    // 关闭广播需回执,否则界面按钮状态不翻转;同时通知服务器清空房间会话
    case "broadcast-off": {
      broadcastOn = false;
      if (ipcMode) {
        scope.postMessage({ type: "broadcast-ipc", path: "/api/broadcast-off", body: JSON.stringify({ room: broadcastRoom, token: broadcastToken }) });
      } else {
        scope.fetch(`${broadcastBase}/api/broadcast-off`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ room: broadcastRoom, token: broadcastToken }) }).catch(() => {
        });
      }
      scope.postMessage({ type: "broadcast", on: false, followers: 0 });
      break;
    }
  }
};
setInterval(() => {
  const now = performance.now();
  const elapsed = Math.min((now - last) / 1e3, 0.5);
  last = now;
  if (broadcastOn && (broadcastFull || now - lastBroadcast >= 1e3 || experiment.trace.length > bSentFrames + 40)) {
    lastBroadcast = now;
    broadcastNow();
  }
  if (!experiment.state.running || experiment.state.historyOnly) return;
  budget += elapsed * experiment.state.speed;
  const steps = Math.floor(budget / POINT_DT);
  for (let i = 0; i < steps; i++) experiment.step();
  budget -= steps * POINT_DT;
  if (steps) send();
}, 40);
