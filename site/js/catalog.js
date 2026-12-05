// The catalog the build step wrote (scripts/build_catalog.py), and the files it lists.
//
// The page trusts nothing it fetches until it has checked it again here: each
// file's SHA-256 against the catalog, and what each file says of itself against
// the board it is offered for. The build step made the same checks; a file
// that changed on the way does not get written to a board.

import { BOARDS, sameVersion } from "./boards.js";
import { sha256 } from "./bytes.js";
import { CHIP_ESP32C5, readImage, readPartitionTable } from "./image.js";

export async function loadCatalog(url = "catalog.json") {
  const response = await fetch(url, { cache: "no-cache" });
  if (!response.ok) throw new Error(`the catalog could not be fetched (${response.status})`);
  const catalog = await response.json();
  if (catalog.schema !== 1 || !Array.isArray(catalog.releases)) throw new Error("the catalog is not one this page reads");
  return catalog;
}

/** Channels that have been through a validation: flashed without a tick. */
export const VALIDATED = new Set(["recommended", "alpha", "verified", "fallback"]);

/** The release a visitor is offered first: the recommended one, else the first validated one, else the first listed. */
export function firstRelease(catalog) {
  return catalog.releases.find((r) => r.channel === "recommended")
    ?? catalog.releases.find((r) => VALIDATED.has(r.channel) && r.channel !== "fallback")
    ?? catalog.releases[0] ?? null;
}

export class FileError extends Error {}

/** The builds of a release for one role: [[key, build], ...]. Most roles have one; a sensor may have one a board. */
export function buildsOf(release, role) {
  return Object.entries(release ? release.boards : {}).filter(([key, b]) => (b.role ?? key) === role);
}

/** The sensor firmware a master's build can be given to keep, and write its sensors from: [] if the release has none. */
export function storeOf(board) {
  return board && Array.isArray(board.store) ? board.store : [];
}

/**
 * What a master's ports (m_hello.ports) say of the sensors it was given firmware for.
 * Resolves nothing and asks nothing: { said: a line for each kept firmware, all: every sensor runs
 * what the master holds, otherKind: a line if a sensor carries the other sensor's firmware, else null }.
 *
 * The master writes a sensor that runs another version by itself. It does not change a sensor's kind:
 * two sensors that both run one kind's firmware stay that way until a person sees to it.
 */
export function keptState(kept, ports) {
  ports = ports ?? [];
  let there = 0;
  const said = kept.map((k) => {
    const noun = BOARDS[k.role].noun;
    const p = ports.find((x) => x.role === k.role);
    if (!p) return `${noun}: the master doesn't hear one.`;
    const where = `${noun} on port ${String(p.port).toUpperCase()}`;
    if (p.state !== "UP") return `${where}: not running at the moment. The master may be writing it.`;
    const same = p.store_fw && typeof p.store_fw.differs === "boolean" ? !p.store_fw.differs : sameVersion(p.fw_ver, k.version) || sameVersion(p.git, k.version);
    if (same) { there++; return `${where}: runs ${p.fw_ver ?? k.version}, the firmware the master holds.`; }
    return `${where}: runs ${p.fw_ver ?? "another version"}. The master holds ${k.version} for it.`;
  });
  const missing = kept.filter((k) => !ports.some((x) => x.role === k.role));
  const up = ports.filter((x) => x.state === "UP" && x.role);
  const twice = up.find((x) => up.some((y) => y !== x && y.role === x.role));
  const otherKind = missing.length && twice
    ? `Both sensors run ${BOARDS[twice.role].noun} firmware, so one of them carries the wrong firmware. The master doesn't change a sensor's kind by itself: that sensor needs ${BOARDS[missing[0].role].noun} firmware through its own USB-C port.`
    : null;
  return { said, all: there === kept.length, otherKind };
}

/**
 * Fetches one board's files of a release and checks them.
 * Resolves to { board, parts: [{ kind, offset, data, file }] }.
 *
 * With `store`, a master's files come with the sensor firmware it keeps in its
 * own flash (kinds "store-rid" and "store-rf"), each at the start of the
 * partition the master's own table has for it. They stand before the
 * application, which is written last: a master that starts has all of it.
 */
export async function fetchBoard(release, key, onProgress = () => {}, base = "", { store = false } = {}) {
  const board = release.boards[key];
  if (!board) throw new FileError(`this release has no files for ${key}`);
  const role = board.role ?? key;
  const kept = store ? storeOf(board) : [];
  if (store && (role !== "master" || !kept.length)) throw new FileError(`this release has no sensor firmware for the ${key} to keep`);
  const total = [...board.parts, ...kept].reduce((n, p) => n + p.size, 0);
  let done = 0;
  const bring = async (p) => {
    const response = await fetch(base + p.file);
    if (!response.ok) throw new FileError(`${p.file} could not be fetched (${response.status})`);
    const data = new Uint8Array(await response.arrayBuffer());
    if (data.length !== p.size) throw new FileError(`${p.file} is ${data.length} bytes and the catalog says ${p.size}`);
    if ((await sha256(data)) !== p.sha256) throw new FileError(`${p.file} does not match its SHA-256 in the catalog`);
    return data;
  };
  const parts = [];
  for (const p of board.parts) {
    const data = await bring(p);
    check(role, board, p, data);
    done += data.length;
    onProgress(done, total);
    parts.push({ kind: p.kind, offset: p.offset, data, file: p.file });
  }
  if (kept.length) {
    const table = readPartitionTable(parts.find((p) => p.kind === "partition-table").data);
    const held = [];
    for (const p of kept) {
      const data = await bring(p);
      checkKept(p, data, table);
      done += data.length;
      onProgress(done, total);
      held.push({ kind: p.kind, offset: p.offset, data, file: p.file });
    }
    parts.splice(parts.findIndex((p) => p.kind === "app"), 0, ...held);
  }
  return { board, parts };
}

/** The partition of a master's flash that keeps each sensor's firmware (master/partitions.csv of the firmware's repository). */
const KEPT_IN = { rid: "fw_rid", rf: "fw_rf" };

/** A sensor's firmware for the master to keep: that sensor's application, whole, where this master's own table has room for it. */
function checkKept(part, data, table) {
  const label = KEPT_IN[part.role];
  if (!label || part.kind !== `store-${part.role}`) throw new FileError(`${part.file} is listed for a sensor this page does not know`);
  const image = readImage(data);
  if (image.problems.length) throw new FileError(`${part.file}: ${image.problems[0]}`);
  if (image.kind !== "app") throw new FileError(`${part.file} is a ${image.kind}, and the master keeps a sensor's application`);
  if (image.chipId !== CHIP_ESP32C5) throw new FileError(`${part.file} is for another chip`);
  if (image.project !== BOARDS[part.role].project) throw new FileError(`${part.file} names itself ${image.project}, which is not the ${BOARDS[part.role].name}'s firmware`);
  const slot = table.entries.find((e) => e.label === label && e.type === 1);
  if (!slot) throw new FileError(`this master's partition table has no place for ${part.file}`);
  if (slot.offset !== part.offset) throw new FileError(`${part.file} is listed for another place than the master's partition table gives it`);
  if (data.length > slot.size) throw new FileError(`${part.file} does not fit the master's partition for it`);
}

/** What the file says of itself has to fit the board it is offered for. */
function check(role, board, part, data) {
  if (part.kind === "partition-table") {
    const table = readPartitionTable(data);
    if (!table || !table.app) throw new FileError(`${part.file} is not a partition table with an application`);
    if (table.app.offset !== board.app_slot.offset) throw new FileError(`${part.file} puts the application elsewhere than the catalog does`);
    return;
  }
  const image = readImage(data);
  if (image.problems.length) throw new FileError(`${part.file}: ${image.problems[0]}`);
  if (image.kind !== part.kind) throw new FileError(`${part.file} is a ${image.kind}, and the catalog lists it as the ${part.kind}`);
  if (image.chipId !== CHIP_ESP32C5) throw new FileError(`${part.file} is for another chip`);
  if (part.kind === "app") {
    if (image.project !== BOARDS[role].project) throw new FileError(`${part.file} names itself ${image.project}, which is not the ${BOARDS[role].name}'s firmware`);
    if (data.length > board.app_slot.size) throw new FileError(`${part.file} does not fit its partition`);
  }
}
