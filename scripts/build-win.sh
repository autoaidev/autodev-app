#!/usr/bin/env bash
# Build the Windows NSIS installer on Linux/macOS via the official electron-builder
# wine image (the host cannot run the 32-bit rcedit step without wine32).
# Assumes `npm run build` has already produced out/. Output: dist/AutoDev Setup <ver>.exe
set -euo pipefail
cd "$(dirname "$0")/.."

if ! command -v docker >/dev/null; then
  echo "docker is required to cross-build the Windows target on this host." >&2
  exit 1
fi

# npmRebuild=false: node-gyp cannot cross-compile, and node-pty ships Windows prebuilds
# (N-API, so they fit any Electron). The Linux build/Release left by `npm run dist` is
# kept out of the package by `win.files` in electron-builder.yml.
#
# The container runs as root (wine + /root caches need it), so anything it writes
# into the bind mount (dist/, node_modules/node-pty/build from the native rebuild,
# ...) would come back root-owned and break the next host `npm run dist` (gyp
# EACCES). Hand every root-owned file back to the invoking user from INSIDE the
# container (no host sudo needed), even when the build fails.
HOST_UID="$(id -u)"; HOST_GID="$(id -g)"
docker run --rm \
  -e HOST_UID="$HOST_UID" -e HOST_GID="$HOST_GID" \
  -v "$PWD":/project \
  -v "$HOME/.cache/electron":/root/.cache/electron \
  -v "$HOME/.cache/electron-builder":/root/.cache/electron-builder \
  electronuserland/builder:wine \
  /bin/bash -c 'cd /project && { npx electron-builder --win -c.npmRebuild=false; rc=$?; find /project /root/.cache/electron /root/.cache/electron-builder -xdev -user 0 -exec chown -h "$HOST_UID:$HOST_GID" {} + 2>/dev/null; exit $rc; }'

# Belt and braces (needs passwordless sudo; harmless otherwise).
if command -v sudo >/dev/null; then sudo -n chown -R "$HOST_UID:$HOST_GID" dist node_modules/node-pty/build 2>/dev/null || true; fi
echo "✓ Windows installer in dist/"
ls -lh dist/*.exe 2>/dev/null || true
