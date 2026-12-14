// Versions are pinned deliberately. This app is built once on a laptop and
// sideloaded; a floating version that silently upgrades is the sort of thing
// that turns "rebuild the APK" into an afternoon.
//
// AGP 8.5.2 needs Gradle 8.7 or newer. The wrapper in gradle/wrapper pins
// exactly that and fetches it on first use, so nothing has to be installed by
// hand — `npm run apk` works on a machine with only Java and the Android SDK.
plugins {
    id("com.android.application") version "8.5.2" apply false
    id("org.jetbrains.kotlin.android") version "1.9.24" apply false
}
