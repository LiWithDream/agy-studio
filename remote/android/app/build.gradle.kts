import java.net.URI

plugins {
    id("com.android.application")
    id("org.jetbrains.kotlin.android")
}

val keystorePath = System.getenv("AGY_KEYSTORE_PATH") ?: (project.findProperty("agyKeystorePath") as String?)
val keystorePassword = System.getenv("AGY_KEYSTORE_PASSWORD") ?: (project.findProperty("agyKeystorePassword") as String?)
val keyAliasProp = System.getenv("AGY_KEY_ALIAS") ?: (project.findProperty("agyKeyAlias") as String?) ?: "agy-remote"
val keyPasswordProp = System.getenv("AGY_KEY_PASSWORD") ?: (project.findProperty("agyKeyPassword") as String?) ?: keystorePassword

val defaultServerUrlProp = (
    System.getenv("AGY_SERVER_URL")?.trim()?.takeIf { it.isNotBlank() }
        ?: (project.findProperty("agyServerUrl") as String?)?.trim()?.takeIf { it.isNotBlank() }
        ?: "https://example.invalid"
).removeSuffix("/")
val enableUaTagFlag = (
    System.getenv("AGY_ENABLE_UA_TAG")
        ?: (project.findProperty("agyEnableUaTag") as String?)
).orEmpty().trim().lowercase()
val rawUaTag = (
    System.getenv("AGY_REMOTE_UA_TAG")?.trim()
        ?: (project.findProperty("agyRemoteUaTag") as String?)?.trim()
).orEmpty()
val remoteUserAgentTag = if (enableUaTagFlag == "0" || enableUaTagFlag == "false") "" else rawUaTag
require(remoteUserAgentTag.isEmpty() || Regex("[A-Za-z0-9._/-]{8,96}").matches(remoteUserAgentTag))

val defaultServerHost = try {
    URI(defaultServerUrlProp).host ?: "example.invalid"
} catch (_: Exception) {
    "example.invalid"
}

android {
    namespace = "com.agystudio.remote"
    compileSdk = 35

    defaultConfig {
        buildConfigField("String", "REMOTE_UA_TAG", "\"" + remoteUserAgentTag + "\"")
        applicationId = "com.agystudio.remote"
        minSdk = 26
        targetSdk = 35
        versionCode = 10823
        versionName = "1.8.23"
        buildConfigField("String", "DEFAULT_SERVER_URL", "\"${defaultServerUrlProp.replace("\"", "\\\"")}\"")
        manifestPlaceholders["agyServerHost"] = defaultServerHost
    }

    signingConfigs {
        if (!keystorePath.isNullOrBlank() && !keystorePassword.isNullOrBlank() && file(keystorePath).exists()) {
            create("release") {
                storeFile = file(keystorePath)
                storePassword = keystorePassword
                keyAlias = keyAliasProp
                keyPassword = keyPasswordProp
            }
        }
    }

    buildTypes {
        release {
            isMinifyEnabled = true
            isShrinkResources = true
            proguardFiles(
                getDefaultProguardFile("proguard-android-optimize.txt"),
                "proguard-rules.pro"
            )
            val relSign = signingConfigs.findByName("release")
            signingConfig = relSign ?: signingConfigs.getByName("debug")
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

    kotlinOptions {
        jvmTarget = "17"
    }

    buildFeatures {
        buildConfig = true
    }

    sourceSets {
        getByName("test") {
            java.srcDirs("src/unitTest/java")
        }
    }

    testOptions {
        unitTests.isReturnDefaultValues = true
    }
}

dependencies {
    implementation("androidx.core:core-ktx:1.15.0")
    implementation("androidx.appcompat:appcompat:1.7.0")
    implementation("androidx.activity:activity-ktx:1.9.3")
    implementation("androidx.webkit:webkit:1.12.1")
    implementation("androidx.core:core-splashscreen:1.0.1")
    implementation("com.google.android.material:material:1.12.0")

    testImplementation("junit:junit:4.13.2")
    testImplementation("org.json:json:20240303")
}
