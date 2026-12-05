// A master given its sensors' firmware to keep: the page's own fetchBoard and
// flashDirect, with the files of the catalog's release that has such firmware,
// against a pretend master.
import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { esptool, sim, catalog, sameBytes, recorder, SITE } from "./helpers.mjs";

const { flashDirect } = await import(SITE + "/js/direct.js");
const { fetchBoard, storeOf, keptState, FileError } = await import(SITE + "/js/catalog.js");
const { readPartitionTable } = await import(SITE + "/js/image.js");

const all = catalog().releases;
const release = all.find((r) => Object.values(r.boards).some((b) => storeOf(b).length));
const plain = all.find((r) => r.boards.master && !storeOf(r.boards.master).length);
const skip = release ? false : "no release in the catalog has sensor firmware for a master to keep";

// The page fetches from its own site: here the same paths are read from disk. `spoil` changes a file on its way.
function serve(spoil = () => {}) {
  const real = globalThis.fetch;
  globalThis.fetch = async (path) => {
    const at = join(SITE, String(path));
    if (!existsSync(at)) return { ok: false, status: 404 };
    const data = new Uint8Array(readFileSync(at));
    spoil(String(path), data);
    return { ok: true, status: 200, arrayBuffer: async () => data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength) };
  };
  return () => { globalThis.fetch = real; };
}
const copy = (x) => JSON.parse(JSON.stringify(x));
const refused = async (rel, words, spoil) => {
  const done = serve(spoil);
  try {
    await assert.rejects(fetchBoard(rel, "master", () => {}, "", { store: true }), (e) => e instanceof FileError && e.message.includes(words), words);
  } finally {
    done();
  }
};

test("a master's files come with the sensor firmware it keeps, before the application", { skip }, async () => {
  const done = serve();
  try {
    const without = await fetchBoard(release, "master");
    assert.deepEqual(without.parts.map((p) => p.kind), ["bootloader", "partition-table", "app"], "nothing more unless it is asked for");
    const kept = storeOf(release.boards.master);
    const seen = [];
    const { parts } = await fetchBoard(release, "master", (got, total) => seen.push([got, total]), "", { store: true });
    assert.deepEqual(parts.map((p) => p.kind), ["bootloader", "partition-table", ...kept.map((k) => k.kind), "app"]);
    assert.equal(parts[parts.length - 1].kind, "app", "the application is written last");
    const table = readPartitionTable(parts[1].data);
    for (const k of kept) {
      const part = parts.find((p) => p.kind === k.kind);
      const slot = table.entries.find((e) => e.label === `fw_${k.role}`);
      assert.equal(part.offset, slot.offset, `${k.kind} goes to the start of the master's own ${slot.label} partition`);
      assert.ok(part.data.length <= slot.size);
      assert.equal(part.data.length, k.size);
    }
    const total = [...release.boards.master.parts, ...kept].reduce((n, p) => n + p.size, 0);
    assert.deepEqual(seen[seen.length - 1], [total, total], "the progress counts every file");
  } finally {
    done();
  }
});

test("sensor firmware that is not what the catalog says, or not where the master has room, is not written", { skip }, async () => {
  const kept = storeOf(release.boards.master);
  const first = kept[0].file;
  await refused(release, "does not match its SHA-256", (path, data) => { if (path === first) data[data.length - 1] ^= 1; });
  let rel = copy(release);
  storeOf(rel.boards.master)[0].offset += 0x1000;
  await refused(rel, "another place");
  rel = copy(release);
  storeOf(rel.boards.master)[0].role = "nobody";
  await refused(rel, "a sensor this page does not know");
  if (kept.length > 1) {
    // One sensor's firmware listed as the other's: the image names its own project.
    rel = copy(release);
    const [a, b] = storeOf(rel.boards.master);
    for (const key of ["file", "size", "sha256"]) [a[key], b[key]] = [b[key], a[key]];
    await refused(rel, "names itself");
  }
  // The master's own application is not a sensor's.
  rel = copy(release);
  const app = rel.boards.master.parts.find((p) => p.kind === "app");
  Object.assign(storeOf(rel.boards.master)[0], { file: app.file, size: app.size, sha256: app.sha256 });
  await refused(rel, "names itself uas_detector_master");
  if (plain) await refused(plain, "no sensor firmware");
});

test("the master with its sensors' firmware: every file where it belongs, the settings left alone", { skip }, async () => {
  const done = serve();
  let fetched;
  try {
    fetched = await fetchBoard(release, "master", () => {}, "", { store: true });
  } finally {
    done();
  }
  const { board: entry, parts } = fetched;
  const holds = (board) => {
    for (const p of parts) {
      assert.ok(sameBytes(board.flash.subarray(p.offset, p.offset + p.data.length), p.data), `${p.kind} at 0x${p.offset.toString(16)} is in the flash`);
    }
  };
  for (const wipe of [false, true]) {
    const serial = new sim.PretendSerial();
    const board = serial.add(new sim.PretendBoard({ kind: "master", image: await sim.makeImage({ project: "uas_detector_master", version: "0.12.0" }) }));
    board.flash.fill(0x5a, 0x9000, 0xf000);                       // settings that an update must not touch
    const r = recorder();
    const out = await flashDirect({ serial, esptool, port: await serial.requestPort(), role: "master", board: entry, parts, wipe, hooks: r.hooks });
    holds(board);
    assert.equal(out.now.version, entry.version);
    assert.equal(out.settled, true);
    assert.ok(board.flash.subarray(0x9000, 0xf000).every((b) => b === (wipe ? 0xff : 0x5a)), wipe ? "the settings partition is blank" : "the settings partition was left alone");
    // Nothing else was touched: between the application's partition and the first kept image, and behind the last.
    const last = parts.reduce((n, p) => Math.max(n, p.offset + p.data.length), 0);
    assert.ok(board.flash.subarray(last + 0x1000, last + 0x11000).every((b) => b === 0xff), "the flash behind the last file is as it was");
    const write = r.seen.steps.find((s) => s[0] === "write" && s[1] === "done");
    assert.match(write[2], new RegExp(`^${parts.length} files`));
    await out.io.close();
    board.stop();
  }
});

test("what the master's ports say of the sensors it holds firmware for", () => {
  const kept = [{ role: "rid", version: "0.7.4" }, { role: "rf", version: "6da55bc" }];
  const rid = (port, more = {}) => ({ port, state: "UP", role: "rid", fw_ver: "0.7.4", git: "90732bb", store_fw: { file: "store/rid", version: "0.7.4", differs: false }, ...more });
  const rf = (port, more = {}) => ({ port, state: "UP", role: "rf", fw_ver: "6da55bc", git: "6da55bc", store_fw: { file: "store/rf", version: "6da55bc", differs: false }, ...more });
  // As a real unit said it on 5 Dec 2026, before and after its port a was given the RF sensor's firmware.
  const both = keptState(kept, [rid("a"), rid("b")]);
  assert.equal(both.all, false);
  assert.match(both.said[1], /^RF sensor: the master doesn't hear one/);
  assert.match(both.otherKind, /Both sensors run Remote ID sensor firmware.*needs RF sensor firmware/);
  const whole = keptState(kept, [rf("a"), rid("b")]);
  assert.deepEqual([whole.all, whole.otherKind], [true, null]);
  assert.deepEqual(whole.said, ["Remote ID sensor on port B: runs 0.7.4, the firmware the master holds.", "RF sensor on port A: runs 6da55bc, the firmware the master holds."]);
  // The master's own word on whether a version differs counts before the page's comparison.
  const older = keptState(kept, [rf("a"), rid("b", { fw_ver: "0.7.3", store_fw: { version: "0.7.4", differs: true } })]);
  assert.equal(older.all, false);
  assert.equal(older.otherKind, null);
  assert.match(older.said[0], /runs 0\.7\.3\. The master holds 0\.7\.4 for it/);
  // A master that says nothing of what it holds: the versions are compared, by name or by commit.
  assert.equal(keptState(kept, [rf("a", { store_fw: undefined }), rid("b", { store_fw: undefined })]).all, true);
  assert.equal(keptState(kept, [rf("a", { store_fw: undefined, fw_ver: "1.0", git: "6da55bc" }), rid("b")]).all, true);
  // A sensor that is being written is DOWN, and one port alone is not two sensors of one kind.
  const writing = keptState(kept, [{ port: "a", state: "DOWN", role: "rf", fw_ver: null }, rid("b")]);
  assert.match(writing.said[1], /not running at the moment/);
  assert.equal(keptState(kept, [rid("b"), { port: "a", state: "DOWN", role: null }]).otherKind, null);
  assert.equal(keptState(kept, undefined).all, false);
});
