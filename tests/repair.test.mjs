// A sensor that carries the other sensor's firmware, mended through the master:
// the page's north.js against a pretend master that keeps firmware for its
// sensors in its own flash and writes a sensor from it, as the real one does
// (master/README.md of the firmware's repository, "The store").
import test from "node:test";
import assert from "node:assert/strict";
import { sim, sameBytes, recorder, SITE } from "./helpers.mjs";

const { MasterLink, writeFromStore, wrongKinds, ThroughError, ROLE_AT, STORE_STEPS, ONE_SLOT_WARNING } = await import(SITE + "/js/north.js");
const { LineIO } = await import(SITE + "/js/port.js");

const RID = "c5_drone_detector", RF = "widscan58";
const KEPT = { rid: 0x410000, rf: 0x610000 };

/** A unit: what each port's sensor runs, whether the board on a has the radio, and what the master keeps. */
async function unit({ a = [RID, "0.7.4"], b = [RID, "0.7.4"], radioOnA = false, keeps = { rid: "0.7.4", rf: "6da55bc" }, masterVersion = "0.14.3" } = {}) {
  const serial = new sim.PretendSerial();
  const image = ([project, version], seed) => sim.makeImage({ project, version, seed });
  const onA = serial.add(new sim.PretendBoard({ name: "on a", kind: "xiao", image: await image(a, 3), pins: new sim.PretendPins({ radio: radioOnA ? "ok" : "none" }) }));
  const onB = serial.add(new sim.PretendBoard({ name: "on b", kind: "xiao", image: await image(b, 4), pins: new sim.PretendPins({ radio: "ok" }) }));
  const master = new sim.PretendBoard({ name: "master", kind: "master", image: await sim.makeImage({ project: "uas_detector_master", version: masterVersion }) });
  const kept = {};
  for (const [role, version] of Object.entries(keeps)) {
    kept[role] = await sim.makeImage({ project: role === "rid" ? RID : RF, version, size: 96 * 1024, seed: role === "rid" ? 7 : 8 });
    master.flash.set(kept[role], KEPT[role]);
  }
  master._start("boot");          // it reads what it keeps when it starts
  serial.add(sim.wire(master, { a: onA, b: onB }));
  serial.choose = async (boards) => boards.find((x) => x.name === "master");
  const io = new LineIO(await serial.requestPort());
  await io.open();
  const link = new MasterLink(io);
  const done = async () => { link.close(); await io.close(); for (const x of [master, onA, onB]) x.stop(); };
  const ports = async () => Object.fromEntries((await link.get("hello", "m_hello")).ports.map((p) => [p.port, p]));
  return { master, onA, onB, kept, link, done, ports };
}

test("which sensors carry the other sensor's firmware", () => {
  const up = (port, role, more = {}) => ({ port, state: "UP", role, fw_ver: role === "rf" ? "6da55bc" : "0.7.4", caps: role === "rid" ? ["dwell", "download"] : ["focus"], ...more });
  assert.deepEqual(ROLE_AT, { a: "rf", b: "rid" });
  // As a real unit said it on 5 Dec 2026: Remote ID firmware on both, and no radio found by the one on port a.
  assert.deepEqual(wrongKinds([up("a", "rid"), up("b", "rid", { caps: ["dwell", "subghz"] })]),
    [{ port: "a", has: "rid", wants: "rf", version: "0.7.4", radio: false }]);
  assert.deepEqual(wrongKinds([up("a", "rf"), up("b", "rid")]), []);
  // The two swapped: both are wrong.
  assert.deepEqual(wrongKinds([up("a", "rid"), up("b", "rf")]).map((w) => [w.port, w.has, w.wants]), [["a", "rid", "rf"], ["b", "rf", "rid"]]);
  // Remote ID firmware on port a that has found the radio: that is the Remote ID sensor's board, on the wrong port.
  assert.equal(wrongKinds([up("a", "rid", { caps: ["subghz"] }), up("b", "rf")])[0].radio, true);
  // A sensor that is not running says nothing of its kind.
  assert.deepEqual(wrongKinds([{ port: "a", state: "DOWN", role: null }, up("b", "rid")]), []);
  assert.deepEqual(wrongKinds(undefined), []);
});

test("Remote ID firmware on port a: the master writes the RF sensor's from what it keeps", async () => {
  const u = await unit();
  const before = await u.ports();
  assert.deepEqual([before.a.role, before.b.role], ["rid", "rid"]);
  assert.ok(!before.a.caps.includes("subghz") && before.b.caps.includes("subghz"));
  const [w] = wrongKinds(Object.values(before));
  const r = recorder({ "from-store": true });
  const end = await writeFromStore({ link: u.link, port: w.port, role: w.wants, hooks: r.hooks });
  assert.deepEqual([end.state, end.port, end.role, end.from, end.was, end.now, end.version_ok], ["done", "a", "rf", "store", "0.7.4", "6da55bc", true]);
  assert.ok(sameBytes(u.onA.flash.subarray(0x10000, 0x10000 + u.kept.rf.length), u.kept.rf), "the sensor on a holds the image the master keeps for the RF sensor");
  assert.ok(u.master.log.every((l) => !/^set /.test(l)));
  const asked = r.seen.confirms[0];
  assert.deepEqual([asked.kind, asked.role, asked.port, asked.has, asked.was, asked.warning], ["from-store", "rf", "a", "rid", "0.7.4", ONE_SLOT_WARNING]);
  assert.deepEqual(r.seen.steps.filter((s) => s[1] === "done").map((s) => s[0]).slice(-5), STORE_STEPS.map((s) => s[0]));
  const after = await u.ports();
  assert.deepEqual([after.a.role, after.a.fw_ver, after.b.role, after.b.fw_ver], ["rf", "6da55bc", "rid", "0.7.4"]);
  assert.deepEqual(wrongKinds(Object.values(after)), []);
  assert.equal(after.a.store_fw.differs, false);
  await u.done();
});

test("the two swapped: each is written with its own, one after the other", async () => {
  const u = await unit({ a: [RID, "0.7.4"], b: [RF, "6da55bc"] });
  for (const w of wrongKinds(Object.values(await u.ports()))) {
    const end = await writeFromStore({ link: u.link, port: w.port, role: w.wants, hooks: recorder({ "from-store": true }).hooks });
    assert.equal(end.state, "done");
  }
  const after = await u.ports();
  assert.deepEqual([after.a.role, after.b.role], ["rf", "rid"]);
  await u.done();
});

test("nothing reaches a sensor when the person says no, or when the master cannot", async () => {
  let u = await unit();
  const head = u.onA.flash.slice(0x10000, 0x10040);
  await assert.rejects(writeFromStore({ link: u.link, port: "a", role: "rf", hooks: recorder({}).hooks }), (e) => e instanceof ThroughError && e.stopped && !e.begun);
  assert.ok(sameBytes(u.onA.flash.subarray(0x10000, 0x10040), head));
  await u.done();
  // A master that keeps nothing for the RF sensor.
  u = await unit({ keeps: { rid: "0.7.4" } });
  await assert.rejects(writeFromStore({ link: u.link, port: "a", role: "rf", hooks: recorder({ "from-store": true }).hooks }),
    (e) => e instanceof ThroughError && !e.begun && /keeps no firmware for that sensor/.test(e.message));
  await u.done();
  // A master that keeps nothing at all.
  u = await unit({ keeps: {} });
  await assert.rejects(writeFromStore({ link: u.link, port: "a", role: "rf", hooks: recorder({ "from-store": true }).hooks }),
    (e) => e instanceof ThroughError && /keeps no sensor firmware/.test(e.message));
  await u.done();
});

test("the pretend master, as the real one: another version of the right kind is written by itself, once", async () => {
  const u = await unit({ a: [RF, "c9dfff6"], b: [RID, "0.7.0"] });
  const ended = [];
  u.link.onRecord((r) => { if (r && r.event === "flash" && r.state === "done") ended.push([r.port, r.by, r.from, r.now]); });
  for (let i = 0; i < 200 && ended.length < 2; i++) await new Promise((r) => setTimeout(r, 100));
  assert.deepEqual(ended.sort(), [["a", "master", "store", "6da55bc"], ["b", "master", "store", "0.7.4"]]);
  const after = await u.ports();
  assert.deepEqual([after.a.fw_ver, after.b.fw_ver], ["6da55bc", "0.7.4"]);
  await u.done();
});
