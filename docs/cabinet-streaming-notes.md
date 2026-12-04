# Streaming a 4KP game live (P6.1)

Status: notes, 2026-12-03. Owner question: "what will it take to stream the 4KP live? Would we need our own VPX
fork? Send the session data to a proxy machine that builds the table stream and sends it." Nothing built; this
records the answer so the item can be picked up later. Streaming for PC players is P6 (Castcade Phase 4a).

## The answer in one paragraph

The proxy design is right, and most of it exists: Castcade's state stream (castcade ADR 0011,
castcade `docs/design/state-stream-in-match.md`) sends script calls + physics keyframes, not video, and a watcher
running the castcade-vpx fork redraws the same table from them (first VR spectate 2026-11-20). We already have the
fork. The missing piece is the **sending half running on the 4KP**, and that cannot be ours: Legends Unchained's
launcher and VPX package are licence-protected and the tables are encrypted per device, so we cannot run our own
VPX on the cabinet. The sending half has to go into LU's VPX.

```
 4KP (LU's VPX)                     Proxy PC (castcade-vpx, watch role)        Twitch / YouTube
 sending half: script calls  ─LAN─▶ same table file, redrawn from the   ─RTMP─▶ viewers
 + physics snapshots (~kbps)        data; capture + encode (Castcade 4a)
                                    + Arcaid overlay
```

## What the state-stream route needs

| Piece | Status | Hard part |
|---|---|---|
| Sending half inside LU's VPX | Exists in castcade-vpx (about 484 lines of hooks in 46 core VPX files, plus the stream code) | LU has to carry it. Both are VPX 10.8.0-based, which helps. Ask in `#lu-dev-ext` for a send-only option, off by default, switched on in the ini. Unverified: whether VPX 10.9's plugin API could host it (Castcade needed core edits, so probably not) |
| Network out from the cabinet | Unknown | Not tested whether LU's VPX on the cabinet may open an outbound connection. A proxy on the same home network is the first case |
| The same table on the proxy | Mostly solved | The proxy needs a PC copy with the same table objects. The decrypted cabinet table's MD5 = the manifest `tableChecksum` = a PC copy's MD5 (LU identity work). Tables Table Manager rewrites for the BASS fix are the exception to check |
| Proxy redraw + encode | Exists | Watch role works; Castcade 4a covers capture, encode, RTMP push. New: an unattended watcher that attaches to a cabinet rather than a match player |
| Sound | Open, the biggest gap | On PCs Castcade taps the player's own sound; impossible on the cabinet. Workaround: the cabinet's line-out / headphone jack into the proxy PC, if the 4KP has one (not known) |
| Cabinet performance | Not measured | Sending is far cheaper than encoding video, but not profiled on the RK3588 |

Bonus: the proxy picks the camera, so the stream can show a desktop view rather than the cabinet's straight-down one.

## Routes that do not work

- **Inputs only, proxy replays the game.** VPX is not deterministic (physics depends on frame timing and script
  timers), so two machines given the same inputs drift apart. That is why Castcade sends physics keyframes.
- **A capture app on the cabinet.** Arcaid Witness runs as the unprivileged `guest` user (uid 12, no capabilities,
  2026-11-16 probe); reading another program's screen needs more, and encoding 4K while VPX draws competes for the
  same chip. Untested, not worth the time.

## The route with no code

Video capture from the cabinet: if the 4KP has a video-out that mirrors the playfield, a 4K-input capture card +
OBS, with the Arcaid board as an OBS browser source (P6). Not known whether the 4KP has that port (owner to check
the back panel, and for audio-out). Otherwise a camera over the playfield, as real-pinball streamers do.

## Order, when picked up

1. Owner checks the cabinet for video-out and audio-out; if present, capture card + OBS + overlay.
2. Prove the proxy half without LU: a castcade-vpx player PC streams to an unattended watcher PC that encodes to a
   Twitch test channel (Castcade work).
3. Ask LU to carry the send-only half behind an off-by-default setting, with the open questions above (outbound
   network, CPU cost, sound).

Open owner question: is the goal "stream my cabinet games" (step 1 is enough) or "let people watch tournament games
on Arcaid" (steps 2-3, plus an Arcaid "watch live" link)?
