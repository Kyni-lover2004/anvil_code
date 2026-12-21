#!/usr/bin/env bash
# Builds an optimized stable Anvil Code.app bundle (with browser & office engine channels
# enabled and full macOS TCC privacy descriptions in Info.plist) and ad-hoc signs it.
set -euo pipefail

DESKTOP_DIR="$(cd "$(dirname "$0")/../../.." && pwd)"
REPO_DIR="$(cd "$DESKTOP_DIR/../.." && pwd)"
export OPENCODE_RUNE_VERSION="${OPENCODE_RUNE_VERSION:-2.5.1}"
APP_DIR="${ANVIL_APP_DIR:-$(cd "$DESKTOP_DIR/../../.." && pwd)/Anvil Code.app}"
PROFILE="${ANVIL_CARGO_PROFILE:-release-thin}"
GHOSTTY_LIB="${GHOSTTY_VT_LIB:-$HOME/.cache/seer/ghostty-vt/ghostty-83fb95624b04-aarch64-apple-darwin-releasefast/libghostty-vt.a}"
ICON_SRC="$DESKTOP_DIR/apps/desktop/assets/icon-prod/icon.icns"

export PATH="$HOME/.cargo/bin:$PATH"
export OPENCODE_RUNE_BUNDLE_I18N=1
export OPENCODE_RUNE_BUILD_CHANNEL="${OPENCODE_RUNE_BUILD_CHANNEL:-stable}"
export OPENCODE_RUNE_BUNDLE_ID="${OPENCODE_RUNE_BUNDLE_ID:-com.anvilcode.desktop}"
export OPENCODE_RUNE_WINDOW_TITLE="${OPENCODE_RUNE_WINDOW_TITLE:-Anvil Code}"
export OPENCODE_RUNE_URL_SCHEME="${OPENCODE_RUNE_URL_SCHEME:-anvilcode}"
if [[ -z "${OPENCODE_RUNE_COMMIT:-}" ]]; then
  OPENCODE_RUNE_COMMIT="$(git -C "$REPO_DIR" rev-parse HEAD 2>/dev/null || true)"
fi
export OPENCODE_RUNE_COMMIT
[[ "$OPENCODE_RUNE_COMMIT" =~ ^[a-fA-F0-9]{40}$ ]] || { echo "Missing build commit" >&2; exit 1; }
CLI_VERSION="${ANVIL_CLI_VERSION:-$OPENCODE_RUNE_VERSION-anvil.3.g${OPENCODE_RUNE_COMMIT:0:12}}"
if [[ -f "$GHOSTTY_LIB" ]]; then
  export GHOSTTY_VT_LIB="$GHOSTTY_LIB"
else
  unset GHOSTTY_VT_LIB || true
fi

CLI_BUILD_ARGS=(--single --skip-install --skip-web-ui)
if [[ "${CI:-}" != "true" && "${ANVIL_SKIP_RIPGREP:-1}" == "1" ]]; then
  CLI_BUILD_ARGS+=(--skip-ripgrep)
fi

cd "$REPO_DIR/packages/cli"
OPENCODE_CHANNEL="anvil" OPENCODE_VERSION="$CLI_VERSION" bun run script/build.ts "${CLI_BUILD_ARGS[@]}"
CLI_BIN="$REPO_DIR/packages/cli/dist/cli-darwin-$(uname -m | sed 's/aarch64/arm64/;s/x86_64/x64/')/bin/opencode"

CARGO_BUILD_ARGS=(build --profile "$PROFILE" -p opencode-desktop --no-default-features --features "knobs,office")
if [[ "${CI:-}" != "true" && "${ANVIL_CARGO_OFFLINE:-1}" != "0" ]]; then
  CARGO_BUILD_ARGS+=(--offline)
fi

cd "$DESKTOP_DIR"
cargo "${CARGO_BUILD_ARGS[@]}"

BIN_DIR="$DESKTOP_DIR/target/$PROFILE"
mkdir -p "$APP_DIR/Contents/MacOS" "$APP_DIR/Contents/Resources"
cp "$BIN_DIR/opencode-desktop" "$APP_DIR/Contents/MacOS/opencode-desktop"
cp "$ICON_SRC" "$APP_DIR/Contents/Resources/icon.icns"
cp "$CLI_BIN" "$APP_DIR/Contents/Resources/opencode-cli"
chmod 755 "$APP_DIR/Contents/Resources/opencode-cli"
printf '%s\n' "$CLI_VERSION" > "$APP_DIR/Contents/Resources/opencode-cli.version"

printf '%s\n' "$OPENCODE_RUNE_COMMIT" > "$APP_DIR/Contents/Resources/anvil-commit"
cat > "$APP_DIR/Contents/Info.plist" <<'PLIST'
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleDevelopmentRegion</key>
  <string>en</string>
  <key>CFBundleDisplayName</key>
  <string>Anvil Code</string>
  <key>CFBundleExecutable</key>
  <string>opencode-desktop</string>
  <key>CFBundleIconFile</key>
  <string>icon.icns</string>
  <key>CFBundleIdentifier</key>
  <string>com.anvilcode.desktop</string>
  <key>CFBundleInfoDictionaryVersion</key>
  <string>6.0</string>
  <key>CFBundleName</key>
  <string>Anvil Code</string>
  <key>CFBundlePackageType</key>
  <string>APPL</string>
  <key>CFBundleShortVersionString</key>
  <string>0.1.0</string>
  <key>CFBundleVersion</key>
  <string>1</string>
  <key>LSApplicationCategoryType</key>
  <string>public.app-category.developer-tools</string>
  <key>LSMinimumSystemVersion</key>
  <string>13.0</string>
  <key>NSHighResolutionCapable</key>
  <true/>
  <key>NSLocalNetworkUsageDescription</key>
  <string>Anvil Code connects to devices on your local network for SSH servers you add, commands you run in terminals, and sites you open in the browser pane.</string>
  <key>NSMicrophoneUsageDescription</key>
  <string>Anvil Code uses the microphone when you dictate prompts or join voice sessions.</string>
  <key>NSCameraUsageDescription</key>
  <string>Anvil Code uses the camera only when a website you open in the browser pane requests camera access.</string>
  <key>NSDesktopFolderUsageDescription</key>
  <string>Anvil Code accesses files on your Desktop for projects you open and commands agents run there.</string>
  <key>NSDocumentsFolderUsageDescription</key>
  <string>Anvil Code accesses files in your Documents folder for projects you open and commands agents run there.</string>
  <key>NSDownloadsFolderUsageDescription</key>
  <string>Anvil Code accesses files in your Downloads folder for projects you open and browser downloads.</string>
  <key>NSNetworkVolumesUsageDescription</key>
  <string>Anvil Code accesses files on network volumes for projects you open there.</string>
  <key>NSRemovableVolumesUsageDescription</key>
  <string>Anvil Code accesses files on removable volumes for projects you open there.</string>
  <key>NSAppleEventsUsageDescription</key>
  <string>Anvil Code sends Apple Events when you ask an agent to automate macOS applications via Computer Use.</string>
  <key>NSScreenCaptureUsageDescription</key>
  <string>Anvil Code captures screenshots when you ask an agent to inspect windows on your screen via Computer Use.</string>
</dict>
</plist>
PLIST

plutil -replace CFBundleShortVersionString -string "$OPENCODE_RUNE_VERSION" "$APP_DIR/Contents/Info.plist"
plutil -replace CFBundleVersion -string "${ANVIL_BUILD_NUMBER:-1}" "$APP_DIR/Contents/Info.plist"
plutil -lint "$APP_DIR/Contents/Info.plist" >/dev/null
codesign --force --deep --sign - "$APP_DIR"
codesign --verify --deep --strict "$APP_DIR"
echo "Packaged and signed: $APP_DIR"
