#!/usr/bin/env bash
# Package macOS dmg + zip for arm64 and x64, and write dist/latest-mac.yml.
#
# Run on macOS after `npm ci`, `npm run bundle:cli`, and `npm run build`.
# hdiutil (needed for dmg) is not available when cross-building on Linux, so
# this script refuses to run anywhere else. CI calls it from .github/workflows/macos-release.yml.
#
# Signing: pass CSC_LINK + CSC_KEY_PASSWORD to sign with a Developer ID
# certificate. Do not export CSC_IDENTITY_AUTO_DISCOVERY=false in that case —
# electron-builder then ignores CSC_LINK and ships an unsigned app. With no
# certificate, this script sets CSC_IDENTITY_AUTO_DISCOVERY=false itself.
set -euo pipefail
cd "$(dirname "$0")/.."

# Validates the optional secrets and, only when they are absent, exports
# CSC_IDENTITY_AUTO_DISCOVERY=false. When CSC_LINK is set it unsets that variable.
# Assign then eval: `eval "$(false)"` does not trip `set -e`, so a rejected
# secret set would otherwise continue and die later as an unbound variable.
sign_env="$(node scripts/mac-signing-env.mjs --shell)"
eval "$sign_env"
if [[ -n "${CSC_LINK:-}" && "${CSC_IDENTITY_AUTO_DISCOVERY:-}" == "false" ]]; then
  echo "build-mac: CSC_IDENTITY_AUTO_DISCOVERY=false makes electron-builder ignore CSC_LINK. Unset it to sign." >&2
  exit 1
fi
if [[ "${MAC_SIGN_STATUS}" == "unsigned" ]]; then
  echo "build-mac: UNSIGNED — no CSC_LINK. CSC_IDENTITY_AUTO_DISCOVERY=false (auto-update will not work)."
else
  echo "build-mac: signed (${MAC_NOTARIZE_STATUS})."
fi

if [[ "$(uname -s)" != "Darwin" ]]; then
  echo "build-mac: must run on macOS — dmg needs hdiutil." >&2
  exit 1
fi
if [[ ! -f vendor/autodev-cli/bin/autodev.js ]]; then
  echo "build-mac: vendor/autodev-cli is missing — run npm run bundle:cli first." >&2
  exit 1
fi
if [[ ! -d out/main ]]; then
  echo "build-mac: out/ is missing — run npm run build first." >&2
  exit 1
fi

# Same flags as package.json `dist:mac`, plus dmg (hdiutil is available here).
# --publish never does not upload. electron-builder still writes latest-mac.yml
# when a publish provider is configured; write-mac-feed.mjs fills it in if not,
# and refuses to replace a feed that already names every zip.
npx electron-builder --mac dmg zip --x64 --arm64 --publish never -c.npmRebuild=false
node scripts/write-mac-feed.mjs dist

# Env vars only say we asked to sign. A certificate that is not a Developer ID
# makes electron-builder warn and still emit an unsigned app. Refuse that.
if [[ "${MAC_SIGN_STATUS}" == "signed" ]]; then
  apps=()
  while IFS= read -r app; do
    apps+=("$app")
  done < <(find dist -type d -name '*.app' -print)
  if [[ ${#apps[@]} -eq 0 ]]; then
    echo "build-mac: CSC_LINK was set but no .app was produced" >&2
    exit 1
  fi
  for app in "${apps[@]}"; do
    if ! codesign --verify --deep --strict "$app"; then
      echo "build-mac: ${app} is not signed. electron-builder ignored the certificate." >&2
      exit 1
    fi
  done
fi

shopt -s nullglob
missing=0
for pattern in 'dist/*-arm64-mac.dmg' 'dist/*-x64-mac.dmg' 'dist/*-arm64-mac.zip' 'dist/*-x64-mac.zip'; do
  files=($pattern)
  if [[ ${#files[@]} -eq 0 ]]; then
    echo "build-mac: missing $pattern" >&2
    missing=1
  fi
done
if [[ ! -f dist/latest-mac.yml ]]; then
  echo "build-mac: dist/latest-mac.yml was not written" >&2
  missing=1
else
  grep -q 'arm64-mac.zip' dist/latest-mac.yml || { echo "build-mac: latest-mac.yml has no arm64 zip" >&2; missing=1; }
  grep -q 'x64-mac.zip' dist/latest-mac.yml || { echo "build-mac: latest-mac.yml has no x64 zip" >&2; missing=1; }
fi
if [[ "$missing" -ne 0 ]]; then
  ls -la dist >&2 || true
  exit 1
fi
echo "build-mac: dmg + zip + latest-mac.yml are in dist/"
ls -lh dist/*-mac.dmg dist/*-mac.zip dist/latest-mac.yml
