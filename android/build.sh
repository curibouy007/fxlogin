#!/usr/bin/env bash
# Builds Claude Trader APK with the plain Android build tools (no Gradle).
set -euo pipefail
cd "$(dirname "$0")"
SDK=${ANDROID_HOME:-/root/android-sdk}; BT=$SDK/build-tools/35.0.0; JAR=$SDK/platforms/android-35/android.jar
rm -rf build && mkdir -p build/res build/classes build/dex
"$BT/aapt2" compile --dir res -o build/res/res.zip
"$BT/aapt2" link -o build/base.apk -I "$JAR" --manifest AndroidManifest.xml -A assets build/res/res.zip --java build/gen
javac -source 11 -target 11 -classpath "$JAR" -d build/classes $(find src build/gen -name '*.java') 2>&1 | grep -v -E 'bootstrap|options|^warning|^1 warning' || true
"$BT/d8" --lib "$JAR" --min-api 24 --output build/dex $(find build/classes -name '*.class')
cp build/base.apk build/unsigned.apk && (cd build/dex && zip -q ../unsigned.apk classes.dex)
"$BT/zipalign" -f -p 4 build/unsigned.apk build/aligned.apk
KS=${KEYSTORE:-$HOME/.claude-trader.keystore}
[ -f "$KS" ] || keytool -genkeypair -keystore "$KS" -storepass android -keypass android -alias trader -keyalg RSA -keysize 2048 -validity 10000 -dname "CN=Claude Trader" >/dev/null 2>&1
"$BT/apksigner" sign --ks "$KS" --ks-pass pass:android --key-pass pass:android --out build/ClaudeTrader.apk build/aligned.apk
"$BT/apksigner" verify build/ClaudeTrader.apk && echo "Built $(pwd)/build/ClaudeTrader.apk"
