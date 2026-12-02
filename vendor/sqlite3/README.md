# sqlite3's native binary (X6)

`sqlite3-v<version>-napi-v6-linux-x64.tar.gz` is the file the sqlite3 package's
own install step (`prebuild-install`) would otherwise download from GitHub's
release CDN. A failed download failed deploys (2026-08-12; three times on
2026-12-01), so the production image and the CI test job install it from here,
through `npm_config_sqlite3_local_prebuilds` (Dockerfile stage 3,
`.github/workflows/deploy.yml`). The Docker build's tsc stage runs no install
scripts at all.

It is the release's file, byte for byte: `SHA256SUMS` matches the digest GitHub
publishes for the asset.

## When sqlite3's version changes

`src/__tests__/vendor-sqlite3.test.ts` fails until this folder matches
`package-lock.json`. To update, for version `X.Y.Z`:

1. Download `sqlite3-vX.Y.Z-napi-v6-linux-x64.tar.gz` from
   https://github.com/TryGhost/node-sqlite3/releases/tag/vX.Y.Z
   (if the package's `binary.napi_versions` no longer tops out at 6, use the
   highest one it lists).
2. Check its sha256 against the asset's digest:
   `gh api repos/TryGhost/node-sqlite3/releases/tags/vX.Y.Z --jq '.assets[] | .name + " " + .digest'`
3. Replace the old file, and its line in `SHA256SUMS`.
