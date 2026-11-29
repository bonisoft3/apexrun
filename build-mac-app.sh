#!/usr/bin/env bash
set -euo pipefail

CALLER_PWD="$(pwd)"
APP_DIR_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
MONOREPO_ROOT="$(cd "${APP_DIR_ROOT}/../.." && pwd)"
if [[ -d "${MONOREPO_ROOT}/plugins/omnishell/desktop" ]]; then
  WORK_ROOT="${MONOREPO_ROOT}"
else
  WORK_ROOT="${APP_DIR_ROOT}"
fi

DMG_OUT=""
ZIP_OUT=""
VERSION="${APEXRUN_VERSION:-0.1.0}"

resolve_caller_path() {
  local p="$1"
  if [[ -z "${p}" || "${p}" == /* ]]; then
    echo "${p}"
  else
    echo "${CALLER_PWD}/${p}"
  fi
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --dmg) DMG_OUT="$2"; shift 2 ;;
    --zip) ZIP_OUT="$2"; shift 2 ;;
    --version) VERSION="$2"; shift 2 ;;
    *) echo "Unknown option: $1" >&2; exit 1 ;;
  esac
done

DMG_OUT="$(resolve_caller_path "${DMG_OUT}")"
ZIP_OUT="$(resolve_caller_path "${ZIP_OUT}")"

if [[ -d "/Applications/Xcode.app/Contents/Developer" ]]; then
  export DEVELOPER_DIR="/Applications/Xcode.app/Contents/Developer"
fi

resolve_omnishell() {
  if [[ -n "${OMNISHELL_DIR:-}" && -d "${OMNISHELL_DIR}/desktop" ]]; then
    echo "${OMNISHELL_DIR}"
  elif [[ -d "${MONOREPO_ROOT}/plugins/omnishell/desktop" ]]; then
    echo "${MONOREPO_ROOT}/plugins/omnishell"
  else
    mise where github:bonisoft3/omnishell
  fi
}

OMNISHELL_DIR="$(resolve_omnishell)"
export OMNISHELL_DIR

echo "==> Preparing mechanical native projections, bundle, and .seed-assets..."
cd "${APP_DIR_ROOT}"
deno run -A "${APP_DIR_ROOT}/scripts/prepare-native.ts"

echo "==> Building release native macOS binary (AppKit + Metal + CoreAudio + JavaScriptCore)..."
BUILD_DESKTOP_DIR="${APP_DIR_ROOT}/desktop"
TMP_DESKTOP_STAGE=""
if [[ ! -d "${APP_DIR_ROOT}/../../plugins/omnishell/desktop" ]]; then
  TMP_DESKTOP_STAGE="$(mktemp -d)"
  trap 'rm -rf "${TMP_DESKTOP_STAGE}"' EXIT
  cp -R "${APP_DIR_ROOT}/desktop/." "${TMP_DESKTOP_STAGE}/"
  rm -rf "${TMP_DESKTOP_STAGE}/target"
  python3 -c '
import pathlib, sys
p = pathlib.Path(sys.argv[1]) / "Cargo.toml"
om = sys.argv[2].replace("\\", "/")
s = p.read_text().replace("../../../plugins/omnishell/desktop/", f"{om}/desktop/")
p.write_text(s)
' "${TMP_DESKTOP_STAGE}" "${OMNISHELL_DIR}"
  BUILD_DESKTOP_DIR="${TMP_DESKTOP_STAGE}"
fi

cd "${BUILD_DESKTOP_DIR}"
cargo build --release --bin apexrun

APP_BUNDLE="${APP_DIR_ROOT}/ApexRun.app"
mkdir -p "${APP_BUNDLE}/Contents/MacOS" "${APP_BUNDLE}/Contents/Resources/seed-assets"
cp "${BUILD_DESKTOP_DIR}/target/release/apexrun" "${APP_BUNDLE}/Contents/MacOS/ApexRun"
chmod +x "${APP_BUNDLE}/Contents/MacOS/ApexRun"

if [[ ! -f "${APP_DIR_ROOT}/.seed-assets/manifest.json" ]]; then
  echo "ERROR: ${APP_DIR_ROOT}/.seed-assets/manifest.json is missing" >&2
  exit 1
fi
cp -R "${APP_DIR_ROOT}/.seed-assets/." "${APP_BUNDLE}/Contents/Resources/seed-assets/"

cat > "${APP_BUNDLE}/Contents/Info.plist" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
    <key>CFBundleDevelopmentRegion</key>
    <string>en</string>
    <key>CFBundleDisplayName</key>
    <string>Apex OutRun</string>
    <key>CFBundleExecutable</key>
    <string>ApexRun</string>
    <key>CFBundleIdentifier</key>
    <string>com.bonisoft3.apexrun</string>
    <key>CFBundleInfoDictionaryVersion</key>
    <string>6.0</string>
    <key>CFBundleName</key>
    <string>ApexRun</string>
    <key>CFBundlePackageType</key>
    <string>APPL</string>
    <key>CFBundleShortVersionString</key>
    <string>${VERSION#v}</string>
    <key>CFBundleVersion</key>
    <string>${VERSION#v}</string>
    <key>LSMinimumSystemVersion</key>
    <string>13.0</string>
    <key>NSHighResolutionCapable</key>
    <true/>
    <key>NSSupportsAutomaticGraphicsSwitching</key>
    <false/>
</dict>
</plist>
EOF

codesign --force --deep --sign - "${APP_BUNDLE}"
echo "==> Built ${APP_BUNDLE}"

if [[ -n "${DMG_OUT}" ]]; then
  DMG_DIR="$(dirname "${DMG_OUT}")"
  mkdir -p "${DMG_DIR}"
  DMG_STAGE="$(mktemp -d)"
  cp -R "${APP_BUNDLE}" "${DMG_STAGE}/ApexRun.app"
  ln -s /Applications "${DMG_STAGE}/Applications"
  rm -f "${DMG_OUT}"
  hdiutil create -volname "Apex OutRun" -srcfolder "${DMG_STAGE}" -ov -format UDZO "${DMG_OUT}" >/dev/null
  rm -rf "${DMG_STAGE}"
  echo "==> Built macOS DMG installer: ${DMG_OUT}"
fi

if [[ -n "${ZIP_OUT}" ]]; then
  mkdir -p "$(dirname "${ZIP_OUT}")"
  rm -f "${ZIP_OUT}"
  ditto -c -k --sequesterRsrc --keepParent "${APP_BUNDLE}" "${ZIP_OUT}"
  echo "==> Built macOS ZIP archive: ${ZIP_OUT}"
fi
