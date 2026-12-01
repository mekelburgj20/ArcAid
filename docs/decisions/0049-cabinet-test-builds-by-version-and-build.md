---
status: accepted
date: 2026-11-30
deciders: owner (ruling 2026-11-30)
supersedes:
superseded-by:
---

# Cabinet test builds go through the update channel: a release is a version and a build

Built: server v2.298.0, cabinet 1.4.0 (W134). Amends ADR 0040 (what a release signature covers) and ADR
0047 (only the approved build of a version is uploaded).

## Context

ADR 0047 hands out in-development builds by USB stick, because a cabinet takes
only a higher VERSION: a second upload of one version never reaches a cabinet
already on it. Each stick trip means powering the cabinet off, and the cabinet's
Table Manager refuses program files. The owner asked for test builds through
the update channel instead (2026-11-30).

Three hazards decide the design:

1. The signature covers `AW1 <version>\n` + the ELF, not the build. Offering
   several builds of one version under it would let a wrong or compromised
   server present an older signed build as a newer one.
2. A cabinet puts a version on its skip list FOR GOOD when a download does not
   verify. Cabinets up to 1.3.0 ask for a version only, and the server decided
   the release separately for the record (size, signature) and for the
   download. A build published between the two would fail the check and lock
   that cabinet out of the version.
3. A file labelled with the wrong build would reinstall for ever: the cabinet
   keeps reporting the build it really is and keeps being offered the label.

## Decision

**A release is `(version, build)`**, `build` a whole number 1 to 9999. Releases
uploaded before this have build 0. Ordering is version first, then build.

**The build number is in the file.** Every build from 1.4.0 carries the ASCII
text `AW-BUILD-ID[<version>+<build>]` exactly once (made from `kAppVersion` and
`kBuildNumber`). The signing tool, the server at upload and the cabinet before
it installs each find the full pattern
`AW-BUILD-ID\[(\d+\.\d+\.\d+)\+(\d+)\]` and refuse a file with none, with more
than one, or with another version or build. Nobody types a build number: the
server reads it from the file.

**Two signatures, one key.** Both are Ed25519 with the existing release key:

- `AW1` over `"AW1 <version>\n"` + ELF: for cabinets up to 1.3.x.
- `AW2` over `"AW2 <version> <build>\n"` + ELF: for cabinets from 1.4.0, which
  verify ONLY `AW2`. An older build can never pass as a newer one.

The signing tool writes both as two lines, `AW1 <base64>` and `AW2 <base64>`;
the upload takes both and the server verifies both.

**What the cabinet reports.** From 1.4.0, every call that sends `v=<version>`
about the RUNNING build (check-in, heartbeat, tile) also sends `b=<build>`, and
the heartbeat sends `stagedBuild=<n>` with `staged=<version>`. A report with
`v` and no `b` clears the stored build: the cabinet was rolled back.

**The offer rule** (still one pure function, `offeredRelease`): among the
releases this cabinet may have (`stable`, plus `beta` with Test builds on), the
highest `(version, build)` that is newer than what it runs. Newer = a higher
version, or the same version with a higher build WHEN the cabinet reported its
build. A cabinet that reports no build is judged by version alone, as before.
The answer stays `update=<version>`; a cabinet that reported a build also gets
`updateBuild=<build>`.

**Fetching it.**

- From 1.4.0 the cabinet sends `v=<offered version>&build=<offered build>` on
  `/witness/app/release` and `/witness/app/download`; each answers 404 unless
  that exact pair is its offer now, and the record adds `build` and `sig2`
  (the AW2 signature). A 404 is "no longer offered", never a failed check.
- A cabinet that sends no `build` gets its offered build's record, and the
  server remembers that build for it (one hour, in memory). Its download is
  served ONLY from that memory, while the build still exists and is still in a
  channel it may have; otherwise 404. It never gets a file that does not match
  the record it was given (hazard 2).

**What the cabinet remembers is per build.** The skip list, the retry record
and the staged record name `<version>+<build>`. A plain `<version>` written by
an older app reads as build 0 and never blocks a build of 1 or more.

**Channels.** Draft goes to nobody; Test builds (`beta`) carries any number of
builds of a version; Everyone (`stable`) carries ONE build of a version, ever:

- a version that has been on Everyone takes no new build (the next fix is the
  next version), and no other build of it can go to Everyone;
- a build goes to Everyone only when no higher build of that version has ever
  been on Test builds (a cabinet never goes back a build);
- a new upload must be higher than every build of that version that has been
  on Test builds or Everyone.

These survive deleting a release: the highest published build and the released
build of each version are kept in their own table.

## Consequences

- No stick is needed to start: a cabinet on 1.3.0 takes 1.4.0 build 1 from Test
  builds by version, and from then on takes later builds of 1.4.0.
- ADR 0047 still holds for numbering (unreleased work rides one next version;
  iterations are builds). What changes is that a test build may be uploaded,
  to Test builds only.
- Every cabinet with Test builds on gets every test build, not only the
  owner's. The switch is the player's own and off by default.
- A player who turns Test builds off keeps the build they have until the
  approved build (the same or higher) reaches Everyone.
- The server still is not what is trusted: it can withhold an update, not
  forge or roll back one on a cabinet from 1.4.0.
- A build handed out by stick is not recorded here. If one is ever used again,
  its number must not be reused for an upload.
