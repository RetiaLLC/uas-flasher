// Checking a unit through its master: the page's vet.js against a pretend master with a
// register session, and sensors whose pins are modelled: a radio that answers, one without
// its supply, none at all, an open joint, and solder bridges.
import test from "node:test";
import assert from "node:assert/strict";
import { sim, SITE } from "./helpers.mjs";

const { MasterLink } = await import(SITE + "/js/north.js");
const { LineIO } = await import(SITE + "/js/port.js");
const { checkUnit, vetPort, UNIT_STEPS } = await import(SITE + "/js/vet.js");

async function unit({ masterVersion = "0.14.2", ridPins = null, rfPins = null, aProject = "widscan58", bProject = "c5_drone_detector" } = {}) {
  const serial = new sim.PretendSerial();
  const rf = serial.add(new sim.PretendBoard({ name: "rf", kind: "xiao", pins: rfPins, image: await sim.makeImage({ project: aProject, version: "6da55bc" }) }));
  const rid = serial.add(new sim.PretendBoard({ name: "rid", kind: "xiao", pins: ridPins, image: await sim.makeImage({ project: bProject, version: "0.7.4" }) }));
  const master = serial.add(sim.wire(new sim.PretendBoard({ name: "master", kind: "master", image: await sim.makeImage({ project: "uas_detector_master", version: masterVersion }) }), { a: rf, b: rid }));
  master.cardState = "logging";
  serial.choose = async (boards) => boards.find((b) => b.name === "master");
  const io = new LineIO(await serial.requestPort());
  await io.open();
  const link = new MasterLink(io);
  const steps = [];
  const hooks = { step: (key, state, detail) => steps.push([key, state, detail ?? ""]), talkMs: 60, backMs: 5000 };
  const done = async () => { link.close(); await io.close(); for (const b of [master, rf, rid]) b.stop(); };
  return { master, rf, rid, link, hooks, steps, done };
}
const of = (report, key) => report.checks.find((c) => c.key === key);
const last = (steps, key) => steps.filter((s) => s[0] === key).pop();

test("a whole unit passes: both sensors linked, every pin apart, the radio read by hand", async () => {
  const u = await unit();
  const r = await checkUnit({ link: u.link, hooks: u.hooks });
  assert.equal(r.verdict, "PASS", JSON.stringify(r.checks.filter((c) => c.verdict === "fail" || c.verdict === "warn")));
  assert.match(of(r, "b radio").text, /SX1261 V2D 2D02.*0x2A/);
  assert.equal(of(r, "b supply").verdict, "pass");
  assert.equal(r.checks.filter((c) => c.key.startsWith("a rest")).every((c) => c.verdict === "pass"), true);
  assert.equal(r.checks.filter((c) => / bridge /.test(c.key)).length, 7 + 11);
  assert.equal(of(r, "back").verdict, "pass");
  for (const [key] of UNIT_STEPS) assert.equal(last(u.steps, key)[1], "done", key);
  assert.equal(r.ports.every((p) => p.state === "UP"), true);                      // both run their firmware again
  assert.equal(u.rid.pins.en, 0);                                                  // and no pin was left driven
  await u.done();
});

test("a radio without its supply is named as that, not as a bad line", async () => {
  const u = await unit({ ridPins: new sim.PretendPins({ radio: "unpowered" }) });
  const r = await checkUnit({ link: u.link, hooks: u.hooks });
  assert.equal(r.verdict, "FAIL");
  assert.equal(of(r, "subghz").verdict, "fail");                                   // its firmware said so already
  assert.equal(of(r, "b supply").verdict, "fail");
  assert.match(of(r, "b supply").hint, /3V3 pad.*pad 8/);
  assert.match(of(r, "b radio").text, /no power/);
  assert.equal(r.checks.filter((c) => / bridge /.test(c.key) && c.verdict === "fail").length, 0);
  assert.equal(last(u.steps, "pins-b")[1], "fail");
  assert.equal(last(u.steps, "pins-a")[1], "done");
  await u.done();
});

test("no radio on port b: nothing drives BUSY", async () => {
  const u = await unit({ ridPins: new sim.PretendPins({ radio: "none" }) });
  const r = await vetPort({ link: u.link, port: "b", withRadio: true });
  const radio = r.checks.find((c) => c.key === "radio");
  assert.equal(radio.verdict, "fail");
  assert.match(radio.text, /nothing drives BUSY/);
  assert.equal(r.left, "done");
  await u.done();
});

test("an open joint on CS: the radio runs and is not reached", async () => {
  const u = await unit({ ridPins: new sim.PretendPins({ radio: "ok", open: [23] }) });
  const r = await vetPort({ link: u.link, port: "b", withRadio: true });
  assert.equal(r.checks.find((c) => c.key === "supply").verdict, "pass");
  const radio = r.checks.find((c) => c.key === "radio");
  assert.equal(radio.verdict, "fail");
  assert.match(radio.hint, /CS \(pad 14, D4\)/);
  await u.done();
});

test("a solder bridge is found between the two pins it joins, and nowhere else", async () => {
  for (const [pins, port, name, withRadio] of [
    [new sim.PretendPins({ radio: "ok", bridges: [[8, 9]] }), "b", "bridge D9-D8", true],       // CLK to MISO, on the header
    [new sim.PretendPins({ radio: "ok", bridges: [[25, 7]] }), "b", "bridge D2-D3", true],      // RESET to BUSY
    [new sim.PretendPins({ radio: "ok", bridges: [[10, 8]] }), "b", "bridge D10-D8", true],     // MOSI to CLK, neighbours on the module only
    [new sim.PretendPins({ radio: "none", bridges: [[23, 24]] }), "a", "bridge D4-D5", false],  // on the RF sensor's bare header
  ]) {
    const u = await unit(port === "b" ? { ridPins: pins } : { rfPins: pins });
    const r = await vetPort({ link: u.link, port, withRadio });
    const bad = r.checks.filter((c) => c.key.startsWith("bridge") && c.verdict === "fail").map((c) => c.key);
    assert.deepEqual(bad, [name]);
    await u.done();
  }
});

test("a pin of the RF sensor that something holds is a fault", async () => {
  const pins = new sim.PretendPins({ radio: "none" });
  pins._level = ((inner) => (pin, withRadio) => (pin === 24 ? 0 : inner(pin, withRadio)))(pins._level.bind(pins));   // D5 shorted to ground
  const u = await unit({ rfPins: pins });
  const r = await vetPort({ link: u.link, port: "a", withRadio: false });
  assert.deepEqual(r.checks.filter((c) => c.verdict === "fail").map((c) => c.key), ["rest D5"]);
  await u.done();
});

test("a master that cannot check pins still says what it knows, and is not called a pass", async () => {
  const u = await unit({ masterVersion: "0.13.0" });
  const r = await checkUnit({ link: u.link, hooks: u.hooks });
  assert.equal(r.verdict, "CHECK");
  assert.equal(r.pinsChecked, false);
  assert.equal(r.fails, 0);
  assert.match(of(r, "pins-b").text, /0\.14\.2 or later/);
  assert.equal(u.master.log.some((l) => l.startsWith("regs")), false);             // and no sensor was touched
  await u.done();
});

test("the same firmware on both sensors is a fault of port a, said in a person's words", async () => {
  const u = await unit({ aProject: "c5_drone_detector" });
  const r = await checkUnit({ link: u.link, hooks: u.hooks });
  assert.equal(r.verdict, "FAIL");
  assert.equal(of(r, "port a").verdict, "fail");
  assert.match(of(r, "port a").text, /Port A has Remote ID sensor firmware\. It should have RF sensor firmware\./);
  assert.equal(of(r, "port b").verdict, "pass");
  await u.done();
});

test("what the session refuses", async () => {
  const u = await unit();
  assert.equal((await u.link.cmd("flash", { ops: "r60091064" })).key, "regs");                    // no session
  assert.equal((await u.link.cmd("flash", { port: "b", probe: true, regs: true })).ok, true);
  assert.equal((await u.link.cmd("flash", { ops: "r60091064" })).err, "busy");                    // not in its loader yet
  await u.link.wait((r) => r.event === "flash" && r.regs === "ready", 3000);
  assert.equal((await u.link.cmd("flash", { ops: "r600B0000" })).key, "addr");                    // not a pin register
  assert.equal((await u.link.cmd("flash", { ops: "r6009106" })).key, "ops");
  assert.deepEqual((await u.link.cmd("flash", { ops: "r60091064" })).reads.length, 1);
  assert.equal((await u.link.cmd("flash", { cancel: true })).ok, true);
  assert.equal((await u.link.wait((r) => r.event === "flash" && r.state === "done", 3000)).state, "done");
  await u.done();
});
