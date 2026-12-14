import {
  AndroidKeyCode,
  AndroidKeyEventAction,
  AndroidKeyEventMeta,
  AndroidMotionEventAction,
  AndroidMotionEventButton,
  ScrcpyPointerId,
  ScrcpyVideoCodecId,
  type ScrcpyMediaStreamPacket,
} from "@yume-chan/scrcpy";
import { TinyH264Decoder } from "@yume-chan/scrcpy-decoder-tinyh264";
import {
  BitmapVideoFrameRenderer,
  WebCodecsVideoDecoder,
  WebGLVideoFrameRenderer,
  type VideoFrameRenderer,
} from "@yume-chan/scrcpy-decoder-webcodecs";

type DecoderMode = "auto" | "webcodecs" | "tinyh264";
type ActiveDecoder = "webcodecs" | "tinyh264";
type QualityPreset = "full" | "balanced" | "fast";
type ConnectionState = "connecting" | "connected" | "disconnected" | "error";

const QUALITY_MAP: Record<QualityPreset, { maxSize: number; maxFps: number; bitRate: number; label: string }> = {
  full: { maxSize: 0, maxFps: 30, bitRate: 6_000_000, label: "1:1 Full" },
  balanced: { maxSize: 1280, maxFps: 30, bitRate: 4_000_000, label: "1280px" },
  fast: { maxSize: 720, maxFps: 24, bitRate: 2_000_000, label: "720px" },
};

function readStorage(key: string): string | null {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}

function writeStorage(key: string, value: string): void {
  try {
    localStorage.setItem(key, value);
  } catch {
    // ignore storage restrictions
  }
}

function setHidden(el: Element, hidden: boolean): void {
  el.toggleAttribute("hidden", hidden);
}

function parseDecoderMode(value: string | null): DecoderMode {
  return value === "webcodecs" || value === "tinyh264" || value === "auto" ? value : "auto";
}

function parseQualityPreset(value: string | null): QualityPreset {
  return value === "full" || value === "balanced" || value === "fast" ? value : "balanced";
}

const shell = document.getElementById("shell")!;
const stage = document.getElementById("stage")!;
const deviceBadge = document.getElementById("deviceBadge")!;
const deviceBadgeText = document.getElementById("deviceBadgeText")!;
const statsBadge = document.getElementById("statsBadge")!;
const statsFps = document.getElementById("statsFps")!;
const statsDimsWrap = document.getElementById("statsDimsWrap")!;
const statsDims = document.getElementById("statsDims")!;
const statsDecWrap = document.getElementById("statsDecWrap")!;
const statsDec = document.getElementById("statsDec")!;
const panelDeviceName = document.getElementById("panelDeviceName")!;
const panelStreamMeta = document.getElementById("panelStreamMeta")!;
const controlsBtn = document.getElementById("controlsBtn") as HTMLButtonElement;
const controlsPanel = document.getElementById("controlsPanel")!;
const closePanelBtn = document.getElementById("closePanelBtn") as HTMLButtonElement;
const decoderSelect = document.getElementById("decoderSelect") as HTMLSelectElement;
const qualitySelect = document.getElementById("qualitySelect") as HTMLSelectElement;
const frameBtn = document.getElementById("frameBtn") as HTMLButtonElement;
const frameBtnLabel = document.getElementById("frameBtnLabel")!;
const shotBtn = document.getElementById("shotBtn") as HTMLButtonElement;
const shotBtnLabel = document.getElementById("shotBtnLabel")!;
const shotIconCam = document.getElementById("shotIconCam")!;
const shotIconOk = document.getElementById("shotIconOk")!;
const reconnectBtn = document.getElementById("reconnectBtn") as HTMLButtonElement;
const stageReconnectBtn = document.getElementById("stageReconnectBtn") as HTMLButtonElement;
const bezel = document.getElementById("bezel")!;
const canvasHost = document.getElementById("canvasHost")!;
const overlay = document.getElementById("overlay")!;
const stageStateCard = document.getElementById("stageStateCard")!;
const stateConnectIcon = document.getElementById("stateConnectIcon")!;
const stateAlertIcon = document.getElementById("stateAlertIcon")!;
const stateTitle = document.getElementById("stateTitle")!;
const stateDetail = document.getElementById("stateDetail")!;
const stateActions = document.getElementById("stateActions")!;
const toastEl = document.getElementById("toast")!;
const actionButtons = Array.from(document.querySelectorAll<HTMLButtonElement>("[data-action]"));

let decoderMode: DecoderMode = parseDecoderMode(readStorage("redroid_decoder"));
let quality: QualityPreset = parseQualityPreset(readStorage("redroid_quality"));
let framed = readStorage("redroid_framed") !== "false";

decoderSelect.value = decoderMode;
qualitySelect.value = quality;

function applyFrameState(): void {
  bezel.classList.toggle("is-framed", framed);
  frameBtn.classList.toggle("active", framed);
  frameBtn.setAttribute("aria-pressed", String(framed));
  frameBtnLabel.textContent = framed ? "Frame: On" : "Frame: Off";
}

applyFrameState();

let ws: WebSocket | null = null;
let packetController: ReadableStreamDefaultController<ScrcpyMediaStreamPacket> | null = null;
let activeDecoder: {
  kind: ActiveDecoder;
  dispose: () => void;
  snapshot?: () => Promise<Blob | undefined>;
  framesRendered: () => number;
} | null = null;
let canvasEl: HTMLCanvasElement | null = null;
let videoWidth = 0;
let videoHeight = 0;
let activeDecoderKind: ActiveDecoder = "webcodecs";
let activeDeviceLabel = "Redroid";
let connectionState: ConnectionState = "connecting";
let lastErrorMessage: string | null = null;
let lastRenderedCount = 0;
let lastFpsSampleAt = performance.now();
let currentFps = 0;
let toastTimer: number | null = null;
let shotFeedbackTimer: number | null = null;

const hasNativePopover = Object.hasOwn(HTMLElement.prototype, "popover");

function isControlsPanelOpen(): boolean {
  return hasNativePopover
    ? controlsPanel.matches(":popover-open")
    : controlsPanel.classList.contains(":popover-open");
}

function setPanelExpanded(open: boolean): void {
  controlsBtn.setAttribute("aria-expanded", String(open));
}

function closeControlsPanel(): void {
  if (hasNativePopover) {
    const popoverEl = controlsPanel as HTMLElement & { hidePopover?: () => void };
    if (typeof popoverEl.hidePopover === "function" && controlsPanel.matches(":popover-open")) {
      popoverEl.hidePopover();
    }
    return;
  }
  controlsPanel.classList.remove(":popover-open");
  setPanelExpanded(false);
}

if (hasNativePopover) {
  controlsPanel.addEventListener("toggle", () => {
    setPanelExpanded(controlsPanel.matches(":popover-open"));
  });
} else {
  const toggleFallbackPopover = (force?: boolean) => {
    const next = force ?? !controlsPanel.classList.contains(":popover-open");
    controlsPanel.classList.toggle(":popover-open", next);
    setPanelExpanded(next);
  };

  document.querySelectorAll<HTMLButtonElement>('[popovertarget="controlsPanel"]').forEach((btn) => {
    btn.addEventListener("click", (ev) => {
      ev.stopPropagation();
      const action = btn.getAttribute("popovertargetaction");
      toggleFallbackPopover(action === "hide" ? false : undefined);
    });
  });

  document.addEventListener("click", (ev) => {
    if (!controlsPanel.classList.contains(":popover-open")) return;
    const target = ev.target as Node | null;
    if (target && (controlsPanel.contains(target) || controlsBtn.contains(target))) return;
    toggleFallbackPopover(false);
  });

  document.addEventListener("keydown", (ev) => {
    if (ev.key === "Escape" && controlsPanel.classList.contains(":popover-open")) {
      toggleFallbackPopover(false);
      controlsBtn.focus();
    }
  });
}

function showToast(msg: string, tone: "ok" | "err" = "ok"): void {
  if (toastTimer !== null) {
    window.clearTimeout(toastTimer);
    toastTimer = null;
  }
  toastEl.textContent = msg;
  toastEl.className = `toast is-${tone}`;
  toastEl.hidden = false;
  toastTimer = window.setTimeout(() => {
    toastEl.hidden = true;
    toastEl.textContent = "";
    toastTimer = null;
  }, 2400);
}

function syncVideoDimensions(width: number, height: number): void {
  videoWidth = width;
  videoHeight = height;
  if (width > 0 && height > 0) {
    stage.style.setProperty("--video-aspect", String(width / height));
  }
  updateStatsView();
  syncInteractiveState();
}

function updateStatsView(): void {
  const isConnected = connectionState === "connected";
  statsBadge.hidden = !isConnected;
  statsFps.textContent = `${currentFps} fps`;

  const hasDims = videoWidth > 0 && videoHeight > 0;
  statsDimsWrap.hidden = !hasDims;
  if (hasDims) {
    statsDims.textContent = `${videoWidth}×${videoHeight}`;
  }

  statsDecWrap.hidden = !isConnected;
  if (isConnected) {
    statsDec.textContent = activeDecoderKind;
  }

  if (isConnected) {
    const dimsPart = hasDims ? `${videoWidth}×${videoHeight}` : "waiting for frame";
    panelStreamMeta.textContent = `${currentFps} fps · ${dimsPart} · ${activeDecoderKind}`;
  } else if (connectionState === "connecting") {
    panelStreamMeta.textContent = `Connecting (${resolveDecoder()} · ${QUALITY_MAP[quality].label})`;
  } else if (connectionState === "error") {
    panelStreamMeta.textContent = "Stream error";
  } else {
    panelStreamMeta.textContent = "Disconnected";
  }
}

function syncInteractiveState(): void {
  const connected = connectionState === "connected";
  for (const btn of actionButtons) {
    btn.disabled = !connected;
  }
  shotBtn.disabled = !connected || videoWidth <= 0 || videoHeight <= 0;
}

function setConnectionState(state: ConnectionState, detail?: string): void {
  connectionState = state;
  shell.dataset.state = state;

  if (state === "connecting") {
    deviceBadgeText.textContent = "Connecting…";
    deviceBadge.className = "status-pill is-connecting";
    panelDeviceName.textContent = activeDeviceLabel;

    setHidden(overlay, false);
    stageStateCard.className = "state-card is-connecting";
    setHidden(stateConnectIcon, false);
    setHidden(stateAlertIcon, true);
    stateTitle.textContent = "Connecting to Redroid…";
    stateDetail.textContent = detail ?? `${resolveDecoder()} · ${QUALITY_MAP[quality].label}`;
    setHidden(stateActions, true);
  } else if (state === "connected") {
    deviceBadgeText.textContent = activeDeviceLabel;
    deviceBadge.className = "status-pill is-ok";
    panelDeviceName.textContent = activeDeviceLabel;

    setHidden(overlay, true);
  } else if (state === "error") {
    deviceBadgeText.textContent = "Error";
    deviceBadge.className = "status-pill is-err";

    setHidden(overlay, false);
    stageStateCard.className = "state-card is-error";
    setHidden(stateConnectIcon, true);
    setHidden(stateAlertIcon, false);
    stateTitle.textContent = "Stream error";
    stateDetail.textContent = detail ?? "Unable to stream from the Android device.";
    setHidden(stateActions, false);
  } else {
    deviceBadgeText.textContent = "Disconnected";
    deviceBadge.className = "status-pill is-err";

    setHidden(overlay, false);
    stageStateCard.className = "state-card";
    setHidden(stateConnectIcon, true);
    setHidden(stateAlertIcon, false);
    stateTitle.textContent = "Stream disconnected";
    stateDetail.textContent = detail ?? "Connection closed. Reconnect to resume control.";
    setHidden(stateActions, false);
  }

  updateStatsView();
  syncInteractiveState();
}

function resolveDecoder(): ActiveDecoder {
  if (decoderMode === "tinyh264") return "tinyh264";
  if (decoderMode === "webcodecs") {
    return WebCodecsVideoDecoder.isSupported ? "webcodecs" : "tinyh264";
  }
  return WebCodecsVideoDecoder.isSupported ? "webcodecs" : "tinyh264";
}

function createWebCodecsRenderer(): { renderer: VideoFrameRenderer; canvas: HTMLCanvasElement } {
  if (WebGLVideoFrameRenderer.isSupported) {
    const renderer = new WebGLVideoFrameRenderer();
    return { renderer, canvas: renderer.canvas as HTMLCanvasElement };
  }
  const renderer = new BitmapVideoFrameRenderer();
  return { renderer, canvas: renderer.canvas as HTMLCanvasElement };
}

function cleanupSession(): void {
  releaseAllInputs();
  if (packetController) {
    try {
      packetController.close();
    } catch {
      // ignore
    }
    packetController = null;
  }
  if (activeDecoder) {
    try {
      activeDecoder.dispose();
    } catch {
      // ignore
    }
    activeDecoder = null;
  }
  if (ws) {
    try {
      ws.close();
    } catch {
      // ignore
    }
    ws = null;
  }
  canvasHost.innerHTML = "";
  bezel.hidden = true;
  canvasEl = null;
  videoWidth = 0;
  videoHeight = 0;
  lastRenderedCount = 0;
  currentFps = 0;
}

function setupDecoder(kind: ActiveDecoder, codec: ScrcpyVideoCodecId): void {
  if (activeDecoder) {
    activeDecoder.dispose();
    activeDecoder = null;
  }
  canvasHost.innerHTML = "";
  activeDecoderKind = kind;

  const stream = new ReadableStream<ScrcpyMediaStreamPacket>({
    start(controller) {
      packetController = controller;
    },
  });

  if (kind === "webcodecs" && WebCodecsVideoDecoder.isSupported) {
    const { renderer, canvas } = createWebCodecsRenderer();
    canvasEl = canvas;
    canvasHost.appendChild(canvas);
    const dec = new WebCodecsVideoDecoder({ codec, renderer });
    dec.sizeChanged(({ width, height }) => {
      syncVideoDimensions(width, height);
    });
    void stream
      .pipeTo(dec.writable as unknown as WritableStream<ScrcpyMediaStreamPacket>)
      .catch((err) => {
        console.error("WebCodecs stream error:", err);
      });
    activeDecoder = {
      kind: "webcodecs",
      dispose: () => dec.dispose(),
      snapshot: () => dec.snapshot(),
      framesRendered: () => dec.framesRendered,
    };
  } else {
    const canvas = document.createElement("canvas");
    canvasEl = canvas;
    canvasHost.appendChild(canvas);
    const dec = new TinyH264Decoder({ canvas });
    dec.sizeChanged(({ width, height }) => {
      syncVideoDimensions(width, height);
    });
    void stream
      .pipeTo(dec.writable as unknown as WritableStream<ScrcpyMediaStreamPacket>)
      .catch((err) => {
        console.error("TinyH264 stream error:", err);
      });
    activeDecoder = {
      kind: "tinyh264",
      dispose: () => dec.dispose(),
      snapshot: () =>
        new Promise<Blob | undefined>((resolve) => canvas.toBlob((b) => resolve(b ?? undefined), "image/png")),
      framesRendered: () => dec.framesRendered,
    };
  }

  bezel.hidden = false;
  attachInputListeners(canvasEl);
}

function sendControl(msg: Record<string, unknown>): void {
  if (ws && ws.readyState === WebSocket.OPEN) {
    ws.send(JSON.stringify(msg));
  }
}

function mapClientPoint(clientX: number, clientY: number): { x: number; y: number } | null {
  if (!canvasEl || videoWidth <= 0 || videoHeight <= 0) return null;
  const rect = canvasEl.getBoundingClientRect();
  if (rect.width <= 0 || rect.height <= 0) return null;
  const x = Math.max(0, Math.min(videoWidth - 1, Math.round(((clientX - rect.left) / rect.width) * videoWidth)));
  const y = Math.max(0, Math.min(videoHeight - 1, Math.round(((clientY - rect.top) / rect.height) * videoHeight)));
  return { x, y };
}

const supportsTouchEvents = typeof TouchEvent !== "undefined" || "ontouchstart" in window;
const pressedKeys = new Set<number>();
const activePointers = new Map<number, { pointerIdArg: string; x: number; y: number }>();
const activeTouches = new Map<number, { slot: number; pointerIdArg: string; x: number; y: number }>();

const ACTION_KEY_MAP: Record<string, number> = {
  back: AndroidKeyCode.AndroidBack,
  home: AndroidKeyCode.AndroidHome,
  recents: AndroidKeyCode.AndroidAppSwitch,
  power: AndroidKeyCode.Power,
  vol_up: AndroidKeyCode.VolumeUp,
  vol_down: AndroidKeyCode.VolumeDown,
};

const activeActionButtons = new Map<HTMLButtonElement, { keyCode: number; mode: "touch" | "pointer"; id: number }>();

function allocateTouchSlot(): number {
  const used = new Set<number>();
  for (const active of activeTouches.values()) {
    used.add(active.slot);
  }
  let slot = 0;
  while (used.has(slot)) {
    slot += 1;
  }
  return slot;
}

function isTouchHandledPointer(ev: PointerEvent): boolean {
  return ev.pointerType === "touch" && ev.isTrusted && supportsTouchEvents;
}

function releasePressedKeys(): void {
  if (pressedKeys.size === 0) return;
  for (const keyCode of pressedKeys) {
    sendControl({
      type: "key",
      action: AndroidKeyEventAction.Up,
      keyCode,
      metaState: AndroidKeyEventMeta.None,
    });
  }
  pressedKeys.clear();
}

function releaseActionButtons(): void {
  if (activeActionButtons.size === 0) return;
  for (const [btn, active] of activeActionButtons) {
    btn.classList.remove("is-pressed");
    sendControl({
      type: "key",
      action: AndroidKeyEventAction.Up,
      keyCode: active.keyCode,
      metaState: AndroidKeyEventMeta.None,
    });
  }
  activeActionButtons.clear();
}

function releaseActivePointers(): void {
  for (const [pointerId, active] of activePointers) {
    if (canvasEl?.hasPointerCapture(pointerId)) {
      try {
        canvasEl.releasePointerCapture(pointerId);
      } catch {
        // ignore
      }
    }
    if (videoWidth > 0 && videoHeight > 0) {
      sendControl({
        type: "touch",
        action: AndroidMotionEventAction.Cancel,
        pointerId: active.pointerIdArg,
        x: Math.min(active.x, videoWidth - 1),
        y: Math.min(active.y, videoHeight - 1),
        videoWidth,
        videoHeight,
        pressure: 0,
        actionButton: AndroidMotionEventButton.Primary,
        buttons: 0,
      });
    }
  }
  activePointers.clear();

  for (const active of activeTouches.values()) {
    if (videoWidth > 0 && videoHeight > 0) {
      sendControl({
        type: "touch",
        action: AndroidMotionEventAction.Cancel,
        pointerId: active.pointerIdArg,
        x: Math.min(active.x, videoWidth - 1),
        y: Math.min(active.y, videoHeight - 1),
        videoWidth,
        videoHeight,
        pressure: 0,
        actionButton: AndroidMotionEventButton.Primary,
        buttons: 0,
      });
    }
  }
  activeTouches.clear();
}

function releaseAllInputs(): void {
  releasePressedKeys();
  releaseActionButtons();
  releaseActivePointers();
}

function attachInputListeners(canvas: HTMLCanvasElement): void {
  canvas.addEventListener("contextmenu", (ev) => {
    ev.preventDefault();
  });

  const suppressGesture = (ev: Event) => {
    ev.preventDefault();
  };
  canvas.addEventListener("gesturestart", suppressGesture, { passive: false });
  canvas.addEventListener("gesturechange", suppressGesture, { passive: false });

  canvas.addEventListener(
    "touchstart",
    (ev) => {
      ev.preventDefault();
      for (const touch of Array.from(ev.changedTouches)) {
        const pt = mapClientPoint(touch.clientX, touch.clientY);
        if (!pt) continue;
        const existing = activeTouches.get(touch.identifier);
        const slot = existing?.slot ?? allocateTouchSlot();
        const pointerIdArg = String(slot);
        activeTouches.set(touch.identifier, { slot, pointerIdArg, x: pt.x, y: pt.y });
        sendControl({
          type: "touch",
          action: AndroidMotionEventAction.Down,
          pointerId: pointerIdArg,
          x: pt.x,
          y: pt.y,
          videoWidth,
          videoHeight,
          pressure: 1,
          actionButton: AndroidMotionEventButton.Primary,
          buttons: AndroidMotionEventButton.Primary,
        });
      }
      if (document.activeElement !== canvasHost) {
        canvasHost.focus({ preventScroll: true });
      }
    },
    { passive: false },
  );

  canvas.addEventListener(
    "touchmove",
    (ev) => {
      ev.preventDefault();
      for (const touch of Array.from(ev.changedTouches)) {
        const active = activeTouches.get(touch.identifier);
        if (!active) continue;
        const pt = mapClientPoint(touch.clientX, touch.clientY);
        if (!pt || (pt.x === active.x && pt.y === active.y)) continue;
        active.x = pt.x;
        active.y = pt.y;
        sendControl({
          type: "touch",
          action: AndroidMotionEventAction.Move,
          pointerId: active.pointerIdArg,
          x: pt.x,
          y: pt.y,
          videoWidth,
          videoHeight,
          pressure: 1,
          actionButton: 0,
          buttons: AndroidMotionEventButton.Primary,
        });
      }
    },
    { passive: false },
  );

  const endTouch = (ev: TouchEvent, action: number) => {
    ev.preventDefault();
    for (const touch of Array.from(ev.changedTouches)) {
      const active = activeTouches.get(touch.identifier);
      if (!active) continue;
      activeTouches.delete(touch.identifier);
      const pt = mapClientPoint(touch.clientX, touch.clientY) ?? { x: active.x, y: active.y };
      if (videoWidth <= 0 || videoHeight <= 0) continue;
      sendControl({
        type: "touch",
        action,
        pointerId: active.pointerIdArg,
        x: Math.min(pt.x, videoWidth - 1),
        y: Math.min(pt.y, videoHeight - 1),
        videoWidth,
        videoHeight,
        pressure: 0,
        actionButton: AndroidMotionEventButton.Primary,
        buttons: 0,
      });
    }
    if (ev.touches.length === 0 && activeTouches.size > 0) {
      for (const active of activeTouches.values()) {
        if (videoWidth > 0 && videoHeight > 0) {
          sendControl({
            type: "touch",
            action: AndroidMotionEventAction.Cancel,
            pointerId: active.pointerIdArg,
            x: Math.min(active.x, videoWidth - 1),
            y: Math.min(active.y, videoHeight - 1),
            videoWidth,
            videoHeight,
            pressure: 0,
            actionButton: AndroidMotionEventButton.Primary,
            buttons: 0,
          });
        }
      }
      activeTouches.clear();
    }
  };

  canvas.addEventListener("touchend", (ev) => endTouch(ev, AndroidMotionEventAction.Up), { passive: false });
  canvas.addEventListener("touchcancel", (ev) => endTouch(ev, AndroidMotionEventAction.Cancel), { passive: false });

  canvas.addEventListener("pointerdown", (ev) => {
    if (isTouchHandledPointer(ev)) return;
    ev.preventDefault();
    if (document.activeElement !== canvasHost) {
      canvasHost.focus({ preventScroll: true });
    }
    if (ev.button !== 0 && ev.pointerType === "mouse") return;
    const pt = mapClientPoint(ev.clientX, ev.clientY);
    if (!pt) return;
    const pointerIdArg = ev.pointerType === "mouse" ? String(ScrcpyPointerId.Finger) : String(ev.pointerId);
    try {
      canvas.setPointerCapture(ev.pointerId);
    } catch {
      // ignore
    }
    activePointers.set(ev.pointerId, { pointerIdArg, x: pt.x, y: pt.y });
    sendControl({
      type: "touch",
      action: AndroidMotionEventAction.Down,
      pointerId: pointerIdArg,
      x: pt.x,
      y: pt.y,
      videoWidth,
      videoHeight,
      pressure: 1,
      actionButton: AndroidMotionEventButton.Primary,
      buttons: AndroidMotionEventButton.Primary,
    });
  });

  canvas.addEventListener("pointermove", (ev) => {
    if (isTouchHandledPointer(ev)) return;
    const active = activePointers.get(ev.pointerId);
    if (!active) return;
    const pt = mapClientPoint(ev.clientX, ev.clientY);
    if (!pt || (pt.x === active.x && pt.y === active.y)) return;
    active.x = pt.x;
    active.y = pt.y;
    sendControl({
      type: "touch",
      action: AndroidMotionEventAction.Move,
      pointerId: active.pointerIdArg,
      x: pt.x,
      y: pt.y,
      videoWidth,
      videoHeight,
      pressure: 1,
      actionButton: 0,
      buttons: AndroidMotionEventButton.Primary,
    });
  });

  const endPointer = (ev: PointerEvent, action: number) => {
    if (isTouchHandledPointer(ev)) return;
    const active = activePointers.get(ev.pointerId);
    if (!active) return;
    activePointers.delete(ev.pointerId);
    if (canvas.hasPointerCapture(ev.pointerId)) {
      try {
        canvas.releasePointerCapture(ev.pointerId);
      } catch {
        // ignore
      }
    }
    const pt = mapClientPoint(ev.clientX, ev.clientY) ?? { x: active.x, y: active.y };
    if (videoWidth <= 0 || videoHeight <= 0) return;
    sendControl({
      type: "touch",
      action,
      pointerId: active.pointerIdArg,
      x: Math.min(pt.x, videoWidth - 1),
      y: Math.min(pt.y, videoHeight - 1),
      videoWidth,
      videoHeight,
      pressure: 0,
      actionButton: AndroidMotionEventButton.Primary,
      buttons: 0,
    });
  };

  canvas.addEventListener("pointerup", (ev) => endPointer(ev, AndroidMotionEventAction.Up));
  canvas.addEventListener("pointercancel", (ev) => endPointer(ev, AndroidMotionEventAction.Cancel));

  canvas.addEventListener(
    "wheel",
    (ev) => {
      ev.preventDefault();
      const pt = mapClientPoint(ev.clientX, ev.clientY);
      if (!pt) return;
      sendControl({
        type: "scroll",
        x: pt.x,
        y: pt.y,
        videoWidth,
        videoHeight,
        scrollX: Math.max(-1, Math.min(1, -ev.deltaX / 120)),
        scrollY: Math.max(-1, Math.min(1, -ev.deltaY / 120)),
      });
    },
    { passive: false },
  );
}

const SPECIAL_KEY_MAP: Record<string, number> = {
  Backspace: AndroidKeyCode.Backspace,
  Delete: AndroidKeyCode.Delete,
  Enter: AndroidKeyCode.Enter,
  ArrowUp: AndroidKeyCode.ArrowUp,
  ArrowDown: AndroidKeyCode.ArrowDown,
  ArrowLeft: AndroidKeyCode.ArrowLeft,
  ArrowRight: AndroidKeyCode.ArrowRight,
  Home: AndroidKeyCode.Home,
  End: AndroidKeyCode.End,
  PageUp: AndroidKeyCode.PageUp,
  PageDown: AndroidKeyCode.PageDown,
};

function computeMeta(ev: KeyboardEvent): number {
  let meta = AndroidKeyEventMeta.None;
  if (ev.shiftKey) meta |= AndroidKeyEventMeta.Shift;
  if (ev.ctrlKey) meta |= AndroidKeyEventMeta.Ctrl;
  if (ev.altKey) meta |= AndroidKeyEventMeta.Alt;
  if (ev.metaKey) meta |= AndroidKeyEventMeta.Meta;
  return meta;
}

canvasHost.addEventListener("keydown", (ev) => {
  if (ev.key === "Tab") return;
  if (ev.key === "Escape") {
    if (!isControlsPanelOpen()) {
      canvasHost.blur();
    }
    return;
  }
  if ((ev.metaKey || ev.ctrlKey) && ev.key.toLowerCase() === "v") return;
  const special = SPECIAL_KEY_MAP[ev.key];
  if (special !== undefined) {
    ev.preventDefault();
    pressedKeys.add(special);
    sendControl({
      type: "key",
      action: AndroidKeyEventAction.Down,
      keyCode: special,
      repeat: ev.repeat ? 1 : 0,
      metaState: computeMeta(ev),
    });
    return;
  }
  if (!ev.ctrlKey && !ev.metaKey && !ev.altKey && ev.key.length === 1) {
    ev.preventDefault();
    if (/^[\x20-\x7e]$/.test(ev.key)) {
      sendControl({ type: "text", text: ev.key });
    } else {
      sendControl({ type: "clipboard", text: ev.key, paste: true });
    }
    return;
  }
  const codeVal = (AndroidKeyCode as Record<string, number | undefined>)[ev.code];
  if (codeVal !== undefined) {
    ev.preventDefault();
    pressedKeys.add(codeVal);
    sendControl({
      type: "key",
      action: AndroidKeyEventAction.Down,
      keyCode: codeVal,
      repeat: ev.repeat ? 1 : 0,
      metaState: computeMeta(ev),
    });
  }
});

canvasHost.addEventListener("keyup", (ev) => {
  if (ev.key === "Tab" || ev.key === "Escape") return;
  const special = SPECIAL_KEY_MAP[ev.key];
  if (special !== undefined && pressedKeys.has(special)) {
    pressedKeys.delete(special);
    sendControl({
      type: "key",
      action: AndroidKeyEventAction.Up,
      keyCode: special,
      metaState: computeMeta(ev),
    });
    return;
  }
  const codeVal = (AndroidKeyCode as Record<string, number | undefined>)[ev.code];
  if (codeVal !== undefined && pressedKeys.has(codeVal)) {
    pressedKeys.delete(codeVal);
    sendControl({
      type: "key",
      action: AndroidKeyEventAction.Up,
      keyCode: codeVal,
      metaState: computeMeta(ev),
    });
  }
});

canvasHost.addEventListener("blur", releaseAllInputs);
window.addEventListener("blur", releaseAllInputs);

window.addEventListener("paste", (ev) => {
  if (document.activeElement !== canvasHost) return;
  const text = ev.clipboardData?.getData("text/plain");
  if (text) {
    ev.preventDefault();
    sendControl({ type: "clipboard", text, paste: true });
  }
});

function connect(): void {
  cleanupSession();
  lastErrorMessage = null;
  const chosen = resolveDecoder();
  const q = QUALITY_MAP[quality];
  const proto = location.protocol === "https:" ? "wss:" : "ws:";
  const url = `${proto}//${location.host}/ws?decoder=${chosen}&maxSize=${q.maxSize}&maxFps=${q.maxFps}&bitRate=${q.bitRate}`;

  setConnectionState("connecting", `${chosen} · ${q.label}`);

  const socket = new WebSocket(url);
  socket.binaryType = "arraybuffer";
  ws = socket;

  socket.addEventListener("message", (ev) => {
    if (ws !== socket) return;
    if (typeof ev.data === "string") {
      let msg: {
        type: string;
        deviceName?: string;
        serial?: string;
        width?: number;
        height?: number;
        codec?: ScrcpyVideoCodecId;
        decoder?: ActiveDecoder;
        message?: string;
      };
      try {
        msg = JSON.parse(ev.data) as typeof msg;
      } catch {
        return;
      }
      if (msg.type === "meta") {
        activeDeviceLabel = msg.deviceName || msg.serial || "redroid";
        const kind = msg.decoder ?? chosen;
        setupDecoder(kind, msg.codec ?? ScrcpyVideoCodecId.H264);
        syncVideoDimensions(msg.width ?? 0, msg.height ?? 0);
        setConnectionState("connected");
      } else if (msg.type === "error") {
        lastErrorMessage = msg.message ?? "Stream error";
        setConnectionState("error", lastErrorMessage);
      }
      return;
    }

    if (!packetController) return;
    const buf = new Uint8Array(ev.data as ArrayBuffer);
    if (buf.byteLength < 9) return;
    const flags = buf[0]!;
    const isData = (flags & 1) !== 0;
    const keyframe = (flags & 2) !== 0;
    const hasPts = (flags & 4) !== 0;
    const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
    const pts = hasPts ? view.getBigUint64(1, false) : undefined;
    const data = buf.subarray(9);

    if (!isData) {
      packetController.enqueue({ type: "configuration", data });
    } else {
      packetController.enqueue({ type: "data", keyframe, pts, data });
    }
  });

  socket.addEventListener("close", (ev) => {
    if (ws !== socket) return;
    if (lastErrorMessage) {
      setConnectionState("error", lastErrorMessage);
      return;
    }
    const reason = ev.reason ? `${ev.reason}. Reconnect to resume.` : "Stream closed. Reconnect to resume.";
    setConnectionState("disconnected", reason);
  });

  socket.addEventListener("error", () => {
    if (ws !== socket) return;
    lastErrorMessage = lastErrorMessage ?? "WebSocket connection failed.";
    setConnectionState("error", lastErrorMessage);
  });
}

const suppressedActionClicks = new WeakSet<HTMLButtonElement>();

function isClientPointInside(el: Element, clientX: number, clientY: number): boolean {
  const rect = el.getBoundingClientRect();
  return clientX >= rect.left && clientX <= rect.right && clientY >= rect.top && clientY <= rect.bottom;
}

actionButtons.forEach((btn) => {
  const name = btn.dataset.action ?? "";
  const keyCode = ACTION_KEY_MAP[name];

  if (keyCode !== undefined) {
    const pressKey = (mode: "touch" | "pointer", id: number) => {
      if (btn.disabled || activeActionButtons.has(btn)) return;
      activeActionButtons.set(btn, { keyCode, mode, id });
      btn.classList.add("is-pressed");
      sendControl({
        type: "key",
        action: AndroidKeyEventAction.Down,
        keyCode,
        repeat: 0,
        metaState: AndroidKeyEventMeta.None,
      });
    };

    const releaseKey = (mode: "touch" | "pointer", id: number) => {
      const active = activeActionButtons.get(btn);
      if (!active || active.mode !== mode || active.id !== id) return;
      activeActionButtons.delete(btn);
      btn.classList.remove("is-pressed");
      sendControl({
        type: "key",
        action: AndroidKeyEventAction.Up,
        keyCode: active.keyCode,
        metaState: AndroidKeyEventMeta.None,
      });
    };

    btn.addEventListener(
      "touchstart",
      (ev) => {
        if (btn.disabled) return;
        ev.preventDefault();
        const touch = ev.changedTouches[0];
        if (!touch) return;
        suppressedActionClicks.add(btn);
        pressKey("touch", touch.identifier);
      },
      { passive: false },
    );

    const onTouchEnd = (ev: TouchEvent) => {
      ev.preventDefault();
      for (const touch of Array.from(ev.changedTouches)) {
        releaseKey("touch", touch.identifier);
      }
      window.setTimeout(() => suppressedActionClicks.delete(btn), 350);
    };
    btn.addEventListener("touchend", onTouchEnd, { passive: false });
    btn.addEventListener("touchcancel", onTouchEnd, { passive: false });

    btn.addEventListener("pointerdown", (ev) => {
      if (btn.disabled || isTouchHandledPointer(ev) || (ev.button !== 0 && ev.pointerType === "mouse")) return;
      suppressedActionClicks.add(btn);
      try {
        btn.setPointerCapture(ev.pointerId);
      } catch {
        // ignore
      }
      pressKey("pointer", ev.pointerId);
    });

    const onPointerEnd = (ev: PointerEvent) => {
      if (isTouchHandledPointer(ev)) return;
      if (btn.hasPointerCapture(ev.pointerId)) {
        try {
          btn.releasePointerCapture(ev.pointerId);
        } catch {
          // ignore
        }
      }
      releaseKey("pointer", ev.pointerId);
      window.setTimeout(() => suppressedActionClicks.delete(btn), 350);
    };
    btn.addEventListener("pointerup", onPointerEnd);
    btn.addEventListener("pointercancel", onPointerEnd);

    btn.addEventListener("click", (ev) => {
      if (suppressedActionClicks.has(btn)) {
        suppressedActionClicks.delete(btn);
        if (ev.detail !== 0) return;
      }
      sendControl({ type: "action", name });
    });
    return;
  }

  let activeRotateTouchId: number | null = null;
  btn.addEventListener(
    "touchstart",
    (ev) => {
      if (btn.disabled) return;
      ev.preventDefault();
      const touch = ev.changedTouches[0];
      if (!touch) return;
      activeRotateTouchId = touch.identifier;
      btn.classList.add("is-pressed");
    },
    { passive: false },
  );

  btn.addEventListener(
    "touchend",
    (ev) => {
      ev.preventDefault();
      btn.classList.remove("is-pressed");
      const touch = Array.from(ev.changedTouches).find((t) => t.identifier === activeRotateTouchId);
      activeRotateTouchId = null;
      if (!touch || btn.disabled) return;
      suppressedActionClicks.add(btn);
      if (isClientPointInside(btn, touch.clientX, touch.clientY)) {
        sendControl({ type: "action", name });
      }
      window.setTimeout(() => suppressedActionClicks.delete(btn), 350);
    },
    { passive: false },
  );

  btn.addEventListener(
    "touchcancel",
    (ev) => {
      ev.preventDefault();
      activeRotateTouchId = null;
      btn.classList.remove("is-pressed");
    },
    { passive: false },
  );

  btn.addEventListener("click", (ev) => {
    if (suppressedActionClicks.has(btn)) {
      suppressedActionClicks.delete(btn);
      if (ev.detail !== 0) return;
    }
    sendControl({ type: "action", name });
  });
});

decoderSelect.addEventListener("change", () => {
  decoderMode = parseDecoderMode(decoderSelect.value);
  writeStorage("redroid_decoder", decoderMode);
  closeControlsPanel();
  connect();
});

qualitySelect.addEventListener("change", () => {
  quality = parseQualityPreset(qualitySelect.value);
  writeStorage("redroid_quality", quality);
  closeControlsPanel();
  connect();
});

frameBtn.addEventListener("click", () => {
  framed = !framed;
  writeStorage("redroid_framed", String(framed));
  applyFrameState();
});

shotBtn.addEventListener("click", async () => {
  const blob = await activeDecoder?.snapshot?.().catch(() => undefined);
  if (!blob) {
    showToast("Screenshot unavailable", "err");
    return;
  }
  const filename = `redroid-${Date.now()}.png`;
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  a.click();
  window.setTimeout(() => URL.revokeObjectURL(url), 2000);

  if (shotFeedbackTimer !== null) {
    window.clearTimeout(shotFeedbackTimer);
  }
  setHidden(shotIconCam, true);
  setHidden(shotIconOk, false);
  shotBtnLabel.textContent = "Saved";
  shotBtn.classList.add("active");
  showToast(`Saved ${filename}`, "ok");

  shotFeedbackTimer = window.setTimeout(() => {
    setHidden(shotIconCam, false);
    setHidden(shotIconOk, true);
    shotBtnLabel.textContent = "Screenshot";
    shotBtn.classList.remove("active");
    shotFeedbackTimer = null;
  }, 1800);
});

const handleReconnect = () => {
  closeControlsPanel();
  connect();
};

reconnectBtn.addEventListener("click", handleReconnect);
stageReconnectBtn.addEventListener("click", handleReconnect);

closePanelBtn.addEventListener("click", () => {
  if (!hasNativePopover) {
    closeControlsPanel();
    controlsBtn.focus();
  }
});

window.setInterval(() => {
  const now = performance.now();
  const elapsed = (now - lastFpsSampleAt) / 1000;
  const rendered = activeDecoder?.framesRendered() ?? 0;
  if (elapsed >= 0.8) {
    currentFps = Math.max(0, Math.round(((rendered - lastRenderedCount) / elapsed) * 10) / 10);
    lastRenderedCount = rendered;
    lastFpsSampleAt = now;
  }
  updateStatsView();
}, 1000);

connect();
