#!/bin/sh
# Builds the small app that records Ableton. It is its own app so macOS can ask for audio permission.
# macOS ties that permission to this exact build, so only rebuild when the source changes.
set -e
cd "$(dirname "$0")"
app="build/MCP Sequencer capture.app"
binary="$app/Contents/MacOS/capture"
if [ "$binary" -nt capture.m ] && [ "$binary" -nt Info.plist ]; then
    echo "The capture app is up to date"
    exit 0
fi
mkdir -p "$app/Contents/MacOS"
cp Info.plist "$app/Contents/Info.plist"
clang -fobjc-arc -Wall -mmacosx-version-min=14.2 -framework Foundation -framework CoreAudio capture.m -o "$binary"
codesign -s - -f "$app"
