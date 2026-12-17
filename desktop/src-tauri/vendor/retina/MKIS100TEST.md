# retina 0.4.20 — local patches

Copy of [retina](https://github.com/scottlamb/retina) 0.4.20 (MIT OR Apache-2.0) from crates.io, used through
`[patch.crates-io]` in `../../Cargo.toml`. Benchmarks and the published `Cargo.lock` were removed; the
source is otherwise unchanged except for the fixes below. Every changed place is marked `MKIS100TEST patch`.

## 1. Annex B: `invalid sequence 00 00 00 xx`

`src/codec/h26x.rs`, Annex B scanner: upstream returns `invalid sequence 00 00 00 xx` when a NAL body
contains three zero bytes followed by anything other than `00`/`01`, and the whole RTSP session fails.
Emulation prevention makes that sequence impossible inside a real NAL, so the bytes that follow are
not picture data. The patch drops the rest of that NAL (`Mid::discarding`) and keeps the session.

Seen on a Beward B102S video server (thermal CAM 02): the last FU-A fragment of some IDR frames ends
in a zero run with a few stray bytes inside (`… 00 00 00 83 6b 01 00 00 …`), about 3 key frames in 30
over a minute of video. Without the patch the stream reconnected every few seconds.

## 2. `RTP-Info` entry without `url=`

`src/client/parse.rs`, `parse_play`: an `RTP-Info` entry must start with `url=`; upstream fails the whole
PLAY with `RTP-Info missing stream URL` otherwise. The thermal camera «MERCURY» (CAM 02 since 2026-12,
GStreamer RTSP server) sends the URL without the key:

```
RTP-Info: rtsp://192.168.1.123:554/live?channel=0&subtype=0&proto=Onvif/track_video;seq=40054;rtptime=0
```

The patch takes an entry that starts with an absolute URL (or `/…`) as its URL, and lets an entry with no
URL at all apply to a single-stream presentation (it is skipped, not an error, when there are several).
Tests: `rtp_info_without_url_key`, `rtp_info_without_any_url`, `rtp_info_without_url_key_two_streams`
(fixture `testdata/mercury_play.txt`).

## 3. SSRC announced in SETUP differs from the packets'

`src/client/rtp.rs`, `InorderParser::rtp_validate`: the same camera announces `ssrc=00050250` in its SETUP
response and sends packets with `ssrc=0000c44a`; upstream fails on the first packet (`wrong ssrc after 0
RTP pkts`). When the very first packet carries exactly the sequence number announced in the PLAY response,
it belongs to this session, so its SSRC is taken (with a warning). Any later mismatch, a first packet with
another sequence number (stale data of an old session, as some Reolink cameras send) or no announced
sequence number still fail as upstream does. Test: `announced_ssrc_differs_from_the_packets`.

With 2 and 3 the camera's stream ran 90 s without an error (2251 frames, 60 key frames, `depacketize_real_stream`).

## Running retina's own tests

Its tests log through `mylog`, a crate of the upstream workspace that is not part of this copy, so
`cargo test` here does not compile as is. To run them, make `init_logging()` in `src/testutil.rs` a no-op
for the run and put the file back afterwards (151 tests pass with the three patches).

To update retina: replace this directory with the new release and re-apply the changes (search for
`MKIS100TEST patch`), or drop a patch once upstream tolerates what it works around.
