package `in`.trackmarg.reminder.data

import android.content.Context
import android.content.SharedPreferences
import androidx.security.crypto.EncryptedSharedPreferences
import androidx.security.crypto.MasterKey

// Per-process singleton holding the admin's Bearer token, the chosen SIM subscriptionId, and the
// API base URL. Backed by EncryptedSharedPreferences so the token isn't stored in plaintext on
// the device — the file is AES-256 at rest, keyed by a MasterKey in the Android Keystore.
class TokenStore private constructor(private val prefs: SharedPreferences) {

    var token: String?
        get() = prefs.getString(KEY_TOKEN, null)
        set(value) = prefs.edit().putString(KEY_TOKEN, value).apply()

    var apiBase: String
        get() = prefs.getString(KEY_API_BASE, AppConfig.DEFAULT_API_BASE) ?: AppConfig.DEFAULT_API_BASE
        set(value) = prefs.edit().putString(KEY_API_BASE, value).apply()

    // The SIM slot the SMS should be sent from. -1 = not picked yet / single SIM auto-pick fell
    // through. SmsManager.createForSubscriptionId(-1) is the system default, so the worker
    // falls back gracefully if we never got a pick.
    var subscriptionId: Int
        get() = prefs.getInt(KEY_SUB_ID, -1)
        set(value) = prefs.edit().putInt(KEY_SUB_ID, value).apply()

    // Friendly label ("Airtel · slot 1") stored alongside the subId so the UI doesn't need to
    // re-query SubscriptionManager (which needs the phone permission) every time it renders.
    var simLabel: String?
        get() = prefs.getString(KEY_SIM_LABEL, null)
        set(value) = prefs.edit().putString(KEY_SIM_LABEL, value).apply()

    var adminName: String?
        get() = prefs.getString(KEY_ADMIN_NAME, null)
        set(value) = prefs.edit().putString(KEY_ADMIN_NAME, value).apply()

    var groupName: String?
        get() = prefs.getString(KEY_GROUP_NAME, null)
        set(value) = prefs.edit().putString(KEY_GROUP_NAME, value).apply()

    var autoSendEnabled: Boolean
        get() = prefs.getBoolean(KEY_AUTO_SEND, true)
        set(value) = prefs.edit().putBoolean(KEY_AUTO_SEND, value).apply()

    fun clear() {
        prefs.edit()
            .remove(KEY_TOKEN)
            .remove(KEY_ADMIN_NAME)
            .remove(KEY_GROUP_NAME)
            .apply()
        // Deliberately do NOT clear subscriptionId, simLabel, or apiBase — a logout is the admin
        // signing OUT of this business, but the physical phone + SIM + server URL don't change.
    }

    companion object {
        private const val KEY_TOKEN = "token"
        private const val KEY_API_BASE = "api_base"
        private const val KEY_SUB_ID = "sub_id"
        private const val KEY_SIM_LABEL = "sim_label"
        private const val KEY_ADMIN_NAME = "admin_name"
        private const val KEY_GROUP_NAME = "group_name"
        private const val KEY_AUTO_SEND = "auto_send"

        @Volatile private var instance: TokenStore? = null

        fun get(context: Context): TokenStore = instance ?: synchronized(this) {
            instance ?: build(context.applicationContext).also { instance = it }
        }

        private fun build(appContext: Context): TokenStore {
            val masterKey = MasterKey.Builder(appContext)
                .setKeyScheme(MasterKey.KeyScheme.AES256_GCM)
                .build()
            val prefs = EncryptedSharedPreferences.create(
                appContext,
                "reminder_secure_prefs",
                masterKey,
                EncryptedSharedPreferences.PrefKeyEncryptionScheme.AES256_SIV,
                EncryptedSharedPreferences.PrefValueEncryptionScheme.AES256_GCM,
            )
            return TokenStore(prefs)
        }
    }
}
