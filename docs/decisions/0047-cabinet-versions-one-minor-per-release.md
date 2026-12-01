---
status: accepted
date: 2026-11-28
deciders: owner (ruling 2026-11-28)
supersedes:
superseded-by:
---

# Cabinet Witness versions: unreleased work rides one next version, builds tell iterations apart

Built (cabinet 1.2.0, 2026-11-29). Closes W111. Amended by ADR 0049: test
builds are uploaded too, to Test builds only; a stick is no longer needed.

## Context

The cabinet app's branches each took a version of their own while nothing was
released: 1.1.2 (Midnight Madness evidence), 1.2.0 (cabinet frames, W132.4)
and 1.3.0 (shared players, W131.5) were stacked on top of GA 1.1.1. The owner
asked why the minor went from 1.1 to 1.3 when none of it had been tested, let
alone released.

The self-update has one hard edge (W111): the server offers a release only to a
cabinet on a lower version, and the cabinet takes only a higher one. A version
that has reached Test builds or Everyone can never be offered again, whatever
its build number.

## Decision

- **Semver for the cabinet app.** Work that has not been released never gets a
  version of its own. Everything since the last release rides the next logical
  minor (new features or functionality) or patch (fixes only).
- **Iterations are build numbers** (`kBuildNumber` in `AppConfig.h`), handed out
  by stick: the tile replaces a running beacon of the same version and another
  build, so hand installs need no version bump.
- **Only the approved build of a version is uploaded**, once, at Super Admin ->
  Witness releases. The tag `vX.Y.Z` goes on that build's commit; earlier signed
  files are kept as `-bN`.
- A fix found after a release is the next patch (1.2.1), never a re-upload.

## Consequences

- 1.1.2, 1.2.0 and 1.3.0 became one 1.2.0. Build 2 failed on the owner's 4KP
  (the DMD picture never decoded), build 3 fixed it, and only build 3 was
  uploaded (2026-11-29, Everyone).
- W111's option (b) (the cabinet reports its build, the offer compares builds)
  is not needed: Test builds and Everyone only ever see a final build.
