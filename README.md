# UAS Detector firmware page

The page at **https://retiallc.github.io/uas-flasher/** flashes the three boards of a UAS detector unit from a browser, over USB, with Web Serial. It is made in the manner of scriptkitty.sh.

> **State, 16 Nov 2026: one real master flashed, from a terminal and from Chrome.** The page's own code took a new master board from its maker's firmware to master 0.11.0 and updated it again, from a terminal with `tools/board_run.mjs`. The maintainer then flashed the same board from Chrome on the live page, which ended with DONE; the master's hello was read afterwards and named 0.11.0. No sensor has met the page yet.

Add `?demo` to the address to try the page with pretend boards and nothing plugged in.

## Three ways in

| | Cable in | How |
| --- | --- | --- |
| The master | The master's USB-C | The page asks the running master to restart into its loader, writes the bootloader, the partition table and the application with esptool-js, leaves with the chip's watchdog and reads the master's new hello |
| A sensor, through the master | The master's USB-C | The page hands the sensor's application to the master, which writes it over the two wires of the sensor link. Offered only when the master says it can: the beta's master (0.14.3-flip2) does, the recommended release's (0.12.0) does not |
| A sensor, directly | That sensor's USB-C | The page sends the sensor's own loader command, writes, and leaves with the watchdog |

## A master with its sensors' firmware

A master of 0.14.0 or later keeps one firmware image for each sensor in its own flash and writes its sensors from them (`master/README.md` of the firmware's repository, "The store"). Where a release has such images, the master's card has a second box: **Also load the sensor firmware into the master**. With it ticked the page writes five files in one pass over the master's USB-C: the bootloader, the partition table, each sensor's image at the start of the partition the master's own table has for it (`fw_rid`, `fw_rf`), and the application last.

- The sensors are not written in that pass. After its restart the master writes each sensor that runs another version than the image it holds, by itself, once. The page asks the master what its sensors run every few seconds and says so until each runs what the master holds.
- **The master does not change a sensor's kind by itself, so the page offers to have it done.** Port a must have the RF sensor and port b the Remote ID sensor. The page reads the master's hello, and a sensor that carries the other sensor's firmware gets its card marked WRONG FIRMWARE, with a button there: WRITE RF SENSOR FIRMWARE ONTO PORT A, for one. After a question the master writes the right firmware from what it keeps (`flash` with `"from":"store"` and `force`), in about 20 s. After a flash with the box ticked the page names such a sensor and points to that button.
- The button is offered whenever the connected master says it keeps sensor firmware (`flash_store` among its capabilities), whatever release is chosen on the page. It is not offered for Remote ID firmware on port a that has found the 868 MHz radio: that board is the Remote ID sensor, on the wrong port, and firmware does not mend that. A master that keeps no sensor firmware (0.12.0 for one) cannot do it: the card then says to flash the master with the box ticked first.
- The page asks before it writes: which firmware the master will put onto the sensors, and the release's own word on which units it is for (`store_note` in `releases.config.json`).
- A sensor that loses power while the master writes it is mended only through its own USB-C socket.

> **State, 5 Dec 2026.** Measured that day on one carrier-board unit (master `14:C1:9F:6D:1E:08`, chip revision 1.2, a cell, no card) with `node tools/board_run.mjs flash --role master --release release-2026-12-03-beta --store`, which runs the page's code: the first 4 kB of both kept images had been overwritten with zeros beforehand, and the master then reported no kept firmware. The page's code wrote the five files in 26 s, each compared with the loader's MD5; esptool 4.13.0 then found all five identical to the files; the master said hello as 0.14.3-flip2 and reported both images again. The unit's sensor on port a ran Remote ID firmware where the RF sensor's belongs, so the master wrote nothing by itself; told to with `force`, it wrote the RF image from its store in 18 s and the port came up as the RF sensor. **Not done: the box ticked in Chrome with a real board** (in Chrome only with the pretend boards), and a sensor of the right kind and another version, which is what the master writes by itself.

> **State, 6 Dec 2026, the button.** Measured that day on workbench6 on unit `10:BD:A3:F7:96:9C`, beside a reference unit on the same bench. A 250 Hz control link on 2.4 GHz was on the air, and the reference unit listed it: the unit stayed CLEAR. It raised DETECT on a Remote ID test signal. After its master had written RF firmware onto port a, in 18.5 s, it listed the same control link. For that unit the master's command was sent through the bench's portal, as it had been from a terminal on 5 Dec, and not by the page.
>
> Measured on workbench6 the same day: the page's own code, run there as `node tools/board_run.mjs mend` (it runs `site/js/north.js`), mended unit `10:BD:A3:F7:96:E0` (master 0.14.3-flip2). Port a ran Remote ID firmware 0.7.4 and came back as the RF sensor, 6da55bc; the master wrote and compared it in 18.8 s at 921600 baud, first try. The unit then listed the bench's Remote ID test signal on Wi-Fi and on Bluetooth, and the 250 Hz control link that the bench's reference unit listed at the same time. Three more units were mended that day by the same command of the master, sent by the bench's own program and not by the page. **Not done: the button pressed in Chrome with a real unit.** In Chrome it has run only against the pretend boards (`?demo`, "A unit with Remote ID firmware on both sensors").

## Checking a unit

CHECK THE UNIT, with the master on the cable, says whether a finished unit is whole. It writes nothing and nothing transmits.

| Step | What it looks at | Needs |
| --- | --- | --- |
| The master | Its firmware, its battery, its memory card | Any master |
| Both sensors linked | Port A runs RF sensor firmware and port B Remote ID sensor firmware, and neither restarted for want of supply | Any master |
| Both sensors reporting | Each port's count of records rises while the page watches; damaged lines, lost records, faults | Any master; the count since master 0.13 |
| The 868 MHz radio | The Remote ID sensor names its SX1262 | Any master |
| Each sensor's pins | Pins that float or are held, solder bridges between neighbouring pads of the XIAO's header and of the radio module, whether the radio has its supply, and the radio's own identity read over SPI by hand | A master whose capabilities name `flash_regs`: 0.14.2 or later |
| Both sensors running again | Each sensor that was taken into its loader is back | |

The pin test is `tools/pin_vet.py` of the firmware's repository in a browser (`master/README.md` there, "A register session"): the master takes a sensor into its ROM loader and the page reads and writes the registers of its pins. It ends PASS, CHECK (nothing failed, something needs a look, or the pins could not be tested) or FAIL, and each finding says where on the board to look.

> **State, 3 Dec 2026.** No release on the page has a master that can test pins: the recommended one is 0.12.0, so on a unit flashed from here the pin steps say so and the check ends with CHECK at best. The check's code ran from a terminal (`node tools/board_run.mjs check`) against one real unit with a bench build of the master that can: the master, port, reporting and radio steps and the RF sensor's 16 pin checks ran and passed; the Remote ID sensor's pin test was cut off when the board was restarted by someone else, and has not run from this code on hardware. The same steps in the firmware repository's Python tool ran on two units that day, on both ports. In Chrome the check has run only against the pretend boards (`?demo`: "A master that can test its sensors' pins" and "A unit with two soldering faults").

## What is here

| Path | What |
| --- | --- |
| `site/` | Everything that is served, as it is: edit and reload |
| `site/app.js` | What a person sees and presses |
| `site/js/direct.js` | A board through its own USB socket |
| `site/js/north.js` | The master's stream on USB, and a sensor through the master |
| `site/js/vet.js` | Checking a unit through its master: what it says of itself and its sensors, and each sensor's pins looked at in its ROM loader |
| `site/js/port.js` | The guard that holds DTR and RTS back; text lines on a port; finding a board again after it restarts |
| `site/js/identify.js`, `boards.js` | Asking a board what it is; what the page knows of each board |
| `site/js/image.js`, `bytes.js`, `catalog.js` | Reading a firmware file's own headers; checksums; the catalog and its files, checked again in the browser |
| `site/demo/sim.js` | Pretend boards behind a stand-in for Web Serial. Loaded only with `?demo`, and by the tests |
| `site/vendor/` | esptool-js 0.7.1 and two typefaces, served from here. The page loads nothing from another site |
| `site/catalog.json`, `site/firmware/` | Written by the build step below. The page reads nothing else |
| `scripts/build_catalog.py` | Fetches releases and turns them into the catalog and the served files |
| `scripts/build_guide.py` | Fetches the unit's user guide and turns it into `site/guide/` |
| `scripts/serve.py` | A local server with caching off, for a look at the page |
| `tools/` | The page's code against a real board, from a terminal: see below |
| `releases.config.json` | The name each release goes by on the page (recommended, fallback), and a line about where it stands |
| `tests/` | `sh tests/run.sh` |
| `.github/workflows/pages.yml` | On every push to `main`: runs the tests, then publishes `site/` |

## Bringing a release onto the page

A browser cannot fetch a release file from GitHub, so the page serves its own copies. The firmware's repository is private; with `gh` signed in to an account that can read it:

```
python3 scripts/build_catalog.py fetch --repo <owner>/<firmware repository> --into releases
python3 scripts/build_catalog.py build --releases releases --out site
git add site && git commit && git push
```

`fetch` skips drafts unless given `--drafts`; the page marks a draft as one and asks for a tick before it flashes it. `build` checks every file, refuses a release that fails a check, and writes `site/firmware/<tag>/` and `site/catalog.json`. The push publishes it.

The catalog carries what the page needs and no more. A release's own notes are written for the team that makes the firmware and stay out unless `build` is given `--with-notes`.

### Recommended and fallback

`releases.config.json` gives a release the name it goes by on the page. A release that is not listed there is shown by its own state on GitHub: verified, untested or draft.

```json
{
  "releases": {
    "release-2026-11-16-beta": { "channel": "recommended", "label": "Recommended: master 0.12.0, landscape screen, tested 16 Nov",
                                 "borrow": { "rid": "release-2026-11-15" } },
    "release-2026-11-15": { "channel": "fallback", "label": "Fallback: master 0.11.0, portrait screen" }
  }
}
```

- **recommended** is listed first and offered by default, flashed without a tick.
- **fallback** is listed last in a neutral colour, also without a tick: the release to go back to if the recommended one gives trouble.
- `borrow` lists another release's build of a sensor in this release too, so the recommended release holds every current build.
- `alpha`, `beta`, `verified`, `untested` and `draft` still work; `beta`, `untested` and `draft` ask for a tick.
- Under `boards`, keyed by the start of a build's file names (`master-0.14.3-flip2`): `notes` for the card, and `store_note`, the publisher's word on which units the sensor firmware for the master to keep is for. It is shown beside the box and in the question before the write.
- A name under `pending` is listed as waiting until a release takes its channel.

To see what one directory of files says of itself:

```
python3 scripts/build_catalog.py check releases/<tag>
```

### What a release has to be

1. A published release with a tag. A pre-release is shown as untested, a full release as verified.
2. Three files a board, named `<role>-<version>-<anything>.bin` with `<role>` one of `master`, `rid`, `rf`: a bootloader, a partition table, an application. Which is which is read from the files.
3. `SHA256SUMS-<role>.txt` beside them.
4. Normal builds only.
5. Optionally the sensor firmware for the master to keep: `store-rid-<anything>.bin` and `store-rf-<anything>.bin`, each a sensor's application as its build leaves it, and `SHA256SUMS-store.txt`. One of each at most, and only beside one master build whose partition table has the partition for it.
6. Optionally `release.json`, for what the files cannot say:

```json
{
  "schema": 1,
  "boards": {
    "master": {
      "settings": {"sg_margin_db": 12},
      "notes": ["Shown under the board's files."]
    }
  }
}
```

`settings` is one `set` command that the page offers to send to a master after it has flashed it. `table_offset` overrides 0x8000, the one place the files do not name.

Read from the files and never typed by a person: the board an application is for (its project name), its version and build date, the flash settings, where the application goes (the partition table), and that nothing is cut short (the SHA-256 each image carries).

Refused: files that do not match their sums; an application that is not one of the three projects, is not for the ESP32-C5, or does not fit its partition; a board with a file missing or doubled; a master bench build, which writes the pairing passkey to its log and must not be handed out; and firmware for the master to keep that is not that sensor's application, or that the master's partition table has no place for.

## The user guide

The unit's guide is written in the firmware's repository (`docs/guide/`) and published here as `site/guide/`: the full guide, the quickstart and the how-to pages, with their pictures, and the two sensors' own pages (`sensors/*/docs/guide/`, published at the maintainer's word of 16 Nov 2026). With `gh` signed in and markdown-it-py installed:

```
python3 scripts/build_guide.py fetch --repo <owner>/<firmware repository> --into guide-src
python3 scripts/build_guide.py build --src guide-src --out site/guide
```

As the guide's owner asked: its last section, which is for the team, is left out, and a link that leaves the guide (into the private repository) is dropped with its words kept. Nothing else changes. `tests/test_guide_pages.py` checks the published pages for both, and that every link and picture inside the guide is there.

## Looking at it on your own computer

```
python3 scripts/serve.py site 8791
```

Then open `http://localhost:8791/`, or `http://localhost:8791/?demo` for pretend boards. `localhost` counts as a secure address, so Web Serial works there.

On a Mac a program needs permission to read `~/Documents`, and a server started by a tool that cannot answer the system's question hangs before it listens. `sh scripts/preview_copy.sh /tmp/uas-site` copies `site/` to a place that needs no permission.

## On a real board, from a terminal

A browser asks a person to pick the port. To run the same code with the device named, and to see every step:

```
PYTHON=/path/to/a/python/with/pyserial node tools/board_run.mjs look  --device /dev/cu.usbmodem1101
PYTHON=... node tools/board_run.mjs flash --device /dev/cu.usbmodem1101 --role master
PYTHON=... node tools/board_run.mjs flash --device /dev/cu.usbmodem1101 --role master --usb-reset
PYTHON=... node tools/board_run.mjs mend  --device /dev/cu.usbmodem1101
```

`look` writes nothing. `flash` runs `site/js/direct.js` with esptool-js from `site/vendor/`, as the browser does, and writes the first release in the catalog. `--release TAG` writes another release, and `--store` adds the sensor firmware that release has for the master to keep, as the box on the master's card does. `--usb-reset` answers yes when the page asks whether to restart a new master over USB; `--yes other-board,other-flash` answers its other questions. `mend` is the button on a sensor's card, with the master on the device: a sensor that carries the other sensor's firmware is written by the master from what it keeps, and the page's question is answered yes. Node has no serial ports, so `tools/serial_bridge.py` opens the device and `tools/node_serial.mjs` dresses it as Web Serial, with a board that leaves USB and comes back as a new port.

## Tests

```
sh tests/run.sh
```

Needs Node 20 or later and Python 3. About two minutes.

| File | What it shows |
| --- | --- |
| `tests/test_build_catalog.py` | The build step: a whole release read from its files, and each thing it refuses |
| `tests/image.test.mjs` | The checksums against Node's own; the sensor link's framing; the catalog's files against what the catalog says |
| `tests/direct.test.mjs` | `direct.js` with esptool-js 0.7.1 against pretend boards, writing the real files of the release in the catalog: the master, both sensors, a silent board in its loader, the wrong board, two boards at once, a board that stays on USB. Every test checks that DTR and RTS were never changed |
| `tests/through.test.mjs` | `north.js` against a pretend master |
| `tests/store.test.mjs` | A master with its sensors' firmware: what the page fetches and refuses, the five files in a pretend master's flash with the settings kept and blanked, and what the page reads from a master's ports afterwards |
| `tests/repair.test.mjs` | A sensor that carries the other sensor's firmware: which sensors the page finds, the master writing the right firmware from what it keeps, the two swapped, what stops it, and the pretend master updating another version by itself |
| `tests/master_host.test.mjs` | `north.js` against the firmware repository's own master, built for a laptop, and its simulated sensors. Needs `UAS_TREE` and is skipped without it |

`UAS_TREE` is a checkout or an export of the firmware's repository at a commit that has the master's sensor flasher:

```
UAS_TREE=/path/to/that/tree sh tests/run.sh
```

## How the page treats a board

- **It holds DTR and RTS back, except in two places on a master.** Both sensors are revision 1.0 ESP32-C5 chips, and one that is reset through those lines hangs in its ROM until its power is cut (measured on the project's benches, 13 and 14 Nov 2026). esptool-js falls back to that reset when a change of baud rate fails. The page keeps the rate at the ROM's, which costs nothing on USB, and `GuardedPort` holds every change of the two lines back unless the code has opened the guard. It opens it twice, both only when the board chosen is the master: for a restart into the loader that the person has said yes to, and for one restart at the end on a chip that has said it is revision 1.1 or later.
- **Into the loader by the firmware's own command.** The master: `{"cmd":"reboot","id":N,"mode":"download"}`. The Remote ID sensor: the plain line `{"cmd":"boot","id":N,"mode":"download"}`, then the link's framed form. The RF sensor: `BOOTLOADER` on its console. A board that says nothing is tried as it is, since it may sit in its loader already.
- **A new master is asked about.** It runs its maker's firmware, which knows none of these commands. The page asks whether to restart it into its loader over USB, says that a sensor's chip hangs when that is done to it, and names the other way: hold BOOT, press RESET. A sensor is never offered the restart over USB.
- **It asks before it writes onto another board than the one chosen.** A board names itself by its hello, or by the application in its flash. The master's board is also told from a sensor's by its flash size.
- **Watchdogs off while it writes, and the watchdog to leave.** Both are register writes to the chip's LP watchdog at `0x600B1C00` (read in ESP-IDF 5.5.1, `soc/esp32c5/register/soc/lp_wdt_reg.h`). The reset clears the "start in the loader" latch, which an ordinary reset does not.
- **Every file is compared.** The page checks each file's SHA-256 against the catalog before it sends a byte, and after each write it compares the loader's MD5 of the flash with the file's.
- **An update leaves the settings alone. A first flash does not.** An update writes three files at their own places. A board that did not run this firmware before gets a blank settings partition as well: what lies there is another firmware's. The box on the master's card blanks it on an update too.
- **A sensor through the master** carries the master's own warning: that version of its flasher writes over the sensor's only firmware.

## What the first real board showed

Measured on 15 Nov 2026 on a new Waveshare ESP32-C5-Touch-LCD-2.8 (ESP32-C5 revision 1.2, 32 MB of flash) on a Mac's USB, with `tools/board_run.mjs`. The board's whole flash was read out with Espressif's esptool first.

| What | Result |
| --- | --- |
| The board as its maker ships it | It runs the maker's firmware, with its application at `0x20000` and other data where the master's settings go. It logs a line now and then and takes none of the page's commands |
| Restart into the loader over USB, by esptool-js | Worked: one reset sequence, about 8 s until the loader answered. The board stayed on USB |
| The stub, the chip's revision, MAC and flash size | Read as Espressif's esptool reads them: revision 1.2, 32 MB |
| Bootloader, partition table, blank settings, application | Written; each MD5 from the chip equal to the file's. 982 912 bytes of application in 4.4 s |
| Restart by the LP watchdog | The board left USB for about 270 ms and came back as a new port |
| **The firmware after that restart** | **It runs and takes commands, and nothing it sends arrives on USB.** Its own `reboot` does not mend that. A restart through RTS does, and the master then says hello: panel, touch, sound and Bluetooth all up |
| An update of the same board, by its own `reboot` `download` | Worked in 18 s from start to hello. The board stayed on USB when it entered the loader |

What the page does about the mute restart: on a master whose chip is revision 1.1 or later it follows the watchdog's restart with one through RTS, if no hello came. The firmware's owner knows of it.

## What has been checked, and what has not

Checked on 15 Nov 2026:

- `sh tests/run.sh` passes: 13 tests of the build step and 32 of the page's code (two of the 32 need `UAS_TREE`). The pretend boards behave as the real master did.
- On a real master board: the two runs of the table above, and on 16 Nov one flash from Chrome on the live page by the maintainer. It ended with DONE and the master's hello named 0.11.0 afterwards. The sheet's log of that run was not kept.
- In a browser, with pretend boards: a master flashed with the release's real files, a new master through the question about USB, a sensor through a pretend master, a sensor through its own socket, the question about a wrong board, and the layout at 375 px.
- `north.js` took the firmware repository's own master through a whole sensor flash against its simulated sensor and pretend ROM loader.

Not checked:

- **Any sensor.** No revision 1.0 chip has met the page's code.
- How a real sensor answers on its own USB port while it is linked to a master.

## Licences of what is served

- esptool-js 0.7.1: Apache License 2.0, `site/vendor/esptool-js/LICENSE.txt`. See `VENDOR.md` beside it.
- Space Grotesk and JetBrains Mono: SIL Open Font License 1.1, `site/vendor/fonts/README.txt`.
- The firmware images are built on ESP-IDF 5.5.1 (Apache License 2.0). The Remote ID sensor's firmware is under the Apache License 2.0.
- The page's own code and the master's firmware: no licence chosen yet.
