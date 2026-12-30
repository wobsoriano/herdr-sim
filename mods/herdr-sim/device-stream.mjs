// Serves a real Android phone's screen as a multipart stream of JPEGs, the
// shape android-stream.mjs and serve-sim have, so the mod reads all three the
// same way.
// usage: node device-stream.mjs <adb> <serial> <listen port> <width> <height>
//
// A phone has no emulator gRPC port, so frames come from `adb exec-out
// screenrecord` (H.264, a frame whenever the screen changes) decoded by
// ffmpeg. One recording feeds every viewer; the helper exits a few seconds
// after the last one leaves, or when the phone goes away.
import http from "node:http";
import { spawn } from "node:child_process";

const [, , adb, serial, listenPort, width, height] = process.argv;
const IDLE_MS = 3000;
// An access unit delimiter. ffmpeg only knows a frame has ended when the next
// one starts, so the last frame before the screen goes still would wait for
// the next change; a delimiter sent once the phone pauses pushes it out.
const AUD = Buffer.from([0, 0, 0, 1, 9, 0xf0]);
const FLUSH_MS = 40;

const viewers = new Set();
// The phone only sends a frame when the screen changes, so a new viewer starts from the last one.
let last = null;
let idle = null;
let rec = null;
let ff = null;
const quit = (code) => {
  rec?.kill();
  ff?.kill();
  process.exit(code);
};
const stopSoon = () => { idle ??= setTimeout(() => quit(0), IDLE_MS); };

function send(res, jpeg) {
  res.write(`--frame\r\nContent-Type: image/jpeg\r\nContent-Length: ${jpeg.length}\r\n\r\n`);
  res.write(jpeg);
  res.write("\r\n");
}

// screenrecord stops after three minutes at most, so it runs again, each time
// into a fresh decoder. A run that ends at once means the phone is gone.
function record() {
  const started = Date.now();
  ff = spawn("ffmpeg", ["-loglevel", "error", "-probesize", "32", "-analyzeduration", "0", "-flags", "low_delay",
    "-f", "h264", "-i", "pipe:0", "-fps_mode", "passthrough", "-q:v", "4", "-f", "image2pipe", "-c:v", "mjpeg", "pipe:1"],
    { stdio: ["pipe", "pipe", "ignore"] });
  rec = spawn(adb, ["-s", serial, "exec-out", "screenrecord", "--output-format=h264", "--bit-rate", "8000000",
    "--size", `${width}x${height}`, "-"], { stdio: ["ignore", "pipe", "ignore"] });
  const input = ff.stdin;
  ff.on("error", () => quit(1));
  rec.on("error", () => quit(1));
  input.on("error", () => {});
  let flush = null;
  rec.stdout.on("data", (chunk) => {
    input.write(chunk);
    clearTimeout(flush);
    flush = setTimeout(() => input.write(AUD), FLUSH_MS);
  });
  rec.on("close", () => {
    clearTimeout(flush);
    input.end();
    if (Date.now() - started < 2000) quit(1);
    record();
  });

  // ffmpeg writes whole JPEGs back to back; 0xFFD9 only ever ends one.
  let pending = Buffer.alloc(0);
  ff.stdout.on("data", (chunk) => {
    let from = Math.max(0, pending.length - 1);
    pending = Buffer.concat([pending, chunk]);
    for (;;) {
      const end = pending.indexOf("ffd9", from, "hex");
      if (end < 0) break;
      last = Buffer.from(pending.subarray(0, end + 2));
      pending = pending.subarray(end + 2);
      from = 0;
      for (const res of viewers) send(res, last);
    }
  });
}

http.createServer((req, res) => {
  res.writeHead(200, { "content-type": "multipart/x-mixed-replace; boundary=frame", "cache-control": "no-store" });
  viewers.add(res);
  if (last) send(res, last);
  clearTimeout(idle);
  idle = null;
  res.on("close", () => {
    viewers.delete(res);
    if (!viewers.size) stopSoon();
  });
}).listen(Number(listenPort), "127.0.0.1", () => {
  record();
  stopSoon();
});
