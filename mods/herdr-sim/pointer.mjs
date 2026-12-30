// The mod's pointer on an Android screen: touches, wheel scrolling and hover.
// `adb shell input` starts a program on the device per event, which makes a
// drag crawl, and it has no hover at all. This registers one virtual pointing
// device with `adb shell uinput` and keeps writing to it, so an event costs a
// line down an open pipe. The device is a finger while it touches and a
// stylus while it only hovers (in range, not touching), and it is absolute,
// so it lands where the pointer is.
// usage: node pointer.mjs <adb> <serial> <listen port> <width> <height>
//
// The mod connects over TCP and sends lines, in pixels of the upright screen:
//   d <x> <y>            press
//   m <x> <y>            move while pressed
//   u                    release
//   w <x> <y> <dx> <dy>  wheel at x, y: scroll toward what is dx, dy further on
//   h <x> <y>            hover
//   o                    the pointer left
// The device goes when the last client does, a few seconds later.
import net from "node:net";
import { spawn } from "node:child_process";

const [, , adb, serial, listenPort, widthArg, heightArg] = process.argv;
const width = Number(widthArg);
const height = Number(heightArg);
const EXIT_MS = 3000;
// Hover moves pile up faster than the device needs them; the latest one goes out.
const HOVER_MS = 16;
// A wheel turns into a finger drag: down once it has moved this far (less
// would read as a tap), up this long after the last wheel event. The pause
// also means the finger lifts standing still, so the list doesn't fling on
// top of the wheel's own momentum.
const WHEEL_START = 30;
const WHEEL_END_MS = 120;
// The finger stays this far inside the screen's edges.
const EDGE = 4;

const EV_SYN = 0, EV_KEY = 1, EV_ABS = 3;
const ABS_X = 0, ABS_Y = 1, ABS_PRESSURE = 24;
const BTN_TOOL_PEN = 320, BTN_TOOL_FINGER = 325, BTN_TOUCH = 330;
const INPUT_PROP_DIRECT = 1;
// uinput's ioctl numbers for what the device has.
const UI_SET_EVBIT = 100, UI_SET_KEYBIT = 101, UI_SET_ABSBIT = 103, UI_SET_PROPBIT = 110;
const axis = (code, maximum) => ({ code, info: { value: 0, minimum: 0, maximum, fuzz: 0, flat: 0, resolution: 0 } });
const clampX = (x) => Math.min(width - 1, Math.max(0, Math.round(x)));
const clampY = (y) => Math.min(height - 1, Math.max(0, Math.round(y)));

let uinput = null;
// What the device is doing: null, "hover" or "touch".
let state = null;

const send = (command) => uinput?.stdin.write(`${JSON.stringify({ id: 1, ...command })}\n`);

function register() {
  uinput = spawn(adb, ["-s", serial, "shell", "uinput", "-"], { stdio: ["pipe", "ignore", "ignore"] });
  const mine = uinput;
  uinput.stdin.on("error", () => {});
  uinput.on("error", () => { if (uinput === mine) uinput = null; });
  uinput.on("close", () => {
    if (uinput !== mine) return;
    uinput = null;
    state = null;
  });
  send({
    command: "register", name: "Herdr Sim pointer", vid: 0x18d1, pid: 0x4e42, bus: "usb",
    configuration: [
      { type: UI_SET_EVBIT, data: [EV_KEY, EV_ABS] },
      { type: UI_SET_KEYBIT, data: [BTN_TOOL_PEN, BTN_TOOL_FINGER, BTN_TOUCH] },
      { type: UI_SET_ABSBIT, data: [ABS_X, ABS_Y, ABS_PRESSURE] },
      { type: UI_SET_PROPBIT, data: [INPUT_PROP_DIRECT] },
    ],
    abs_info: [axis(ABS_X, width - 1), axis(ABS_Y, height - 1), axis(ABS_PRESSURE, 255)],
  });
  // Android takes a moment to set a new device up, and drops what comes before.
  send({ command: "delay", duration: 700 });
}

function inject(events) {
  if (!uinput) register();
  send({ command: "inject", events: [...events, EV_SYN, 0, 0] });
}

const at = (x, y) => [EV_ABS, ABS_X, clampX(x), EV_ABS, ABS_Y, clampY(y)];

// Takes the stylus out of range. Flutter only hears a hover's moves, not its
// end, so a button would stay lit: the stylus first goes to the screen's
// corner, where nothing is, and leaves from there.
function endHover() {
  if (state !== "hover") return;
  inject(at(0, 0));
  inject([EV_KEY, BTN_TOOL_PEN, 0]);
  state = null;
}

function hover(x, y) {
  if (state === "touch") return;
  inject([...(state === "hover" ? [] : [EV_KEY, BTN_TOOL_PEN, 1, EV_ABS, ABS_PRESSURE, 0]), ...at(x, y)]);
  state = "hover";
}

function press(x, y) {
  endHover();
  if (state === "touch") return move(x, y);
  inject([EV_KEY, BTN_TOOL_FINGER, 1, EV_KEY, BTN_TOUCH, 1, ...at(x, y), EV_ABS, ABS_PRESSURE, 255]);
  state = "touch";
}

function move(x, y) {
  if (state === "touch") inject(at(x, y));
}

function release() {
  if (state !== "touch") return;
  inject([EV_KEY, BTN_TOUCH, 0, EV_KEY, BTN_TOOL_FINGER, 0, EV_ABS, ABS_PRESSURE, 0]);
  state = null;
}

// The wheel gesture in progress: where it started, how far it has gone, and
// whether its finger is down yet.
let wheel = null;
let wheelEnd = null;

function endWheel() {
  clearTimeout(wheelEnd);
  wheelEnd = null;
  if (wheel?.down) release();
  wheel = null;
}

function scroll(x, y, dx, dy) {
  wheel ??= { x, y, dx: 0, dy: 0, down: false };
  wheel.dx += dx;
  wheel.dy += dy;
  // Content moves toward what is further on, so the finger goes the other way.
  const fx = wheel.x - wheel.dx;
  const fy = wheel.y - wheel.dy;
  if (!wheel.down && Math.hypot(wheel.dx, wheel.dy) >= WHEEL_START) {
    press(wheel.x, wheel.y);
    wheel.down = true;
  }
  if (wheel.down) {
    move(fx, fy);
    // Out of screen: let go and start again from where the wheel is.
    if (fx < EDGE || fy < EDGE || fx > width - 1 - EDGE || fy > height - 1 - EDGE) {
      release();
      wheel = null;
    }
  }
  clearTimeout(wheelEnd);
  wheelEnd = setTimeout(endWheel, WHEEL_END_MS);
}

// undefined: no hover waiting; null: the pointer left; else where it is.
let pendingHover;
let hoverTimer = null;

function flushHover() {
  clearTimeout(hoverTimer);
  hoverTimer = null;
  const where = pendingHover;
  pendingHover = undefined;
  if (where === undefined) return;
  if (where === null) return endHover();
  hover(where.x, where.y);
}

function line(text) {
  const [kind, ...rest] = text.trim().split(" ");
  const n = rest.map(Number);
  if (n.some((v) => !Number.isFinite(v))) return;
  if (kind === "h" && n.length === 2) {
    if (wheel) return;
    pendingHover = { x: n[0], y: n[1] };
    hoverTimer ??= setTimeout(flushHover, HOVER_MS);
    return;
  }
  // Everything else happens now, after whatever hover was waiting.
  pendingHover = pendingHover === undefined ? undefined : null;
  flushHover();
  if (kind === "o") endHover();
  else if (kind === "w" && n.length === 4) scroll(...n);
  else if (kind === "d" && n.length === 2) { endWheel(); press(...n); }
  else if (kind === "m" && n.length === 2) move(...n);
  else if (kind === "u") release();
}

function unregister() {
  endWheel();
  release();
  endHover();
  const old = uinput;
  uinput = null;
  if (old) setTimeout(() => old.stdin.end(), 300);
}

let clients = 0;
let exit = null;
const exitSoon = () => {
  exit ??= setTimeout(() => {
    unregister();
    setTimeout(() => process.exit(0), 500);
  }, EXIT_MS);
};

net.createServer((socket) => {
  clients++;
  clearTimeout(exit);
  exit = null;
  let buffered = "";
  socket.on("data", (chunk) => {
    buffered += chunk;
    const lines = buffered.split("\n");
    buffered = lines.pop();
    lines.forEach(line);
  });
  socket.on("error", () => {});
  socket.on("close", () => {
    endWheel();
    release();
    line("o");
    if (--clients === 0) exitSoon();
  });
}).listen(Number(listenPort), "127.0.0.1", () => {
  // Registered ahead of the first event, which would otherwise wait for it.
  register();
  exitSoon();
});
