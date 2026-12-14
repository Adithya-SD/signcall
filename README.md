# GestureOS

A bedridden patient holds up a hand shape. A nurse's phone rings with what is
needed and which bed. No button, no touch, no cloud.

Recognition runs on the bedside device; the camera picture never leaves it.
The alert (gesture, severity, time, bed) is sealed with the ward code and sent
down three roads at once: a USB cable, the ward Wi-Fi, and the internet peer to
peer. Whichever gets there first wins.

Cambridge Institute of Technology, Project Phase-2, by Adithya S D (1CD23CS004)
and Niranjan M S (1CD23CS108), CSE.

## Where things are

```
pc-app/      the ward computer: server, the three screens, tests, build tools
phone-app/   the two Android apps (Nurse and Bedside), Kotlin
release/     ready-to-run files: GestureOS.exe and the two .apk (not in git)
review/      the review deck, the explainer page, the notice (not in git)
```

## Run it

```bash
cd pc-app
npm install
npm start
```

Or `pc-app/start.bat` / `pc-app/start.command`, or the single-file `release/GestureOS.exe`.
It prints the addresses and the state of each road and opens a browser.

Type any ward code (`WARD7` will do). Everyone on the same code hears each
other. Then pick a role:

- **Bedside** on the device with the camera. Allow the camera, hold a hand up.
- **Nurse station** on a phone or tablet. Scan the QR the entry screen shows
  once a code is typed; it opens already paired.

Two windows on one laptop is a valid demo. No camera? Open
`/patient.html?demo` and press keys **1–7**.

## The seven signals

| Hold this | Means | Level | Hold |
| --- | --- | --- | --- |
| Open palm | Emergency | Critical | 1.2 s |
| Closed fist | In pain | Urgent | 1.5 s |
| Two fingers | Needs a nurse | Urgent | 1.5 s |
| Index up | Has a request | Request | 1.8 s |
| Thumb up / down | Yes / No | Reply | 1.5 s |
| OK sign | All clear, cancels the last alert | Reply | 1.6 s |

Nothing fires on a single frame. A shape must be held still for its full hold
time while a ring fills on the hand; pulling away cancels it. After sending, a
**Cancel** button appears for six seconds and nothing else can fire for 900 ms.
Each gesture has its own cool-down, so a patient resting in the same pose does
not page the ward twice. The emergency is the quickest to send on purpose.

The bedside also speaks: "Help is coming" when an alert goes, "Someone is on
the way" when a nurse answers.

## How an alert travels

The same three roads as FreeWatch:

| Road | When | Setup |
| --- | --- | --- |
| USB | Phone plugged into the ward computer with USB debugging on | None. The server runs `adb reverse` for every phone it sees, every few seconds. |
| Wi-Fi | Same network as the ward computer | None. The app finds the computer by UDP broadcast; the QR carries its address too. |
| Internet | Anywhere | None. WebRTC data channels introduced by the free PeerJS broker. |

**Every road is dialled at once; you never pick one.** The internet is given a
1.5 s head start to lose, so at the ward the cable or Wi-Fi answers first.
Unlike FreeWatch it then stays up, because a ward is many devices, not one PC:
the nurse at home is only on the internet, and the bed cannot know they are
there unless it is too.

**Every message goes down every open road**, and receivers keep the first copy
by id. A dead road costs nothing. Alerts carry a receipt and are re-sent until
one comes back (the bedside says so after 15 s, and keeps trying for ten
minutes). A re-sent alert rings once and gets a fresh receipt.

**A road is open only once it has proved it.** The Wi-Fi road dials every
known address at once and keeps the first that answers `welcome` with the
GestureOS protocol name, so a stale address now owned by another machine loses
instead of winning. Each road pings every few seconds and treats silence as
death, so walking off the Wi-Fi is noticed in seconds, not minutes. The Android
app tells the page about a network change the moment Android knows, and every
road redials at once.

**The internet road** registers each device with the PeerJS broker. The ward
has a meeting name derived from its room hash; the first device to claim it is
the hub, the broker tells everyone else "taken", and they open a data channel
to the hub, which passes frames on. When the hub leaves, the rest race to
claim the name and the broker gives it to exactly one (measured: healed in
1.3 s). PeerJS's TURN servers are offered for strict NATs, and if no channel
opens at all, frames ride the broker itself.

**Bridging.** A device that hears someone on only one road passes new messages
from its other roads onto it. A bed on a hospital LAN with no internet and a
nurse on mobile data still reach each other through any device on both.

**Sealing.** AES-256-GCM with a key derived from the ward code by PBKDF2, and a
room name from a separate derivation, so the code never appears on any wire.
The hub and the broker can carry an alert but cannot read, change or forge it.

The nurse screen shows a pill per road, and each alert says which road brought it.

## The Android apps

```bash
cd pc-app
npm run apk                          # Java 17 + Android SDK -> release/
npm run apk:install                  # Nurse app onto every plugged-in phone
npm run apk:install -- --bedside     # Bedside app
```

| App | For | Size |
| --- | --- | --- |
| `GestureOS-Nurse.apk` (`com.gestureos.receiver`) | staff phones | ~3 MB |
| `GestureOS-Bedside.apk` (`com.gestureos.bedside`) | a phone propped at a bed | ~29 MB, carries MediaPipe so recognition works offline |

Both are the web pages served from inside the APK by `WebViewAssetLoader`.
The page and its link belong to the process (`Station.kt`), kept alive by a
foreground service, not to the screen: closing, rotating or swiping the app
away does not drop a road. A nurse station on duty comes back by itself after
a reboot or an update. Emergencies take over the lock screen at alarm volume;
"I'm on my way" from the lock screen goes back through the page to every device.

## Source tree

Inside `pc-app/`:

```
public/            the three screens, plain ES modules, no bundler, no framework
  js/core/link.js    the three-road link: race, dedup, receipts, bridging
  js/core/roads/     hub.js (USB + Wi-Fi), peer.js (internet, PeerJS + WebRTC)
  js/core/seal.js    AES-GCM / PBKDF2 (pure JS: crypto.subtle is https-only)
  js/core/ward.js    what both screens do to join a ward
  js/core/...        the recognition pipeline, one concern per file
  js/pages/          one file per screen, wiring only
  vendor/            MediaPipe task files + net.js (noble crypto, 17 KB)
server/            Express, the ward hub, the USB road, discovery, IP cameras
  hub.js             WebSocket relay for sealed frames, by room
  usb.js             adb reverse for every plugged-in phone
  discover.js        UDP answer so phones find this computer
tools/             build and test scripts
```

The recognition pipeline reads in one direction:

```
source.js     camera or IP camera   ->  a frame
prepare.js    rotate / brighten     ->  the frame the model sees
vision.js     MediaPipe             ->  21 landmarks
filter.js     1-euro smoothing      ->  landmarks that do not jitter
gestures.js   angles and ratios     ->  a scored shape
quality.js    light / size / edge   ->  a named reason to refuse
stabilizer.js hold-to-confirm       ->  fire, or not
link.js       USB + Wi-Fi + internet ->  the nurse's phone
```

## Checks

```bash
npm test             # 51 checks: classifier, vocabulary, voice wiring
npm run test:link    # 41 checks: the roads, the way they fail
npm run test:all     # both, plus the IP-camera path against a fake camera
cd android && ./gradlew testNurseReleaseUnitTest   # 13 checks
```

`test:link` runs a real hub on a real port: an impostor server and a dead port
that must lose to the real hub, a hub that dies and comes back with an alert
sent while it was down, a hub that goes silent without closing, the head start,
a nurse only on the internet, a bed and a nurse with no road in common, a lost
receipt, another ward on the same hub that must hear nothing.

The internet road needs WebRTC, so it is checked in a browser: two links in one
page with `network: 'internet'` meet through the real broker (measured 1.3 s),
deliver an alert (3 ms), and heal when the hub stops (1.3 s).

`npm run doctor` reports what a machine is missing.

## What the executable is

`npm run exe` produces `release/GestureOS.exe` (~95 MB): Node's own
[single executable application](https://nodejs.org/api/single-executable-applications.html)
with the project packed inside (`tools/pack.js`), unpacked to
`%LOCALAPPDATA%\GestureOS` on first run by `tools/sea/boot.cjs`, which then
runs `server/index.js` unchanged. ffmpeg is left out; the IP-camera path says
so when it is missing.

## IP and CCTV cameras

Bedside settings -> **IP / CCTV camera** (browser bedside only). Needs `ffmpeg`
on the server machine. RTSP, HLS and MJPEG; use the camera's sub-stream.
Tested against a fake camera, never against a real hospital camera.

## Settings

Copy `.env.example` to `.env`. Everything has a working default: `PORT`,
`HOST`, `GESTUREOS_TOKEN` (password for the camera API), `HTTPS=1` (only for a
phone using a browser as the bedside camera), `USB=0`, `ADB`.

## Known limits

- Never used by a real patient. Tested by us, on us.
- The 2.0 Android apps are built and unit-tested but have not yet been run on
  a phone; rehearse the demo on a real device.
- One camera watches one bed.
- False-alarm rate over a full day has not been measured.
- No written log of alerts for a ward register.
- `phone-app/keystore/gestureos.jks` signs the APKs and is committed so the build
  works from a clean clone. Replace it before publishing anywhere public.
