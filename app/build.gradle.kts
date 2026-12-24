plugins {
    id("com.android.application")
}

android {
    namespace = "org.scriptorium.folioreader"
    compileSdk = 37

    defaultConfig {
        applicationId = "org.scriptorium.folioreader"
        minSdk = 26
        targetSdk = 37
        versionCode = 1
        versionName = "1.0.0"
    }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_11
        targetCompatibility = JavaVersion.VERSION_11
    }
}

dependencies {
    implementation("androidx.activity:activity:1.8.0")
    implementation("androidx.webkit:webkit:1.18.0")
}
