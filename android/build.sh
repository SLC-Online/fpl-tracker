#!/bin/zsh
# Build the FPL Sorted Android app (release APK) and copy it to ~/Projects/fpl-sorted/exports/fpl-sorted.apk
# and Dropbox/FPL Sorted/fpl-sorted.apk (so the phone can fetch it). The app shows the live site's My Team page
# and keeps its own offline copy of the data (OfflineStore.kt), so a rebuild is only needed when the app shell
# changes, not when the site does. Signed with ~/.android/debug.keystore (backed up by the nightly job):
# keep using it, or a new build won't install over the old one.
set -euo pipefail
export JAVA_HOME="/opt/homebrew/opt/openjdk@17" ANDROID_HOME="$HOME/Library/Android/sdk"
cd "${0:A:h}"
./gradlew -q assembleRelease
APK=app/build/outputs/apk/release/app-release.apk
mkdir -p "$HOME/Projects/fpl-sorted/exports" "$HOME/Library/CloudStorage/Dropbox/FPL Sorted"
cp "$APK" "$HOME/Projects/fpl-sorted/exports/fpl-sorted.apk"
cp "$APK" "$HOME/Library/CloudStorage/Dropbox/FPL Sorted/fpl-sorted.apk"
ls -la "$HOME/Projects/fpl-sorted/exports/fpl-sorted.apk"
