plugins {
    id("com.android.application")
    id("org.jetbrains.kotlin.android")
}

// The release keystore sits beside the project so a rebuilt APK installs over
// the previous one instead of being refused as a different app. It is not a
// secret: this is a sideloaded ward utility. Missing, the build still works,
// signed with the debug key.
val keystoreFile = rootProject.file("keystore/gestureos.jks")
val hasKeystore = keystoreFile.exists()

/**
 * The web app ships inside the APK and WebViewAssetLoader serves it back over
 * https, so opening the app needs no address and no network round trip.
 *
 * Two apps from one codebase:
 *   nurse    the pages without MediaPipe: small, for staff phones.
 *   bedside  the pages plus MediaPipe's files (~27 MB), so a phone propped at a
 *            bed recognises hands with no internet at all.
 */
fun stage(name: String, withVision: Boolean) = tasks.register<Sync>("stageWeb${name.replaceFirstChar { it.uppercase() }}") {
    from(rootProject.file("../pc-app/public")) {
        exclude("404.html", "sw.js", "manifest.webmanifest")
        if (!withVision) exclude("vendor/tasks-vision/**")
    }
    into(layout.buildDirectory.dir("generated/web/$name"))
}
val stageNurse = stage("nurse", withVision = false)
val stageBedside = stage("bedside", withVision = true)

android {
    namespace = "com.gestureos.receiver"
    compileSdk = 34

    defaultConfig {
        minSdk = 22
        targetSdk = 34
        versionCode = 2
        versionName = "2.0.0"
        resourceConfigurations += listOf("en")
    }

    flavorDimensions += "role"
    productFlavors {
        create("nurse") {
            dimension = "role"
            // Same id as 1.x, so installed nurse phones upgrade in place.
            applicationId = "com.gestureos.receiver"
            resValue("string", "app_name", "GestureOS Nurse")
        }
        create("bedside") {
            dimension = "role"
            applicationId = "com.gestureos.bedside"
            resValue("string", "app_name", "GestureOS Bedside")
        }
    }

    signingConfigs {
        if (hasKeystore) {
            create("release") {
                storeFile = keystoreFile
                storePassword = "gestureos"
                keyAlias = "gestureos"
                keyPassword = "gestureos"
            }
        }
    }

    buildTypes {
        release {
            // Off: the app is a few hundred lines of Kotlin; shrinking saves
            // nothing worth a reflection failure that shows up on a night shift.
            isMinifyEnabled = false
            isShrinkResources = false
            signingConfig = signingConfigs.getByName(if (hasKeystore) "release" else "debug")
        }
        debug {
            applicationIdSuffix = ".debug"
            versionNameSuffix = "-debug"
        }
    }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }
    kotlinOptions { jvmTarget = "17" }

    buildFeatures {
        viewBinding = true
        buildConfig = true
    }

    // Plain directories plus an explicit task order below: handing AGP a task
    // provider here resolves too early, and the APK ships with no pages while
    // the build still passes.
    sourceSets["nurse"].assets.srcDir(layout.buildDirectory.dir("generated/web/nurse"))
    sourceSets["bedside"].assets.srcDir(layout.buildDirectory.dir("generated/web/bedside"))

    androidResources {
        // The model and wasm are already compressed; deflating them again only
        // slows the first load.
        noCompress += listOf("task", "wasm")
    }

    packaging {
        resources.excludes += setOf("META-INF/*.kotlin_module", "kotlin/**", "DebugProbesKt.bin")
    }
}

tasks.named("preBuild") { dependsOn(stageNurse, stageBedside) }

dependencies {
    implementation("androidx.core:core-ktx:1.13.1")
    implementation("androidx.appcompat:appcompat:1.7.0")
    // WebViewAssetLoader: the bundled pages on an https origin.
    implementation("androidx.webkit:webkit:1.11.0")

    testImplementation("junit:junit:4.13.2")
    // android.jar's org.json throws from every method in unit tests; this is a real one.
    testImplementation("org.json:json:20240303")
}
