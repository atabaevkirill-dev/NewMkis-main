# Claude Code context

Read `AGENTS.md` first, then `docs/PROJECT_CONTEXT.md` and `desktop/README.md`. `AGENTS.md` is the canonical source for product constraints, hardware protocols, security rules, current implementation status and validation commands. Do not treat visible UI placeholders as completed hardware integration.

This file adds how to work on the project day to day: the machine, the lab, diagnostics and releases.

## Working with the owner

- Answer in Russian. Messages sometimes arrive typed in the English layout (`ntgkbrb` = «теплики», `lfdfq` = «давай»): decode them instead of asking.
- Commits go straight to `main`. A release is an annotated tag `vX.Y.Z` pushed to GitHub: CI builds the installers and publishes the Release. The repo-local git identity is already configured; do not change it.
- The owner enters camera passwords in the UI. Never type, read back or print a password, even one pasted in chat.

## This machine (Windows 11, lab PC 192.168.1.100)

- Git Bash and PowerShell. `python` is not on PATH: script with `node`. Git Bash rewrites arguments starting with `/` into `C:/Program Files/Git/…`: use `MSYS_NO_PATHCONV=1` or drop the leading slash.
- A system proxy (Hiddify, 127.0.0.1:12334) answers HTTP to the cameras with 502: use `curl --noproxy '*'`. The app's ONVIF client uses raw TCP for the same reason.
- `gh` is not authenticated: read CI runs and releases through the GitHub REST API with `curl` (60 requests an hour).

## Lab hardware (as of v0.2.3)

Units are swapped on the stand: other cameras and platforms appear at the same addresses (check MAC addresses with `arp -a`), thermal cameras change. The app finds ONVIF cameras itself; `real_network` below shows what answers.

| Device | Address | Notes |
|---|---|---|
| CAM 01 since 2026-12: Uniview «UV-ZN2146» (WS-Discovery hardware name) | `192.168.1.68` | streams 1920×1080 at 30 fps in the app. `real_camera` failed once on 2026-12-17 and was not repeated (Uniview locks the account after a few failed logins): read the error before probing again; zoom grid and path not measured |
| CAM 01 Uniview UV-ZNH2130M | `192.168.1.68` | ONVIF path `/Stream/Live/101?…` (1280×720 H.264), `/media/video1` also works. Zoom by absolute position (grid ≈ 1/3300 of the range), focus by pulses (Imaging continuous speed range −7…7) |
| CAM 02 thermal, Dahua family («IP_Camera») | `192.168.1.108` | 640×512 H.264, ONVIF path `/cam/realmonitor?channel=1&subtype=0&unicast=true&proto=Onvif`; zoom by position, relative focus |
| CAM 02 since 2026-12: thermal «MERCURY» (WS-Discovery hardware name), MAC ac:86:d1:40:e8:54 | `192.168.1.123` | ONVIF on 80 (password accepted), profiles 1024×768 and 640×512 H.264, path `/live?channel=0&subtype=0&proto=Onvif`; GStreamer RTSP server, clock at 1970. Its PLAY answer has `RTP-Info` without `url=` and its packets carry another SSRC than SETUP announced: both broke the stream until retina patches 2 and 3 (`vendor/retina/MKIS100TEST.md`); since then 25 fps without errors. PTZ/Imaging services advertised, zoom/focus −1…1. The Dahua radiometry call (`RadiometryManager.cgi`) answers 404: point temperatures do not work with this camera yet (its own API not looked for) |
| CAM 02 since v0.2.5: OEM «General IP Camera», serial GD0309PAZ00156 | `192.168.1.107` | Dahua-family firmware 1.030, iRay FT640 core, radiometric: `RadiometryManager.cgi` point temperatures (30–60 ms, 0.1°). Web password differs from the ONVIF one (keychain `camera2-web`). Config: `TemperatureUnit=Centigrade`, `TempRangeMode=High`, `TemperEnable=false`, ε 0.98, 5.5 m; yet a 19–20 °C room reads 66–68 |
| CAM 02 alternative: thermal via Beward B102S | `192.168.1.99` | RTSP `/av0_0`. Clock stuck around 2010. Relative zoom/focus only (`GetStatus` fails), every lens command answers after ≈ 1 s |
| Hikrobot MV-CS050-10GM-PRO, serial DB2507402, firmware V4.1.5, MAC 34:bd:20:a7:62:05 | `192.168.1.50` | GigE Vision (UDP 3956), mono 2448×2048, manual lens. One program controls it at a time: with MVS connected the app gets «камера занята». 23.4 fps without losses at 1500-byte packets; Jumbo packets do not get through the lab switch (MikroTik CRS112-8P-4S, `192.168.1.10`) although the network card is at 9014 |
| Second MV-CS050-10GM-PRO, serial DB1609127, MAC 34:bd:20:9d:52:f5 | `192.168.0.153` | since 2026-12-26 on the PLANET switch with the UCE1212: 9000-byte packets get through. Its link came up at 100 Mbit/s (register `0x0670`), which allows only 2.4 fps: cable or switch port |
| PLANET switch(es) | `192.168.0.100` (factory) | two MAC addresses answer there: the PC must not use this address, Windows then drops its own («Duplicate»). The PC is `192.168.0.50` |
| UCE1212 thermal core behind a GST «ISE1212» Ethernet module | factory `192.168.0.2` | GigE Vision without control privilege, 1280×1024 YUYV 25 fps in 8228-byte packets only (needs a Jumbo-capable path), lost 30–60 % of the requests in October, none on 2026-12-26. Verified in this app on 2026-12-26 (MAC f8:1d:78:79:a6:b7): 25.0 fps without losses. Two registers lie: the video source port reads 3956 (it is 3957), the packet size reads 1500 (8228 is sent) |
| TL.0009 | `192.168.1.115:9760` | service protocol answers only on 9760 |
| Rangefinder 3 km, 1535 nm, class 1, serial 06.2025 № 86 | `192.168.1.7:20108` | serial-to-TCP converter, no login on the data port, several clients at once; replies in 3–10 ms; gate 15–4200 m. Its web page credentials are not needed |
| Relay X3, Pelco-D address 1, firmware 1.02 | `192.168.1.115:9762` | the TL.0009's RS-485 port: a gateway that **serves one client at a time** — a second TCP connection is not even accepted, so BtWorks (RelayX window), ProjectorOPU and this app exclude each other; close them before probing. Replies in ≈ 50 ms. Voltage ≈ 12.5 V, board temperature ≈ 22 °C |

A second Beward sits at its factory address `192.168.0.99` (another subnet, unreachable from this PC). Camera clocks are wrong: ONVIF requests are stamped with the camera clock.

## Run and observe

- Checks, same as CI: `cd desktop && npm run check && cargo test --manifest-path src-tauri/Cargo.toml` (`npm run check` includes `npm run test:vision`: alignment by the pictures on synthetic scenes with known answers).
- App: `cd desktop && npm run dev:native > ../../tauri-dev.log 2>&1` in the background, one instance only (Vite port 1420). Native log prefixes: `[align]` (written as `[diag] [align]`: the match found for the two pictures, every 5 s while alignment is on), `[video]`, `[onvif]`, `[gige]` (GigE Vision cameras: start, lost frames), `[discovery]`, `[record]`, `[diag]`.
- Vite HMR does not restart the video pipeline: restart the app after decoder or stream changes.
- Config: `%APPDATA%\ru.oncam.cockpit\config.json`. Edit it only while the app is closed, and keep a backup. Passwords: Windows Credential Manager, `camera1.ru.oncam.cockpit` and `camera2.ru.oncam.cockpit`.
- Installed build: per-user NSIS in `%LOCALAPPDATA%\MKIS100TEST`. Upgrade with the release `*_x64-setup.exe /S` while the app is closed, after checking its SHA-256 against the asset digest from the GitHub API.

## Hardware diagnostics

Ignored tests in `desktop/src-tauri`, run with `cargo test --lib <name> -- --ignored --nocapture`. They take the password from the keychain and never print it.

| Test | Environment | Effect |
|---|---|---|
| `real_network` | — | WS-Discovery and GigE Vision discovery from every interface: which cameras answer |
| `real_gige` | `MKIS_GIGE=hikrobot@192.168.1.50` or `uce1212@192.168.0.2`, optional `MKIS_FPS`, `MKIS_BINNING=1`, `MKIS_SECONDS` (10) | takes control of the camera, receives and encodes video, prints frame rate and gaps; run it with `--release`. Close MVS and the app first |
| `real_camera` | `MKIS_ONVIF=camera1@192.168.1.68:80` | read-only: services, media profiles, stream URI, move spaces, call timings |
| `real_zoom_steps` | `MKIS_ONVIF`, `MKIS_STEP=0.1`, `MKIS_COUNT=3` | **moves the zoom** forward and back: say so before running |
| `depacketize_real_stream` | `MKIS_RTP=camera2@rtsp://192.168.1.99:554/av0_0` | 90 s through the depacketizer, first error if any |
| `dump_raw_rtp` | `MKIS_RTP` | 60 s of raw RTP, looks for `00 00 00 xx` |
| `real_file` | `MKIS_DEFRAG=<copy.mp4>` | re-indexes a recording in place: use a copy |
| `real_radiometry` | `MKIS_HTTP=camera2-web@192.168.1.107:80`, optional `MKIS_PATHS` (paths joined by `\|`), `MKIS_USER`, `MKIS_SAVE` (directory for binary answers such as `snapshot.cgi`) | read-only HTTP API probe; stops at the first refusal |
| `real_rangefinder_info` | `MKIS_LRF=192.168.1.7:20108` | serial, versions, pulse counters, gate with reply times; **no laser emission**. A range, a self-test or continuous ranging fire the laser (class 1): say so before doing it |
| `real_relay_info` | `MKIS_RELAY=192.168.1.115:9762`, optional `MKIS_RELAY_ADDR` (default 1) | read-only: firmware, status, all settings with reply times; **switches no output and writes nothing**. Switching an output or writing a setting changes the stand: say so before doing it |
| `real_relay_exercise` | `MKIS_RELAY`, optional `MKIS_RELAY_ADDR`; each part only when set: `MKIS_RELAY_WRITE=1` (writes the board's own settings back unchanged, prints the echoes), `MKIS_RELAY_CHANGE=1` (changes the voltage «on, %» by one and restores it; refuses when a channel has voltage control on), `MKIS_RELAY_ZONES=<hex>` (sets register `83`, the rest stays), `MKIS_RELAY_SAVE=1` (`C1`, after the other parts), `MKIS_RELAY_CHANNEL=n` (output n on for `MKIS_RELAY_SECONDS`, default 1 s, then off; only when every output is off) | **changes the stand**: say so before running. Outputs drive loads (channel 2 is the projector in ProjectorOPU) |

Windows Firewall drops video for a program without a rule unless the program first sends a datagram to the exact port the video comes from. Loopback has no firewall and `node` has an allow rule here, so neither a simulated camera nor a node script shows this: test on the camera with `real_gige`.

Measure before changing: timings and positions read from the devices settled every lens and stream question in this project.

## Lessons learned

- After a 401 the app stops retrying (stream and lens): Uniview locks the account after a few failures. Never brute-force passwords or stream paths.
- An RTSP server answers 401 before it looks at the path: without the password, stream paths cannot be probed.
- Beward's «Incorrect password type» meant a wrong WS-Security timestamp, not a wrong token type.
- Dahua-family thermal firmware: ONVIF users and web users are separate lists, so a password can work for video and fail on the web interface. A wrong web password is HTTP 200 `Invalid Authority!`, not 401: count every one as a failed login (after five the camera answered 401). A malformed request gets the same answer: the point query needs `coordinate[0]=x&coordinate[1]=y` (0…8191), `coordinate=x,y` is refused.
- The stand thermal camera's temperatures are labelled `Centigrade` but a 19–20 °C room reads 66–68; its unit, range (high gain) and measurement switch were checked and are not the cause (turning `TemperEnable` on changed nothing and was turned back off). Check against a reference (a hand reads ≈ 93 if the values are °F, ≈ 80 if it is an offset) before choosing the unit in the drawer.
- The camera's own web pages are static files readable without a password (`/js/set/pages/global.js` etc.): they show which config keys a setting uses and how the camera writes them. Long CGI answers matter: the first `HeatImagingThermometry` read was cut at 1500 characters and hid half the keys, so `real_radiometry` prints everything now.
- `desktop/src-tauri/vendor/retina` is retina 0.4.20 with three patches (see `vendor/retina/MKIS100TEST.md`: Annex B stray bytes, `RTP-Info` without `url=`, SSRC announced differently from the packets); re-apply them when updating retina. When a camera fails with an RTSP protocol error, read the error text in the camera drawer, then reproduce it with `depacketize_real_stream`: it uses the same client.
- The version lives in five places: `desktop/package.json`, `desktop/package-lock.json` (two entries), `desktop/src-tauri/tauri.conf.json`, `desktop/src-tauri/Cargo.toml` and the `oncam-desktop` entry of `desktop/src-tauri/Cargo.lock`.
