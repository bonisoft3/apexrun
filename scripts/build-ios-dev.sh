#!/usr/bin/env bash
set -euo pipefail

APP_DIR_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
MONOREPO_ROOT="$(cd "${APP_DIR_ROOT}/../.." && pwd)"
OUT_DIR="${1:-${APP_DIR_ROOT}/dist/release}"
VERSION="${APEXRUN_VERSION:-0.1.0}"
VER_CLEAN="${VERSION#v}"

mkdir -p "${OUT_DIR}"
OUT_DIR="$(cd "${OUT_DIR}" && pwd)"

if [[ -d "/Applications/Xcode.app/Contents/Developer" ]]; then
  export DEVELOPER_DIR="/Applications/Xcode.app/Contents/Developer"
fi

if [[ -z "${OMNISHELL_DIR:-}" ]]; then
  if [[ -d "${MONOREPO_ROOT}/plugins/omnishell/desktop" ]]; then
    OMNISHELL_DIR="${MONOREPO_ROOT}/plugins/omnishell"
  else
    OMNISHELL_DIR="$(mise where github:bonisoft3/omnishell)"
  fi
fi
export OMNISHELL_DIR

cd "${APP_DIR_ROOT}"
deno run -A "${APP_DIR_ROOT}/scripts/prepare-native.ts"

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
p.write_text(p.read_text().replace("../../../plugins/omnishell/desktop/", f"{om}/desktop/"))
' "${TMP_DESKTOP_STAGE}" "${OMNISHELL_DIR}"
  BUILD_DESKTOP_DIR="${TMP_DESKTOP_STAGE}"
fi

write_ios_plist() {
  local plist_path="$1"
  cat > "${plist_path}" <<EOF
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
    <string>com.bonisoft3.apexrun.ios</string>
    <key>CFBundleInfoDictionaryVersion</key>
    <string>6.0</string>
    <key>CFBundleName</key>
    <string>ApexRun</string>
    <key>CFBundlePackageType</key>
    <string>APPL</string>
    <key>CFBundleShortVersionString</key>
    <string>${VER_CLEAN}</string>
    <key>CFBundleVersion</key>
    <string>1</string>
    <key>LSRequiresIPhoneOS</key>
    <true/>
    <key>MinimumOSVersion</key>
    <string>17.0</string>
    <key>UIDeviceFamily</key>
    <array>
        <integer>1</integer>
        <integer>2</integer>
    </array>
    <key>UILaunchScreen</key>
    <dict/>
    <key>UIRequiredDeviceCapabilities</key>
    <array>
        <string>arm64</string>
        <string>metal</string>
    </array>
    <key>UIRequiresFullScreen</key>
    <true/>
    <key>UIStatusBarHidden</key>
    <true/>
    <key>UISupportedInterfaceOrientations</key>
    <array>
        <string>UIInterfaceOrientationLandscapeLeft</string>
        <string>UIInterfaceOrientationLandscapeRight</string>
    </array>
    <key>UISupportedInterfaceOrientations~ipad</key>
    <array>
        <string>UIInterfaceOrientationLandscapeLeft</string>
        <string>UIInterfaceOrientationLandscapeRight</string>
    </array>
</dict>
</plist>
EOF
}

RUSTUP_BIN="$(dirname "$(rustup which cargo)")"
cd "${BUILD_DESKTOP_DIR}"

# 1. iOS Simulator bundle (aarch64-apple-ios-sim)
SIM_SDK="$(xcrun --sdk iphonesimulator --show-sdk-path)"
PATH="${RUSTUP_BIN}:${PATH}" SDKROOT="${SIM_SDK}" IPHONEOS_DEPLOYMENT_TARGET=17.0 \
  cargo build --release --target aarch64-apple-ios-sim --bin apexrun

SIM_APP="${APP_DIR_ROOT}/ApexRun-iOS.app"
rm -rf "${SIM_APP}"
mkdir -p "${SIM_APP}"
cp "${BUILD_DESKTOP_DIR}/target/aarch64-apple-ios-sim/release/apexrun" "${SIM_APP}/ApexRun"
chmod +x "${SIM_APP}/ApexRun"
cp -R "${APP_DIR_ROOT}/.seed-assets" "${SIM_APP}/seed-assets"
write_ios_plist "${SIM_APP}/Info.plist"
codesign --force --sign - "${SIM_APP}"

SIM_ZIP="${OUT_DIR}/apexrun-${VER_CLEAN}-ios-sim-arm64.app.zip"
rm -f "${SIM_ZIP}"
ditto -c -k --sequesterRsrc --keepParent "${SIM_APP}" "${SIM_ZIP}"
echo "==> Built iOS Simulator bundle: ${SIM_ZIP}"

# 2. Unsigned iOS Device IPA for Developer Mode sideloading (aarch64-apple-ios)
IOS_SDK="$(xcrun --sdk iphoneos --show-sdk-path)"
PATH="${RUSTUP_BIN}:${PATH}" SDKROOT="${IOS_SDK}" IPHONEOS_DEPLOYMENT_TARGET=17.0 \
  cargo build --release --target aarch64-apple-ios --bin apexrun

IPA_STAGE="$(mktemp -d)"
mkdir -p "${IPA_STAGE}/Payload/ApexRun.app"
cp "${BUILD_DESKTOP_DIR}/target/aarch64-apple-ios/release/apexrun" "${IPA_STAGE}/Payload/ApexRun.app/ApexRun"
chmod +x "${IPA_STAGE}/Payload/ApexRun.app/ApexRun"
cp -R "${APP_DIR_ROOT}/.seed-assets" "${IPA_STAGE}/Payload/ApexRun.app/seed-assets"
write_ios_plist "${IPA_STAGE}/Payload/ApexRun.app/Info.plist"

DEV_IPA="${OUT_DIR}/apexrun-${VER_CLEAN}-ios-dev.ipa"
rm -f "${DEV_IPA}"
(cd "${IPA_STAGE}" && zip -qry "${DEV_IPA}" Payload)
rm -rf "${IPA_STAGE}"
echo "==> Built Developer Mode sideload IPA: ${DEV_IPA}"
