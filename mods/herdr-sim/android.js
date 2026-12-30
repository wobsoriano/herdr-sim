import { exec, appHome } from "herdr";
import net from "net";

export const SDK = 'sdk="${ANDROID_HOME:-${ANDROID_SDK_ROOT:-$HOME/Library/Android/sdk}}"';

// Runs `adb -s <serial> <args...>` through sh so the SDK path resolves as in a terminal.
const adb = (serial, args) => exec("sh", ["-c", `${SDK}; s="$1"; shift; exec "$sdk/platform-tools/adb" -s "$s" "$@"`, "sh", serial, ...args]);

// USB HID keyboard usages (what the key handler produces) -> Android key codes.
const KEYCODES = {
  40: 66, 41: 111, 42: 67, 43: 61, 44: 62, 45: 69, 46: 70, 47: 71, 48: 72, 49: 73, 51: 74, 52: 75, 53: 68,
  54: 55, 55: 56, 56: 76, 74: 122, 75: 92, 76: 112, 77: 123, 78: 93, 79: 22, 80: 21, 81: 20, 82: 19,
};
for (let u = 4; u <= 29; u++) KEYCODES[u] = u + 25;
for (let u = 30; u <= 38; u++) KEYCODES[u] = u - 22;
KEYCODES[39] = 7;
const SHIFT = 225;
const MODIFIERS = new Set([224, 225, 226, 227]);
const BUTTONS = { home: 3, lock: 26 };
const VOLUME = { 233: 24, 234: 25 };

// The emulator's serial (emulator-5554) for an AVD name, or null when it isn't running.
export async function serialOf(avd) {
  const r = await exec("sh", ["-c", `${SDK}
for s in $("$sdk/platform-tools/adb" devices | awk '/^emulator-/ {print $1}'); do
  [ "$("$sdk/platform-tools/adb" -s "$s" emu avd name 2>/dev/null | head -1 | tr -d '\\r')" = "$1" ] && echo "$s" && exit 0
done`, "sh", avd]);
  return r.stdout.trim() || null;
}

// Shuts a running emulator down for good, as its own power menu would.
export async function killEmulator(device) {
  const serial = await serialOf(device.avd);
  if (serial) await adb(serial, ["emu", "kill"]);
}

// A phone is `{ serial }`, listed by adb itself; an emulator is `{ avd }`.
export async function startAndroid(device) {
  const serial = device.serial ?? await serialOf(device.avd);
  if (!serial) throw new Error(`${device.name} has no adb connection yet`);
  const m = /(\d+)x(\d+)/.exec((await adb(serial, ["shell", "wm", "size"])).stdout);
  const size = m ? { width: Number(m[1]), height: Number(m[2]) } : { width: 1080, height: 2220 };
  const port = device.serial ? await startPhoneStream(serial, size) : await startStream(serial);
  return { device, serial, size, input: new AdbInput(serial, size), host: "127.0.0.1", port, path: "/stream" };
}

// About the width the panel shows the screen at on a Retina display.
const STREAM_WIDTH = 540;

// Starts android-stream.mjs for the emulator unless one already serves it
// (another view of the same emulator), and returns once it listens. One helper
// per emulator, on a port from its console port: emulator-5554 -> 32554. It is
// started through the login shell, whose PATH finds a working node.
async function startStream(serial) {
  const consolePort = serial.split("-")[1];
  const port = String(27000 + Number(consolePort));
  const script = [
    'nc -z 127.0.0.1 "$3" && exit 0',
    'nohup "${SHELL:-/bin/zsh}" -lic \'exec node "$@"\' node "$1" "$2" "$3" "$4" >/dev/null 2>&1 &',
    'for i in $(seq 50); do sleep 0.1; nc -z 127.0.0.1 "$3" && exit 0; done',
    'exit 1',
  ].join("\n");
  const r = await exec("sh", ["-c", script, "sh", `${appHome()}/mods/herdr-sim/android-stream.mjs`, consolePort, port, String(STREAM_WIDTH)]);
  if (r.code !== 0) throw new Error("the emulator's screen stream didn't start");
  return Number(port);
}

// Starts device-stream.mjs for a phone unless one already serves it, on a port
// from its serial (28000 to 28999). It needs ffmpeg, found on the login
// shell's PATH like node; exit 3 says it isn't there.
async function startPhoneStream(serial, size) {
  const port = portFor(serial, 28000);
  // H.264 wants even sides.
  const height = String(2 * Math.round((STREAM_WIDTH * size.height) / size.width / 2));
  const script = [
    SDK,
    'nc -z 127.0.0.1 "$3" && exit 0',
    '"${SHELL:-/bin/zsh}" -lic \'command -v ffmpeg\' >/dev/null 2>&1 || exit 3',
    'nohup "${SHELL:-/bin/zsh}" -lic \'exec node "$@"\' node "$1" "$sdk/platform-tools/adb" "$2" "$3" "$4" "$5" >/dev/null 2>&1 &',
    'for i in $(seq 50); do sleep 0.1; nc -z 127.0.0.1 "$3" && exit 0; done',
    'exit 1',
  ].join("\n");
  const r = await exec("sh", ["-c", script, "sh", `${appHome()}/mods/herdr-sim/device-stream.mjs`, serial, port, String(STREAM_WIDTH), height]);
  if (r.code === 3) throw new Error("Showing a phone needs ffmpeg. Install it with: brew install ffmpeg");
  if (r.code !== 0) throw new Error("the phone's screen stream didn't start");
  return Number(port);
}

// A port from the serial, so each device's helper has its own.
function portFor(serial, base) {
  let hash = 0;
  for (const c of serial) hash = (hash * 31 + c.charCodeAt(0)) % 1000;
  return String(base + hash);
}

// Starts pointer.mjs for the device unless one already serves it, on 29000 to
// 29999, and returns its port once it listens.
async function startPointer(serial, size) {
  // The suffix names the helper's line protocol. A helper lives as long as
  // something is connected, so one from before a change would be reused: a new
  // suffix lands on another port.
  const port = portFor(`${serial}#2`, 29000);
  const script = [
    SDK,
    'nc -z 127.0.0.1 "$3" && exit 0',
    'nohup "${SHELL:-/bin/zsh}" -lic \'exec node "$@"\' node "$1" "$sdk/platform-tools/adb" "$2" "$3" "$4" "$5" >/dev/null 2>&1 &',
    'for i in $(seq 50); do sleep 0.1; nc -z 127.0.0.1 "$3" && exit 0; done',
    'exit 1',
  ].join("\n");
  const r = await exec("sh", ["-c", script, "sh", `${appHome()}/mods/herdr-sim/pointer.mjs`, serial, port, String(size.width), String(size.height)]);
  if (r.code !== 0) throw new Error("the hover helper didn't start");
  return Number(port);
}

// The same surface as serve-sim's Input, over `adb shell input`. Points are 0..1.
export class AdbInput {
  constructor(serial, size) {
    this.serial = serial;
    this.size = size;
    this.queue = Promise.resolve();
    this.move = null;
    this.held = new Set();
    // The connection to pointer.mjs, which carries touches, the wheel and
    // hover. null until it is up, and false on a device that can't have one
    // (no uinput before Android 11): touches then go through `input`.
    this.pointer = null;
    this.lines = Promise.resolve();
    this.connect();
  }

  connect() {
    if (this.pointer !== null) return;
    const pointer = startPointer(this.serial, this.size).then((port) => net.connect("127.0.0.1", port));
    this.pointer = pointer;
    pointer.catch((e) => {
      console.log(`adb pointer: ${e.message ?? e}`);
      if (this.pointer === pointer) this.pointer = false;
    });
  }

  // One line to pointer.mjs, in order. False when there is no pointer to take it.
  line(text) {
    if (this.pointer === null) this.connect();
    const pointer = this.pointer;
    if (!pointer) return false;
    this.lines = this.lines.then(() => pointer).then((socket) => socket.write(`${text}\n`)).catch((e) => {
      // The helper went away (it exits once nothing is connected): start over next time.
      if (this.pointer === pointer) this.pointer = null;
      console.log(`adb pointer: ${e.message ?? e}`);
    });
    return true;
  }

  // The pointer resting at p without pressing, or gone (null).
  hover(p) {
    this.line(p ? `h ${this.px(p).join(" ")}` : "o");
  }

  // Lets the helper go, and its device with it, while nothing shows the screen.
  rest() {
    const pointer = this.pointer;
    this.pointer = null;
    if (pointer) pointer.then((socket) => socket.close()).catch(() => {});
  }

  // Commands run one at a time, in order. Input is fire-and-forget, so a failure is logged.
  run(command) {
    this.queue = this.queue.then(command).catch((e) => console.log(`adb input: ${e.message ?? e}`));
    return this.queue;
  }

  shell(args) {
    return this.run(() => adb(this.serial, ["shell", ...args]));
  }

  px(p) {
    return [String(Math.round(p.x * (this.size.width - 1))), String(Math.round(p.y * (this.size.height - 1)))];
  }

  // Moves that pile up behind a slow command collapse into the latest one.
  touch(type, p) {
    if (this.line(type === "end" ? "u" : `${type === "begin" ? "d" : "m"} ${this.px(p).join(" ")}`)) return this.lines;
    if (type === "move") {
      const queued = this.move != null;
      this.move = p;
      if (queued) return this.queue;
      return this.run(() => {
        const at = this.move;
        this.move = null;
        return at && adb(this.serial, ["shell", "input", "motionevent", "MOVE", ...this.px(at)]);
      });
    }
    this.move = null;
    return this.shell(["input", "motionevent", type === "begin" ? "DOWN" : "UP", ...this.px(p)]);
  }

  key(type, usage) {
    if (MODIFIERS.has(usage)) return type === "down" ? this.held.add(usage) : this.held.delete(usage);
    const code = KEYCODES[usage];
    if (type !== "down" || code == null) return;
    return this.held.has(SHIFT)
      ? this.shell(["input", "keycombination", "59", String(code)])
      : this.shell(["input", "keyevent", String(code)]);
  }

  button(name) {
    return BUTTONS[name] != null && this.shell(["input", "keyevent", String(BUTTONS[name])]);
  }

  hid(_page, usage) {
    return VOLUME[usage] != null && this.shell(["input", "keyevent", String(VOLUME[usage])]);
  }

  // dx, dy: a fraction of the screen; positive scrolls toward what is below / right.
  scroll(dx, dy, p) {
    const wheel = [...this.px(p), Math.round(dx * this.size.width), Math.round(dy * this.size.height)];
    if (this.line(`w ${wheel.join(" ")}`)) return this.lines;
    const to = { x: clamp01(p.x - dx), y: clamp01(p.y - dy) };
    return this.shell(["input", "swipe", ...this.px(p), ...this.px(to), "120"]);
  }

  rotate() {
    // adb joins shell arguments into one command line, so this goes as one string.
    return this.shell(["settings put system accelerometer_rotation 0; r=$(settings get system user_rotation); settings put system user_rotation $(( (${r:-0} + 1) % 4 ))"]);
  }

  close() {
    this.rest();
    this.pointer = false;
  }
}

const clamp01 = (v) => Math.min(1, Math.max(0, v));
