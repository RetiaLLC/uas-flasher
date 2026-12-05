// The master's northbound stream on USB: records in, commands out, one JSON
// object a line. And on top of it: flashing a sensor through the master.
//
// The second half is tools/flash_sensor.py of the firmware's repository, in a browser. It
// sends what that tool sends, in that order, and says what that tool says
// (master/README.md, "Flashing a sensor through the master"; issue 73). The
// master does the work: it keeps the image in its RAM, takes the sensor into
// its ROM loader, writes, compares and restarts it.

import { base64, crc32, hex8, md5 } from "./bytes.js";

export const ONE_SLOT_WARNING =
  "This replaces the sensor's only firmware. If the sensor loses power during the update, or the new firmware " +
  "doesn't connect to the master, you can recover it only through the sensor's own USB-C port.";

export const LEFT = {
  unchanged: "The sensor still runs its previous firmware.",
  loader: "The sensor is in its loader. Flash it again from this page, through its own USB-C port, or turn the unit off and on.",
  silent: "The sensor doesn't respond. Flash it through its own USB-C port, or turn the unit off and on.",
};

export const THROUGH_STEPS = [
  ["hand", "Send the firmware to the master"],
  ["loader", "Start the sensor's loader"],
  ["write", "Write and verify"],
  ["restart", "Restart the sensor"],
  ["hello", "Confirm the new version"],
];

/** For a write from the firmware the master keeps: one step more, at the start. */
export const STORE_STEPS = [["read", "Read the firmware the master keeps"], ...THROUGH_STEPS.slice(1)];

/** The kind of sensor each port of a unit has: the RF sensor on a, the Remote ID sensor on b. */
export const ROLE_AT = { a: "rf", b: "rid" };

/**
 * The sensors in a master's hello (its `ports`) that carry the other sensor's firmware:
 * [{ port, has, wants, version, radio }]. Units come that way: both sensors are the same board,
 * and one firmware may have been put on both, or the two swapped.
 *
 * `radio` is true where Remote ID firmware has found its 868 MHz radio: that board is the Remote ID
 * sensor, whatever port it is on, and the RF sensor's firmware is not for it.
 */
export function wrongKinds(ports) {
  return (ports ?? [])
    .filter((p) => p.state === "UP" && (p.role === "rf" || p.role === "rid") && ROLE_AT[p.port] && p.role !== ROLE_AT[p.port])
    .map((p) => ({ port: p.port, has: p.role, wants: ROLE_AT[p.port], version: p.fw_ver ?? null, radio: p.role === "rid" && (p.caps ?? []).includes("subghz") }));
}

const REFUSALS = {
  "unsupported store": "this master keeps no sensor firmware",
  "not_found store": "the master keeps no firmware for that sensor",
  "busy store": "the master is still reading the firmware it keeps: try again in a moment",
  "bad_arg force": "the master needs the port and the kind of sensor both",
  "bad_arg port": "the master knows no such port",
  "busy loader": "a sensor waits in its loader: that one first",
  "unsupported flash": "this master cannot flash a sensor",
  "unsupported ram": "this master has no external RAM to hold an image in",
  "unsupported download": "that sensor's firmware has no boot download command",
  "unsupported client": "this master does not take an image from this kind of client",
  "busy flash": "another flash stands, or a sensor waits in its loader on the other port",
  "busy port": "that port's sensor is not UP",
  "busy pairing": "a phone is being paired: try again when that is over",
  "busy calibrate": "a calibration runs: try again when it has ended",
  "busy seek": "a signal is being followed: stop that first",
  "busy battery": "the cell is too low: charge the unit first",
  "busy erased": "the old firmware is already erased: the master sees the write through",
  "not_found role": "no sensor of that kind is linked",
  "bad_arg role": "the sensor on that port is of the other kind",
  "bad_arg project": "the image's project is not that sensor's",
  "bad_arg chip": "the image is for another chip",
  "bad_arg image": "the file is not an application image",
  "bad_arg crc32": "the image did not arrive whole",
  "range size": "the image does not fit that sensor's application slot",
  "range offset": "that is not where an application of this sensor lies",
};

export function refusal(ack) {
  if (!ack) return "the master did not answer";
  return REFUSALS[`${ack.err} ${ack.key ?? ""}`.trim()] ?? `${ack.err ?? "refused"} ${ack.key ?? ""}`.trim();
}

/** The master's stream on an open LineIO. */
export class MasterLink {
  constructor(io) {
    this.io = io;
    this.records = [];
    this.nextId = (Date.now() % 100000) * 100;
    this.listeners = new Set();
    this.stop = io.onLine((line) => {
      if (line === null) { for (const fn of [...this.listeners]) fn(null); return; }
      let rec;
      try { rec = JSON.parse(line); } catch { return; }
      if (!rec || typeof rec !== "object" || Array.isArray(rec)) return;
      this.records.push(rec);
      if (this.records.length > 4000) this.records.splice(0, 1000);
      for (const fn of [...this.listeners]) fn(rec);
    });
  }

  get lost() { return this.io.lost; }

  onRecord(fn) {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  /** The first record from now on that pick() accepts, or null after the time or when the port ends. */
  wait(pick, timeoutMs) {
    return new Promise((resolve) => {
      let stop = () => {};
      const timer = setTimeout(() => { stop(); resolve(null); }, timeoutMs);
      stop = this.onRecord((rec) => {
        if (rec === null || pick(rec)) { clearTimeout(timer); stop(); resolve(rec); }
      });
    });
  }

  /** Sends a command and resolves to its ack, or null. */
  async cmd(name, members = {}, timeoutMs = 3000) {
    const id = ++this.nextId;
    const answer = this.wait((r) => r.event === "ack" && r.id === id, timeoutMs);
    try {
      await this.io.write(JSON.stringify({ ...members, cmd: name, id }));
    } catch {
      return null;
    }
    return answer;
  }

  /** The record a `get` brings. The master sends it before its ack. */
  async get(what, event) {
    const from = this.records.length;
    const ack = await this.cmd("get", { what });
    if (!ack) return null;
    for (let i = this.records.length - 1; i >= from; i--) {
      if (this.records[i].event === event) return this.records[i];
    }
    return this.wait((r) => r.event === event, 500);
  }

  close() { this.stop(); }
}

function withDefaults(hooks = {}) {
  return {
    log: hooks.log ?? (() => {}),
    step: hooks.step ?? (() => {}),
    progress: hooks.progress ?? (() => {}),
    confirm: hooks.confirm ?? (async () => false),
  };
}

export class ThroughError extends Error {
  constructor(message, { left = "unchanged", at = null, begun = false, stopped = false } = {}) {
    super(message);
    this.name = "ThroughError";
    this.left = left;
    this.at = at;
    this.begun = begun;       // false: nothing reached the sensor
    this.stopped = stopped;   // the person said stop: nothing went wrong
  }
}

/** Which port a sensor image goes to, from the master's hello and the flash that stands. */
export function choosePort(hello, standing, role, asked) {
  const ports = Object.fromEntries((hello.ports ?? []).map((p) => [p.port, p]));
  const held = standing && standing.left === "loader" ? standing.port : null;
  const matches = Object.keys(ports).filter((n) => ports[n].role === role && ports[n].state === "UP");
  let port = asked ?? matches[0] ?? null;
  if (held) {
    if (standing.role && standing.role !== role) {
      return { error: `The ${standing.role} sensor waits in its ROM loader on port ${held}. Flash that one first: this image is for the ${role} sensor.` };
    }
    if (!standing.role && asked !== held) {
      return { ask: held, error: `A sensor waits in its ROM loader on port ${held}, and the master does not know which one it is. If it is the ${role} sensor, choose port ${held}. The wrong image there would be written all the same.` };
    }
    port = held;
  }
  if (!port) return { error: `No ${role} sensor is UP on this master. A sensor that runs the other sensor's firmware can be written with the button on its card, when the master keeps sensor firmware. To put this firmware on another sensor (a new one, or a sensor that runs other firmware), flash it through the sensor's own USB-C port.` };
  return { port, held: port === held, now: ports[port] ?? null };
}

/**
 * Flash a sensor through the master.
 *
 *   link     a MasterLink
 *   role     "rid" | "rf"
 *   image    the sensor's application, as bytes
 *   version  what the image calls itself
 *   port     "a" | "b", only where the role does not decide it
 *   hooks    log, step(key, state, detail), progress(done, total, phase), confirm({...}) -> bool
 *   signal   an AbortSignal: before `go` it cancels; after it the master finishes alone
 *
 * Resolves to the `flash` record the master ended with (state `done`). Rejects with a ThroughError.
 */
export async function flashThroughMaster({ link, role, image, version, port: asked = null, hooks, signal = null, boardId = null, boardLabel = null }) {
  const H = withDefaults(hooks);
  const hello = await link.get("hello", "m_hello");
  if (!hello) throw new ThroughError("No master responds on this port.");
  if (!(hello.caps ?? []).includes("flash")) {
    throw new ThroughError(`Master firmware ${hello.fw_ver} cannot flash a sensor.`);
  }
  const standing = ((await link.cmd("get", { what: "flash" })) ?? {}).flash ?? {};
  const chosen = choosePort(hello, standing, role, asked);
  if (chosen.error) throw new ThroughError(chosen.error);
  const port = chosen.port;
  const named = chosen.held ? null : (chosen.now ?? {}).board ?? null;
  if (boardId && named !== boardId) {
    // The sensor names no board (or another one): the person says which board it is.
    const sure = await H.confirm({ kind: "board-id", named, wanted: boardId, label: boardLabel ?? boardId, port });
    if (!sure) throw new ThroughError("Nothing was sent.", { stopped: true });
  }
  const go = await H.confirm({
    kind: "through-master", role, port, held: chosen.held,
    was: chosen.held ? null : chosen.now && chosen.now.fw_ver, now: version, size: image.length, warning: ONE_SLOT_WARNING,
  });
  if (!go) throw new ThroughError("Nothing was sent.", { stopped: true });

  // Hand the image over. Until `go` the sensor is not touched.
  H.step("hand", "run");
  const begin = { role, port, size: image.length, crc32: hex8(crc32(image)), md5: md5(image) };
  let ack = await link.cmd("flash", begin);
  if (ack && !ack.ok && ack.key === "flash" && (standing.state === "receiving" || standing.state === "ready")) {
    await link.cmd("flash", { cancel: true });   // an image of ours that an earlier visit left unfinished
    ack = await link.cmd("flash", begin);
  }
  if (!ack || !ack.ok) throw new ThroughError(`The master refused: ${refusal(ack)}.`);
  const piece = ack.piece;
  if (!(piece > 0)) throw new ThroughError("The master didn't give a piece size.");
  let off = 0;
  while (off < image.length) {
    if (signal && signal.aborted) {
      await link.cmd("flash", { cancel: true });
      throw new ThroughError("Cancelled. Nothing was written to the sensor.");
    }
    ack = null;
    for (let i = 0; i < 3 && !ack; i++) {
      ack = await link.cmd("flash", { off, data: base64(image.subarray(off, off + piece)) });
    }
    if (!ack) throw new ThroughError(`The master stopped responding at byte ${off}. Nothing was written to the sensor.`);
    if (ack.ok) off = ack.got;
    else if (ack.key === "off" && "want" in ack) off = ack.want;   // an ack of ours was lost: go on where the master is
    else throw new ThroughError(`The master refused the image: ${refusal(ack)}. Nothing was written to the sensor.`);
    H.progress(off, image.length, "hand");
  }
  H.step("hand", "done", `${Math.ceil(image.length / piece)} pieces`);

  const from = link.records.length;
  ack = await link.cmd("flash", { go: true });
  if (!ack || !ack.ok) {
    await link.cmd("flash", { cancel: true });
    throw new ThroughError(`The master refused to begin: ${refusal(ack)}. Nothing was written to the sensor.`);
  }

  return follow(link, from, H, Date.now() + 120000 + (image.length / 1e6) * 240000);
}

/**
 * Follows a flash by the master's own account of it, from record `from` of the link on.
 * Resolves to the `flash` record it ended with (state `done`). Rejects with a ThroughError.
 */
async function follow(link, from, H, until, { first = null } = {}) {
  const stepOf = { receiving: first, ready: first, loader: "loader", erasing: "write", writing: "write", verifying: "write", restarting: "restart" };
  const order = [...(first ? [first] : []), "loader", "write", "restart", "hello"];
  let current = null;
  const show = (rec) => {
    const step = stepOf[rec.state];
    if (!step) return;
    if (step !== current) {
      for (const s of order.slice(0, order.indexOf(step))) H.step(s, "done");
      H.step(step, "run");
      current = step;
    }
    if (rec.state === "writing") H.progress(rec.pct ?? 0, 100, "write" + ((rec.try ?? 1) > 1 ? `, try ${rec.try}` : ""));
    if (rec.state === "restarting") { H.step("restart", "done"); H.step("hello", "run"); current = "hello"; }
  };
  let at = from;
  for (;;) {
    while (at < link.records.length) {
      const rec = link.records[at++];
      if (rec.event !== "flash") continue;
      if (rec.state === "done") {
        for (const s of order) H.step(s, "done");
        return rec;
      }
      if (rec.state === "failed" || rec.state === "cancelled") {
        throw new ThroughError(`${rec.state} at ${rec.at ?? "-"}: ${rec.why ?? ""}`.trim(), { left: rec.left ?? "unchanged", at: rec.at, begun: true });
      }
      show(rec);
    }
    if (link.lost) {
      throw new ThroughError("The master disconnected. It finishes the update on its own. Reconnect it and check the sensor's version.", { left: "unknown", begun: true });
    }
    if (Date.now() > until) {
      throw new ThroughError("The master didn't report the end of the update.", { left: "unknown", begun: true });
    }
    await link.wait((r) => r.event === "flash", 500);
  }
}

/**
 * Have the master write a sensor from the firmware it keeps in its own flash.
 *
 *   link   a MasterLink
 *   port   "a" | "b": the sensor
 *   role   "rid" | "rf": the kind of firmware it gets
 *   hooks  log, step(key, state, detail), progress(done, total, phase), confirm({...}) -> bool
 *
 * A sensor that runs the other kind's firmware is written all the same: the master is told so (`force`),
 * which is its own way for a unit where the port says which sensor a board is. The master does the work
 * and finishes alone if the page goes away.
 *
 * Resolves to the `flash` record the master ended with (state `done`). Rejects with a ThroughError.
 */
export async function writeFromStore({ link, port, role, hooks }) {
  const H = withDefaults(hooks);
  const hello = await link.get("hello", "m_hello");
  if (!hello) throw new ThroughError("No master responds on this port.");
  if (!(hello.caps ?? []).includes("flash_store")) {
    throw new ThroughError(`Master firmware ${hello.fw_ver} keeps no sensor firmware to write from.`);
  }
  const now = (hello.ports ?? []).find((p) => p.port === port);
  if (!now || now.state !== "UP") throw new ThroughError(`No sensor is running on port ${String(port).toUpperCase()}.`);
  const go = await H.confirm({ kind: "from-store", role, port, has: now.role ?? null, was: now.fw_ver ?? null, warning: ONE_SLOT_WARNING });
  if (!go) throw new ThroughError("Nothing was sent.", { stopped: true });
  H.step("read", "run");
  const from = link.records.length;
  const ack = await link.cmd("flash", { port, role, from: "store", ...(now.role !== role ? { force: true } : {}) }, 5000);
  if (!ack || !ack.ok) throw new ThroughError(`The master refused: ${refusal(ack)}. Nothing was written to the sensor.`);
  return follow(link, from, H, Date.now() + 240000, { first: "read" });
}

/** Enter a sensor's loader, read the chip, leave. Nothing is written. Resolves to the master's `flash` record. */
export async function probeThroughMaster({ link, port }) {
  const from = link.records.length;
  const ack = await link.cmd("flash", { port, probe: true });
  if (!ack || !ack.ok) throw new ThroughError(`The master refused: ${refusal(ack)}.`);
  const until = Date.now() + 60000;
  let at = from;
  while (Date.now() < until) {
    while (at < link.records.length) {
      const rec = link.records[at++];
      if (rec.event === "flash" && (rec.state === "done" || rec.state === "failed" || rec.state === "cancelled")) return rec;
    }
    await link.wait((r) => r.event === "flash", 500);
  }
  throw new ThroughError("The master sent no end of the probe.", { left: "unknown", begun: true });
}
