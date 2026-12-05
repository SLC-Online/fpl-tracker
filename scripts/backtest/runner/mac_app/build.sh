#!/bin/bash
# Build FPL Backtest.app and install it in /Applications.
set -euo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
TRACKER="$(cd "$HERE/../../../.." && pwd)"
NAME="FPL Backtest"
BUILD="$HERE/build"; APP="$BUILD/$NAME.app"
export DEVELOPER_DIR="${DEVELOPER_DIR:-/Applications/Xcode.app/Contents/Developer}"
rm -rf "$BUILD"; mkdir -p "$APP/Contents/MacOS" "$APP/Contents/Resources"
ICON="$TRACKER/../fpl_project/mac_app/AppIcon.icon"
xcrun actool "$ICON" --compile "$APP/Contents/Resources" --platform macosx --minimum-deployment-target 13.0 \
  --app-icon AppIcon --output-partial-info-plist "$BUILD/icon.plist" --errors >/dev/null
xcrun swiftc -O -swift-version 5 -target arm64-apple-macos13.0 -framework Cocoa -framework WebKit \
  "$HERE/FPLBacktest.swift" -o "$APP/Contents/MacOS/$NAME"
sed -e "s|__TRACKER_DIR__|$TRACKER|" -e "s|__NODE__|$(command -v node)|" "$HERE/Info.plist" > "$APP/Contents/Info.plist"
plutil -lint -s "$APP/Contents/Info.plist"
codesign --force --deep --sign - "$APP"
rm -rf "/Applications/$NAME.app"; ditto "$APP" "/Applications/$NAME.app"
/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister -f "/Applications/$NAME.app"
echo "Installed /Applications/$NAME.app"
