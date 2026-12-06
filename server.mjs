import { readFile, stat } from "node:fs/promises";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { AdbServerClient } from "@yume-chan/adb";
import { AdbScrcpyClient, AdbScrcpyOptions3_1 } from "@yume-chan/adb-scrcpy";
import { AdbServerNodeTcpConnector } from "@yume-chan/adb-server-node-tcp";
import { BIN as SCRCPY_BIN, VERSION as SCRCPY_VERSION } from "@yume-chan/fetch-scrcpy-server";
import {
  AndroidKeyCode,
  AndroidKeyEventAction,
  ScrcpyCodecOptions,
} from "@yume-chan/scrcpy";
import { ReadableStream, WritableStream } from "@yume-chan/stream-extra";
import { WebSocket, WebSocketServer } from "ws";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DIST_DIR = path.join(__dirname, "dist");
const PORT = Number.parseInt(process.env.PORT ?? "8001", 10);
const HOST = process.env.HOST ?? "0.0.0.0";

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".mjs": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".wasm": "application/wasm",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
};

const connector = new AdbServerNodeTcpConnector({ host: "127.0.0.1", port: 5037 });
const serverClient = new AdbServerClient(connector);

const SERVER_REMOTE_PATH = "/data/local/tmp/redroid-web-scrcpy-server.jar";
let cachedServerBytes = null;
let activeSession = null;
let sessionQueue = Promise.resolve();

function serializeSessionTask(fn) {
  const next = sessionQueue.then(fn, fn);
  sessionQueue = next.catch(() => {});
  return next;
}

async function resolveDevice(requestedSerial) {
  const devices = await serverClient.getDevices(["device", "offline", "unauthorized"]);
  const ready = devices.filter((d) => d.state === "device");
  if (ready.length === 0) throw new Error("No booted ADB device found on 127.0.0.1:5037.");
  if (requestedSerial) {
    const match = ready.find((d) => d.serial === requestedSerial);
    if (match) return match;
  }
  return ready.find((d) => d.serial.includes("emulator-") || d.model?.includes("redroid")) ?? ready[0];
}

async function pushScrcpyServer(adb) {
  if (!cachedServerBytes) {
    cachedServerBytes = new Uint8Array(await readFile(SCRCPY_BIN));
  }
  await AdbScrcpyClient.pushServer(
    adb,
    new ReadableStream({
      start(controller) {
        controller.enqueue(cachedServerBytes);
        controller.close();
      },
    }),
    SERVER_REMOTE_PATH,
  );
}
function encodePacket(pkt) {
  const payload = pkt.data;
  const out = Buffer.allocUnsafe(9 + payload.byteLength);
  if (pkt.type === "configuration") {
    out[0] = 0;
    out.writeBigUInt64BE(0n, 1);
  } else {
    let flags = 1;
    if (pkt.keyframe) flags |= 2;
    if (pkt.pts !== undefined) flags |= 4;
    out[0] = flags;
    out.writeBigUInt64BE(pkt.pts ?? 0n, 1);
  }
  out.set(payload, 9);
  return out;
}

async function stopActiveSession() {
  const cur = activeSession;
  if (!cur) return;
  activeSession = null;
  cur.closed = true;
  try {
    cur.ws.close(1000, "Superseded by new viewer");
  } catch {
    // ignore
  }
  try {
    await cur.scrcpy?.close();
  } catch {
    // ignore
  }
  try {
    await cur.adb?.close();
  } catch {
    // ignore
  }
}

async function handleAction(controller, name) {
  const tapKey = async (keyCode) => {
    await controller.injectKeyCode({
      action: AndroidKeyEventAction.Down,
      keyCode,
      repeat: 0,
      metaState: 0,
    });
    await controller.injectKeyCode({
      action: AndroidKeyEventAction.Up,
      keyCode,
      repeat: 0,
      metaState: 0,
    });
  };
  switch (name) {
    case "back":
      await tapKey(AndroidKeyCode.AndroidBack);
      break;
    case "home":
      await tapKey(AndroidKeyCode.AndroidHome);
      break;
    case "recents":
      await tapKey(AndroidKeyCode.AndroidAppSwitch);
      break;
    case "power":
      await tapKey(AndroidKeyCode.Power);
      break;
    case "vol_up":
      await tapKey(AndroidKeyCode.VolumeUp);
      break;
    case "vol_down":
      await tapKey(AndroidKeyCode.VolumeDown);
      break;
    case "rotate":
      await controller.rotateDevice();
      break;
  }
}

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    if (url.pathname === "/health") {
      res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({ ok: true }));
      return;
    }
    if (url.pathname === "/api/devices") {
      const raw = await serverClient.getDevices(["device", "offline", "unauthorized"]);
      const devices = raw.map((d) => ({ ...d, transportId: String(d.transportId) }));
      const body = JSON.stringify({ devices });
      res.writeHead(200, { "Content-Type": "application/json" }).end(body);
      return;
    }

    const rel = url.pathname === "/" ? "index.html" : url.pathname.replace(/^\/+/, "");
    const resolved = path.resolve(DIST_DIR, rel);
    if (!resolved.startsWith(DIST_DIR)) {
      res.writeHead(403).end("Forbidden");
      return;
    }
    let filePath = resolved;
    const st = await stat(filePath).catch(() => null);
    if (!st || !st.isFile()) {
      filePath = path.join(DIST_DIR, "index.html");
    }
    const data = await readFile(filePath);
    const ext = path.extname(filePath);
    res.writeHead(200, {
      "Content-Type": MIME[ext] ?? "application/octet-stream",
      "Cache-Control": ext === ".html" ? "no-store" : "public, max-age=31536000, immutable",
    });
    res.end(data);
  } catch (err) {
    console.error("[http error]", err);
    if (!res.headersSent) {
      res.writeHead(500, { "Content-Type": "text/plain" }).end(err?.message ?? "Internal Error");
    } else if (!res.writableEnded) {
      res.end();
    }
  }
});

const wss = new WebSocketServer({ noServer: true });

server.on("upgrade", (req, socket, head) => {
  const url = new URL(req.url ?? "/", "http://127.0.0.1");
  if (url.pathname !== "/ws") {
    socket.destroy();
    return;
  }
  wss.handleUpgrade(req, socket, head, (ws) => {
    wss.emit("connection", ws, url);
  });
});

wss.on("connection", (ws, url) => {
  const decoder = url.searchParams.get("decoder") === "tinyh264" ? "tinyh264" : "webcodecs";
  const maxSize = Math.max(0, Math.min(4096, Number.parseInt(url.searchParams.get("maxSize") ?? "1280", 10) || 0));
  const maxFps = Math.max(5, Math.min(60, Number.parseInt(url.searchParams.get("maxFps") ?? "30", 10) || 30));
  const bitRate = Math.max(500_000, Math.min(20_000_000, Number.parseInt(url.searchParams.get("bitRate") ?? "4000000", 10) || 4_000_000));
  const serial = url.searchParams.get("serial") || undefined;

  const session = { ws, scrcpy: null, adb: null, closed: false };

  ws.on("close", () => {
    session.closed = true;
    void serializeSessionTask(async () => {
      if (activeSession === session) {
        await stopActiveSession();
      }
    });
  });

  void serializeSessionTask(async () => {
    if (session.closed || ws.readyState !== WebSocket.OPEN) return;
    await stopActiveSession();
    if (session.closed || ws.readyState !== WebSocket.OPEN) return;
    activeSession = session;

    try {
      const target = await resolveDevice(serial);
      const adb = await serverClient.createAdb({ transportId: target.transportId });
      session.adb = adb;
      await pushScrcpyServer(adb);

      const optsInit = {
        video: true,
        audio: false,
        control: true,
        videoCodec: "h264",
        maxSize,
        maxFps,
        videoBitRate: bitRate,
        stayAwake: true,
        powerOn: true,
        cleanup: true,
      };
      if (decoder === "tinyh264") {
        optsInit.videoCodecOptions = new ScrcpyCodecOptions({ profile: 1, level: 2048 });
      }

      const scrcpy = await AdbScrcpyClient.start(
        adb,
        SERVER_REMOTE_PATH,
        new AdbScrcpyOptions3_1(optsInit, { version: SCRCPY_VERSION }),
      );
      if (session.closed) {
        await scrcpy.close().catch(() => {});
        await adb.close().catch(() => {});
        return;
      }
      session.scrcpy = scrcpy;

      void scrcpy.output.pipeTo(
        new WritableStream({
          write(line) {
            if (line) console.log(`[scrcpy ${target.serial}]`, line);
          },
        }),
      ).catch(() => {});

      void scrcpy.clipboard?.pipeTo(new WritableStream({ write() {} })).catch(() => {});

      const videoStream = await scrcpy.videoStream;
      if (!videoStream) throw new Error("No video stream from scrcpy-server.");

      ws.send(
        JSON.stringify({
          type: "meta",
          serial: target.serial,
          deviceName: videoStream.metadata.deviceName ?? target.model ?? target.serial,
          width: videoStream.metadata.width ?? 0,
          height: videoStream.metadata.height ?? 0,
          codec: videoStream.metadata.codec,
          decoder,
        }),
      );

      let controlQueue = Promise.resolve();
      ws.on("message", (raw, isBinary) => {
        if (isBinary || !scrcpy.controller || session.closed) return;
        let msg;
        try {
          msg = JSON.parse(raw.toString("utf8"));
        } catch {
          return;
        }
        controlQueue = controlQueue
          .then(async () => {
            const ctrl = scrcpy.controller;
            if (!ctrl || session.closed) return;
            switch (msg.type) {
              case "touch":
                await ctrl.injectTouch({
                  action: msg.action,
                  pointerId: BigInt(msg.pointerId ?? -2),
                  pointerX: msg.x,
                  pointerY: msg.y,
                  videoWidth: msg.videoWidth,
                  videoHeight: msg.videoHeight,
                  pressure: msg.pressure ?? 1,
                  actionButton: msg.actionButton ?? 0,
                  buttons: msg.buttons ?? 0,
                });
                break;
              case "scroll":
                await ctrl.injectScroll({
                  pointerX: msg.x,
                  pointerY: msg.y,
                  videoWidth: msg.videoWidth,
                  videoHeight: msg.videoHeight,
                  scrollX: msg.scrollX ?? 0,
                  scrollY: msg.scrollY ?? 0,
                  buttons: 0,
                });
                break;
              case "key":
                await ctrl.injectKeyCode({
                  action: msg.action,
                  keyCode: msg.keyCode,
                  repeat: msg.repeat ?? 0,
                  metaState: msg.metaState ?? 0,
                });
                break;
              case "text":
                if (typeof msg.text === "string" && msg.text.length > 0) {
                  await ctrl.injectText(msg.text);
                }
                break;
              case "clipboard":
                if (typeof msg.text === "string") {
                  await ctrl.setClipboard({
                    sequence: 0n,
                    paste: Boolean(msg.paste),
                    content: msg.text,
                  });
                }
                break;
              case "action":
                await handleAction(ctrl, msg.name);
                break;
            }
          })
          .catch((err) => {
            console.error("[control error]", err?.message ?? err);
          });
      });

      void videoStream.stream
        .pipeTo(
          new WritableStream({
            write(pkt) {
              if (session.closed || ws.readyState !== WebSocket.OPEN) return;
              if (pkt.type === "data" && !pkt.keyframe && ws.bufferedAmount > 2 * 1024 * 1024) {
                return;
              }
              ws.send(encodePacket(pkt));
            },
          }),
        )
        .catch((err) => {
          if (!session.closed) {
            console.error("[video pipe error]", err?.message ?? err);
            if (ws.readyState === WebSocket.OPEN) {
              ws.send(JSON.stringify({ type: "error", message: err?.message ?? "Video stream ended" }));
              ws.close();
            }
          }
        });
    } catch (err) {
      console.error("[session error]", err);
      if (ws.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify({ type: "error", message: err?.message ?? String(err) }));
        ws.close();
      }
      if (activeSession === session) {
        await stopActiveSession();
      }
    }
  });
});

server.listen(PORT, HOST, () => {
  console.log(`redroid-web listening on http://${HOST}:${PORT}`);
});
