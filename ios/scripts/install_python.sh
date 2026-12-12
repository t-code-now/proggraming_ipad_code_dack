#!/bin/bash
# Xcode build phase: copy the Python standard library into the app and turn its binary
# modules into signed frameworks (iOS only loads code from frameworks).
set -e
source "$PROJECT_DIR/Python.xcframework/build/utils.sh"
# CI builds unsigned: sign the module frameworks ad hoc. Sideloadly / AltStore re-sign everything.
if [ -z "$EXPANDED_CODE_SIGN_IDENTITY" ]; then
    export EXPANDED_CODE_SIGN_IDENTITY="-"
fi
install_python Python.xcframework
# Trim parts of the standard library an iPad app never uses (tests, GUI toolkits).
LIB="$CODESIGNING_FOLDER_PATH/python/lib/$(ls -1 "$CODESIGNING_FOLDER_PATH/python/lib" | grep -E '^python3\.[0-9]+$')"
rm -rf "$LIB/test" "$LIB/idlelib" "$LIB/tkinter" "$LIB/turtledemo" "$LIB/__phello__"
find "$CODESIGNING_FOLDER_PATH/python" -name "__pycache__" -type d -prune -exec rm -rf {} +
