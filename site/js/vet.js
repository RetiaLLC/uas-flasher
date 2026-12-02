// Checking a unit through its master: what the master says of itself and its
// sensors, and each sensor's pins looked at while it sits in its ROM loader.
//
// The second half is tools/pin_vet.py of the firmware's repository, in a browser. It
// sends what that tool sends (master/README.md, "A register session") and
// judges as that tool judges: the master takes the sensor into its loader and
// keeps it there, and the page reads and writes the registers of the sensor's
// pins through it. Nothing is written to a flash, and the radio is never keyed.

import { refusal } from "./north.js";

const IO_MUX = 0x60090000;       // ESP32-C5: its pin multiplexer and its GPIO block
const GPIO = 0x60091000;
const OUT_SET = GPIO + 0x08, OUT_CLR = GPIO + 0x0c, EN_SET = GPIO + 0x38, EN_CLR = GPIO + 0x3c, IN = GPIO + 0x64;
const FUNC_OUT = GPIO + 0xad4;
const PD = 1 << 7, PU = 1 << 8, IE = 1 << 9, SEL = 1 << 12;
const MUX_MASK = PD | PU | IE | (3 << 10) | (7 << 12);
const MAX_OPS = 24;

// The XIAO ESP32-C5's header, as printed on it, with the chip's pin. D6 and D7 are the link to the master.
export const XIAO = { D0: 1, D1: 0, D2: 25, D3: 7, D4: 23, D5: 24, D8: 8, D9: 9, D10: 10 };
const HEADER_PAIRS = [["D0", "D1"], ["D1", "D2"], ["D2", "D3"], ["D3", "D4"], ["D4", "D5"], ["D10", "D9"], ["D9", "D8"]];
// Port b on the carrier and the SX1262 module beside it: what each pin is to the radio, and whether the page may drive it.
export const SX = {
  D0: ["TXEN", true], D1: ["DIO1", false], D2: ["RESET", true], D3: ["BUSY", false], D4: ["CS", true],
  D5: ["RXEN", true], D8: ["CLK", true], D9: ["MISO", false], D10: ["MOSI", true],
};
const MODULE_PAIRS = [["D5", "D0"], ["D3", "D2"], ["D2", "D9"], ["D9", "D10"], ["D10", "D8"], ["D8", "D4"]];
const REST = { "0,1": "floats", "1,1": "held high", "0,0": "held low", "1,0": "unsteady" };

const hex = (v, n = 8) => (v >>> 0).toString(16).toUpperCase().padStart(n, "0");

export class VetError extends Error {
  constructor(message) { super(message); this.name = "VetError"; }
}

/** A register session with the sensor on one port. */
export class RegSession {
  constructor(link, port) { this.link = link; this.port = port; this.commands = 0; this.open = false; }

  async begin() {
    const from = this.link.records.length;
    const ack = await this.link.cmd("flash", { port: this.port, probe: true, regs: true }, 5000);
    if (!ack || !ack.ok) throw new VetError(`The master refused: ${refusal(ack)}.`);
    this.open = true;
    const until = Date.now() + 25000;
    let at = from;
    while (Date.now() < until) {
      while (at < this.link.records.length) {
        const rec = this.link.records[at++];
        if (rec.event !== "flash") continue;
        if (rec.regs === "ready") return;
        if (rec.state === "failed" || rec.state === "done" || rec.state === "cancelled") {
          this.open = false;
          throw new VetError(`The sensor didn't reach its loader: ${rec.at ?? ""} ${rec.why ?? ""}`.trim());
        }
      }
      if (this.link.lost) throw new VetError("The master disconnected.");
      await this.link.wait((r) => r.event === "flash", 500);
    }
    throw new VetError("The sensor didn't reach its loader in 25 s.");
  }

  /** ops: ["r", addr] or ["w", addr, value, mask, waitUs]. Resolves to what the reads brought. */
  async run(ops) {
    const reads = [];
    for (let at = 0; at < ops.length; at += MAX_OPS) {
      const text = ops.slice(at, at + MAX_OPS)
        .map((o) => (o[0] === "r" ? "r" + hex(o[1]) : "w" + hex(o[1]) + hex(o[2]) + hex(o[3]) + hex(o[4] ?? 0, 4))).join("");
      const ack = await this.link.cmd("flash", { ops: text }, 8000);
      this.commands++;
      if (!ack || !ack.ok) throw new VetError(`The sensor's loader didn't take a command: ${refusal(ack)}.`);
      reads.push(...(ack.reads ?? []));
    }
    return reads;
  }

  /** Ends the session: the sensor restarts into the firmware it has. Resolves to the master's last `flash` record. */
  async end() {
    if (!this.open) return null;
    this.open = false;
    const from = this.link.records.length;
    await this.link.cmd("flash", { cancel: true }, 4000);
    const until = Date.now() + 15000;
    let at = from;
    while (Date.now() < until && !this.link.lost) {
      while (at < this.link.records.length) {
        const rec = this.link.records[at++];
        if (rec.event === "flash" && (rec.state === "done" || rec.state === "failed")) return rec;
      }
      await this.link.wait((r) => r.event === "flash", 500);
    }
    return null;
  }
}

/** The pins as a queue of register writes, sent when something is read. */
class Pads {
  constructor(session) { this.x = session; this.q = []; }
  async flush() { if (this.q.length) { const q = this.q; this.q = []; await this.x.run(q); } }
  input(pin, pull = null) {
    this.q.push(["w", EN_CLR, 1 << pin, 1 << pin]);
    this.q.push(["w", IO_MUX + 4 * pin, IE | SEL | (pull === "up" ? PU : pull === "down" ? PD : 0), MUX_MASK]);
  }
  drive(pin, level) {   // push-pull at the weakest strength
    this.q.push(["w", level ? OUT_SET : OUT_CLR, 1 << pin, 1 << pin]);
    this.q.push(["w", FUNC_OUT + 4 * pin, 256, 0xffffffff]);
    this.q.push(["w", IO_MUX + 4 * pin, IE | SEL, MUX_MASK]);
    this.q.push(["w", EN_SET, 1 << pin, 1 << pin]);
  }
  level(pin, level, waitUs = 0) { this.q.push(["w", level ? OUT_SET : OUT_CLR, 1 << pin, 1 << pin, waitUs]); }
  wait(us) { for (; us > 0; us -= 60000) this.q.push(["w", IN, 0, 0, Math.min(us, 60000)]); }
  async get(pin, settleUs = 300) {
    this.q.push(["w", IN, 0, 0, settleUs], ["r", IN]);
    const q = this.q; this.q = [];
    const got = await this.x.run(q);
    return (got[got.length - 1] >>> pin) & 1;
  }
}

async function restLevels(pads) {
  const out = {};
  for (const [name, pin] of Object.entries(XIAO)) {
    pads.input(pin, "down");
    const low = await pads.get(pin);
    pads.input(pin, "up");
    const high = await pads.get(pin);
    pads.input(pin);
    out[name] = [low, high];
  }
  await pads.flush();
  return out;
}

/** True when the victim follows the driver high against its pull-down and low against its pull-up. */
async function bridged(pads, driver, victim) {
  pads.input(victim, "down");
  pads.drive(driver, 1);
  const high = (await pads.get(victim)) === 1;
  pads.input(victim, "up");
  pads.level(driver, 0);
  const low = (await pads.get(victim)) === 0;
  pads.input(driver);
  pads.input(victim);
  await pads.flush();
  return high && low;
}

/** What MISO and BUSY read against the pull-up while the radio's other lines are held low: the names that read low. */
async function supply(pads, pin) {
  const low = ["TXEN", "RESET", "CS", "RXEN"];
  for (const k of low) pads.drive(pin[k], 0);
  const clamped = [];
  for (const k of ["MISO", "BUSY"]) {
    pads.input(pin[k], "up");
    if ((await pads.get(pin[k], 2000)) === 0) clamped.push(k);
    pads.input(pin[k]);
  }
  for (const k of low) pads.input(pin[k]);
  await pads.flush();
  return clamped;
}

/** Mode 0, most significant bit first, clocked by hand. From `readFrom` on, MISO is read. */
async function spi(pads, pin, out, readFrom) {
  const got = [];
  for (let i = 0; i < out.length; i++) {
    let value = 0;
    for (let bit = 7; bit >= 0; bit--) {
      pads.level(pin.MOSI, (out[i] >> bit) & 1);
      pads.level(pin.CLK, 1, 20);
      if (i >= readFrom) value = (value << 1) | (await pads.get(pin.MISO, 20));
      pads.level(pin.CLK, 0, 20);
    }
    if (i >= readFrom) got.push(value);
  }
  await pads.flush();
  return got;
}

/** The SX1262 asked by hand. It is reset and read; no command that keys it is sent. */
async function radio(pads, pin) {
  const r = {};
  for (const k of ["CS", "CLK", "MOSI", "RESET"]) pads.drive(pin[k], k === "CS" || k === "RESET" ? 1 : 0);
  pads.drive(pin.RXEN, 1);
  pads.input(pin.MISO, "down");
  pads.input(pin.BUSY, "up");
  pads.level(pin.RESET, 0);
  pads.wait(2000);
  r.busyInReset = await pads.get(pin.BUSY);
  pads.level(pin.RESET, 1);
  let busy = 1;
  for (let i = 0; i < 12 && busy; i++) { pads.wait(5000); busy = await pads.get(pin.BUSY); }
  r.busyAfterReset = busy;
  pads.input(pin.BUSY, "down");
  r.busyWithPullDown = await pads.get(pin.BUSY);
  pads.input(pin.BUSY, "up");
  pads.level(pin.CS, 0);
  pads.input(pin.MISO, "up");
  const up = await pads.get(pin.MISO);
  pads.input(pin.MISO, "down");
  const down = await pads.get(pin.MISO);
  r.misoSelected = up === down ? "driven" : "floats";
  r.status = (await spi(pads, pin, [0xc0, 0x00], 1))[0];
  pads.level(pin.CS, 1);
  pads.wait(200);
  pads.level(pin.CS, 0);
  const text = await spi(pads, pin, [0x1d, 0x03, 0x20, 0x00, ...new Array(16).fill(0)], 4);
  pads.level(pin.CS, 1);
  await pads.flush();
  r.raw = text.map((b) => hex(b, 2)).join("");
  r.version = text.filter((b) => b >= 32 && b < 127).map((b) => String.fromCharCode(b)).join("").trim();
  r.answers = r.version.startsWith("SX126");
  for (const k of ["CS", "CLK", "MOSI", "RESET", "RXEN", "MISO", "BUSY"]) pads.input(pin[k]);
  await pads.flush();
  return r;
}

/**
 * Look at the pins of the sensor on one port. `withRadio`: port b, where the SX1262 sits.
 * Resolves to { port, rest, radio, checks: [{ key, verdict: "pass" | "fail" | "warn" | "info", text, hint }], commands, left }.
 */
export async function vetPort({ link, port, withRadio, progress = () => {} }) {
  const session = new RegSession(link, port);
  await session.begin();
  const checks = [];
  const add = (key, verdict, text, hint = null) => checks.push({ key, verdict, text, hint });
  let rest = null, found = null, error = null, end = null;
  try {
    const pads = new Pads(session);
    const pin = Object.fromEntries(Object.entries(SX).map(([d, [role]]) => [role, XIAO[d]]));
    progress("rest levels");
    rest = await restLevels(pads);
    let clamped = [];
    if (withRadio) {
      progress("the radio's supply");
      clamped = await supply(pads, pin);
      progress("the radio");
      found = await radio(pads, pin);
    }
    for (const name of Object.keys(XIAO)) {
      const got = REST[rest[name].join(",")];
      const where = `${name} (GPIO${XIAO[name]})${withRadio ? `, ${SX[name][0]} of the radio` : ""}`;
      if (withRadio) add("rest " + name, "info", `${where} ${got}`);
      else {
        const ok = rest[name][0] === 0 && rest[name][1] === 1;
        add("rest " + name, ok ? "pass" : "fail", `${where} ${got}`,
          ok ? null : "Nothing should be connected to this pin of the RF sensor. Look for a solder bridge to the pin next to it, to GND, or to 3V3.");
      }
    }
    progress("solder bridges");
    const pairs = [...HEADER_PAIRS.map((p) => [...p, "the XIAO's header"]), ...(withRadio ? MODULE_PAIRS.map((p) => [...p, "the radio module's pads"]) : [])];
    const seen = new Set();
    for (const [a, b, where] of pairs) {
      const id = [a, b].sort().join();
      if (seen.has(id)) continue;
      seen.add(id);
      const drivers = [a, b].filter((x) => !withRadio || SX[x][1]);
      if (!drivers.length) { add(`bridge ${a}-${b}`, "info", `${a} and ${b} are both outputs of the radio. Neither is driven, so a bridge between them isn't looked for.`); continue; }
      // Not CS as the driver where the other may drive: with CS low the radio is selected and talks on MISO.
      const d = drivers.find((x) => !withRadio || SX[x][0] !== "CS") ?? drivers[0];
      const v = d === a ? b : a;
      const hold = withRadio && a !== "D4" && b !== "D4";
      if (hold) pads.drive(pin.CS, 1);
      const shorted = await bridged(pads, XIAO[d], XIAO[v]);
      if (hold) { pads.input(pin.CS); await pads.flush(); }
      add(`bridge ${a}-${b}`, shorted ? "fail" : "pass", `${a} and ${b}, next to each other on ${where}: ${shorted ? "BRIDGED" : "apart"}`,
        shorted ? `A solder bridge joins ${a} and ${b}. Look at ${where}, and at the other place where these two lines run side by side.` : null);
    }
    if (withRadio) {
      if (clamped.length === 2) {
        add("supply", "fail", "Held in reset with its other lines low, the radio reads MISO and BUSY low against the pull-up: it has no power.",
          "The radio's 3.3 V doesn't reach it. Look at the XIAO's 3V3 pad on port B and at pad 8 of the radio module, then at the module's ground pads 1, 2, 7, and 15.");
      } else if (clamped.length === 1) {
        add("supply", "warn", `Held in reset with its other lines low, the radio reads ${clamped[0]} low against the pull-up. That is one of the two signs of a radio without power.`);
      } else {
        add("supply", "pass", "Held in reset, the radio keeps BUSY high and leaves MISO alone: it has power.");
      }
      if (found.answers) {
        add("radio", "pass", `The SX1262 answers: "${found.version}", status 0x${hex(found.status, 2)}.`);
      } else {
        let why, hint;
        if (clamped.length === 2) { why = "it has no power, so nothing it says counts"; hint = "Mend its supply first, then run the check again."; }
        else if (found.busyAfterReset && found.busyWithPullDown === 0) { why = "nothing drives BUSY"; hint = "The radio isn't fitted, isn't powered, or its BUSY pad (module pad 9, D3) isn't soldered. Measure 3.3 V on module pad 8."; }
        else if (found.busyAfterReset) { why = "BUSY stays high after the reset"; hint = "The radio doesn't come out of its reset. Look at RESET (module pad 10, D2) and at its supply, pad 8."; }
        else if (found.misoSelected === "floats") { why = "BUSY goes low, but MISO isn't driven when the radio is selected"; hint = "The radio runs but isn't reached. Look at CS (pad 14, D4), CLK (pad 13, D8), and MISO (pad 11, D9)."; }
        else if (/^0+$/.test(found.raw) || /^F+$/.test(found.raw)) { why = `MISO is driven but reads all ${found.raw[0] === "0" ? "zeros" : "ones"}`; hint = "Look at MOSI (pad 12, D10) and CLK (pad 13, D8): the radio is selected and doesn't take the command."; }
        else { why = `it answers something else: ${found.raw}`; hint = "A bridge among MOSI, MISO, and CLK gives this. See the bridge checks."; }
        add("radio", "fail", `The SX1262 doesn't answer: ${why}.`, hint);
      }
    }
  } catch (e) {
    error = e;
  } finally {
    try { end = await session.end(); } catch { /* the master may have gone */ }
  }
  if (error) throw error;
  return { port, rest, radio: found, checks, commands: session.commands, left: end ? end.state : null };
}

const up = (p) => p && p.state === "UP";

/** The first m_status from now on, or null. */
async function status(link, timeoutMs = 4000) {
  const got = link.wait((r) => r.event === "m_status", timeoutMs);
  link.cmd("get", { what: "status" }).catch(() => {});
  return got;
}

export const UNIT_STEPS = [
  ["master", "The master"],
  ["ports", "Both sensors linked"],
  ["talk", "Both sensors reporting"],
  ["radio", "The 868 MHz radio"],
  ["pins-a", "RF sensor: pins"],
  ["pins-b", "Remote ID sensor: pins and radio"],
  ["back", "Both sensors running again"],
];

/**
 * Check a whole unit through its master.
 *   hooks.step(key, "run" | "done" | "warn" | "fail", detail), hooks.log(text)
 * Resolves to { verdict: "PASS" | "FAIL" | "CHECK", checks: [{ step, key, verdict, text, hint }], master, ports }.
 */
export async function checkUnit({ link, hooks = {} }) {
  const step = hooks.step ?? (() => {});
  const log = hooks.log ?? (() => {});
  const checks = [];
  const add = (stepKey, key, verdict, text, hint = null) => { checks.push({ step: stepKey, key, verdict, text, hint }); log(`${verdict.toUpperCase().padEnd(5)} ${key}: ${text}${hint ? "\n      -> " + hint : ""}`); };
  const close = (key) => {
    const mine = checks.filter((c) => c.step === key);
    const worst = mine.some((c) => c.verdict === "fail") ? "fail" : mine.some((c) => c.verdict === "warn") ? "warn" : "done";
    const first = mine.find((c) => c.verdict === "fail") ?? mine.find((c) => c.verdict === "warn") ?? mine[mine.length - 1];
    step(key, worst, first ? first.text : "");
  };

  step("master", "run");
  const hello = await link.get("hello", "m_hello");
  if (!hello) throw new VetError("No master responds on this port.");
  const caps = hello.caps ?? [];
  const ports = Object.fromEntries((hello.ports ?? []).map((p) => [p.port, p]));
  add("master", "master", "info", `Master firmware ${hello.fw_ver}.`);
  const st = await status(link);
  if (!st) add("master", "status", "fail", "The master sent no status.");
  else {
    if (st.battery_mv > 0 && st.battery_mv < 3600) add("master", "battery", "warn", `The battery reads ${(st.battery_mv / 1000).toFixed(2)} V. Under 3.6 V the master won't put a sensor into its loader, so the pin checks can't run.`, "Charge the unit.");
    else if (st.battery_mv > 0) add("master", "battery", "pass", `The battery reads ${(st.battery_mv / 1000).toFixed(2)} V${st.battery_pct != null ? `, ${st.battery_pct} %` : ""}.`);
    const card = st.card && st.card.state;
    if (card) add("master", "card", card === "none" ? "warn" : "info", card === "none" ? "No memory card is in the master." : `Memory card: ${card}.`);
  }
  close("master");

  step("ports", "run");
  const want = { a: "rf", b: "rid" };
  const NAME = { rf: "RF", rid: "Remote ID" };
  for (const letter of ["a", "b"]) {
    const p = ports[letter];
    const L = letter.toUpperCase();
    if (!up(p)) add("ports", "port " + letter, "fail", `Port ${L}: no sensor is linked (${p ? p.state : "missing"}).`,
      "The sensor has no firmware of ours, has no power, or its two link wires aren't connected. If the battery is low, the sensors restart again and again: charge the unit.");
    else if (p.role !== want[letter]) add("ports", "port " + letter, "fail", `Port ${L} has ${NAME[p.role] ?? p.role} sensor firmware. It should have ${NAME[want[letter]]} sensor firmware.`,
      `Flash the ${NAME[want[letter]]} sensor firmware onto this sensor.`);
    else add("ports", "port " + letter, "pass", `Port ${L}: ${NAME[p.role]} sensor, firmware ${p.fw_ver}.`);
    if (up(p) && p.reset === "brownout") add("ports", "reset " + letter, "warn", `The sensor on port ${L} last restarted because its supply dropped.`, "Charge the unit, and check the battery's connection.");
  }
  close("ports");

  step("talk", "run");
  const s1 = st ?? (await status(link));
  await new Promise((r) => setTimeout(r, hooks.talkMs ?? 3000));
  const s2 = await status(link);
  for (const letter of ["a", "b"]) {
    const L = letter.toUpperCase();
    const p1 = ((s1 && s1.ports) || []).find((p) => p.port === letter), p2 = ((s2 && s2.ports) || []).find((p) => p.port === letter);
    if (!p2 || p2.state !== "UP") { add("talk", "talk " + letter, "fail", `Port ${L} isn't UP.`); continue; }
    if (p1 && p2.records != null && p1.records != null) {
      const more = p2.records - p1.records;
      add("talk", "talk " + letter, more > 0 ? "pass" : "fail", more > 0 ? `Port ${L} sent ${more} records while the page watched.` : `Port ${L} sent nothing while the page watched.`);
    } else add("talk", "talk " + letter, "info", `Port ${L} is UP. This master's status doesn't count its records.`);
    if (p2.rx_bad > 0 || p2.loss > 0) add("talk", "link " + letter, "warn", `Port ${L}: ${p2.rx_bad ?? 0} damaged lines and ${p2.loss ?? 0} lost records so far.`, "Look at the two link wires of this sensor.");
    if (p2.fault) add("talk", "fault " + letter, "fail", `Port ${L} reports a fault: ${p2.fault}.`);
  }
  if (s2 && s2.coverage && s2.coverage !== "full") add("talk", "coverage", "fail", `The master says its coverage is ${s2.coverage}${(s2.missing ?? []).length ? ": missing " + s2.missing.join(", ") : ""}.`);
  close("talk");

  step("radio", "run");
  const rid = ports.b;
  if (!up(rid) || rid.role !== "rid") add("radio", "subghz", "info", "Not checked: no Remote ID sensor is on port B.");
  else if ((rid.caps ?? []).includes("subghz")) add("radio", "subghz", "pass", "The Remote ID sensor found its 868 MHz radio when it started.");
  else add("radio", "subghz", "fail", "The Remote ID sensor didn't find its 868 MHz radio when it started.", "Run the pin check below: it says whether the radio has power and which line doesn't reach it.");
  close("radio");

  const canVet = caps.includes("flash_regs");
  for (const letter of ["a", "b"]) {
    const key = "pins-" + letter;
    step(key, "run");
    if (!canVet) { add(key, key, "info", `Master firmware ${hello.fw_ver} can't check a sensor's pins. Master 0.14.2 or later can.`); close(key); continue; }
    if (!up(ports[letter])) { add(key, key, "info", "Not checked: no sensor is linked on this port."); close(key); continue; }
    try {
      const r = await vetPort({ link, port: letter, withRadio: letter === "b", progress: (what) => step(key, "run", what) });
      for (const c of r.checks) add(key, `${letter} ${c.key}`, c.verdict, c.text, c.hint);
      const bad = r.checks.filter((c) => c.verdict === "fail").length;
      add(key, key, bad ? "fail" : "pass", bad ? `${bad} of ${r.checks.length} pin checks failed.` : `All ${r.checks.filter((c) => c.verdict !== "info").length} pin checks passed.`);
    } catch (e) {
      add(key, key, "warn", `The pin check didn't run: ${e && e.message ? e.message : e}`);
    }
    // Summary first, where the step's line is taken from.
    const mine = checks.filter((c) => c.step === key);
    const sum = mine.pop();
    const worst = sum.verdict === "fail" ? "fail" : sum.verdict === "warn" ? "warn" : "done";
    const firstBad = mine.find((c) => c.verdict === "fail");
    step(key, worst, firstBad ? firstBad.text : sum.text);
  }

  step("back", "run");
  let after = null;
  if (canVet) {
    const until = Date.now() + (hooks.backMs ?? 40000);
    while (Date.now() < until) {
      after = await link.get("hello", "m_hello");
      if (after && ["a", "b"].every((l) => !up(ports[l]) || up((after.ports ?? []).find((p) => p.port === l)))) break;
      await new Promise((r) => setTimeout(r, 1000));
    }
    const down = ["a", "b"].filter((l) => up(ports[l]) && !up(((after && after.ports) || []).find((p) => p.port === l)));
    if (down.length) add("back", "back", "fail", `After the pin check, the sensor on port ${down.join(" and ").toUpperCase()} didn't come back.`, "Switch the unit off and on.");
    else add("back", "back", "pass", "Both sensors run their firmware again.");
  } else add("back", "back", "info", "No sensor was taken out of its firmware.");
  close("back");

  const fails = checks.filter((c) => c.verdict === "fail").length, warns = checks.filter((c) => c.verdict === "warn").length;
  return { verdict: fails ? "FAIL" : warns || !canVet ? "CHECK" : "PASS", fails, warns, checks, master: hello.fw_ver, ports: (after ?? hello).ports ?? [], pinsChecked: canVet };
}
