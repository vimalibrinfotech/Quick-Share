plugins {
  alias(libs.plugins.android.application)
}

android {
  namespace = "online.vimalshare.velora"
  compileSdk = 36 // Android 16 libraries the code is compiled against (installed in the SDK)

  defaultConfig {
    applicationId = "online.vimalshare.velora" // the app's permanent identity
    minSdk = 30 // Android 11 and newer: apps may create files in Download/ by path (see DownloadsFolder)
    targetSdk = 36
    versionCode = 1
    versionName = "0.0.1"

    ndk {
      // Phones are arm64-v8a; the emulator on a laptop is x86_64. 32-bit phones are not supported.
      abiFilters += listOf("arm64-v8a", "x86_64")
    }
    externalNativeBuild {
      cmake {
        // One shared C++ runtime, which libnode.so also needs.
        arguments += "-DANDROID_STL=c++_shared"
      }
    }
  }

  // Node is built as a C++ library, so the small bridge to it (src/main/cpp) is compiled with the NDK.
  ndkVersion = "28.2.13676358"
  externalNativeBuild {
    cmake {
      path = file("src/main/cpp/CMakeLists.txt")
      version = "3.22.1"
    }
  }
  sourceSets {
    // libnode.so per CPU type, downloaded by `npm run android:libnode`. Gradle packs it into the APK.
    getByName("main").jniLibs.directories.add("libnode/bin")
  }

  buildTypes {
    release {
      isMinifyEnabled = false
    }
  }
  compileOptions {
    sourceCompatibility = JavaVersion.VERSION_17
    targetCompatibility = JavaVersion.VERSION_17
  }
  buildFeatures {
    aidl = false
    buildConfig = false
    shaders = false
  }
  androidResources {
    // velora-app.zip is already compressed; do not compress it a second time.
    noCompress += "zip"
  }
}

kotlin {
  jvmToolchain(17)
}

dependencies {
  implementation(libs.androidx.core.ktx)
  implementation(libs.androidx.activity.ktx) // back-button handling that works on every Android version
  testImplementation(libs.junit)
  testImplementation(libs.org.json) // Android's own org.json is only a stub in plain JVM tests
}
