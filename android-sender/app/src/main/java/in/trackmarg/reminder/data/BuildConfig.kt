package `in`.trackmarg.reminder.data

// Hand-rolled config (NOT the Gradle-generated BuildConfig object) — the base URL is stored here
// and also made overridable at runtime via TokenStore so an admin can repoint the app at their
// LAN / tunnel / Render URL without rebuilding. See TokenStore.apiBase.
object AppConfig {
    // Change this for your own LAN test setup, OR edit from the app's Status screen at runtime.
    const val DEFAULT_API_BASE: String = "http://10.0.2.2:4000/api"
    const val APP_VERSION: String = "1.0.0"
}
