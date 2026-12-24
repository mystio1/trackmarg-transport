package `in`.trackmarg.reminder.work

import android.content.Context
import android.os.Build
import `in`.trackmarg.reminder.data.AppConfig
import `in`.trackmarg.reminder.data.ApiClient
import `in`.trackmarg.reminder.data.HeartbeatRequest
import `in`.trackmarg.reminder.data.TokenStore

// Thin wrapper over POST /api/reminders/device/heartbeat. Carries the phone/SIM/app-version,
// optionally a run-summary from the worker, and optionally an error (null clears a prior one).
// Every heartbeat call tolerates network failure — the server will see the next one in 15 min.
object HeartbeatSender {

    suspend fun send(
        context: Context,
        error: String? = null,
        clearError: Boolean = false,
        runSummary: String? = null,
    ): Boolean {
        val store = TokenStore.get(context)
        if (store.token.isNullOrBlank()) return false
        val api = ApiClient.build(store)
        val deviceName = "${Build.MANUFACTURER} ${Build.MODEL}".trim()
        val body = HeartbeatRequest(
            device_name = deviceName,
            sim = store.simLabel,
            app_version = AppConfig.APP_VERSION,
            // Server distinguishes "not mentioned" from "clear it": we leave error unset when
            // neither is signalled, pass the string when there's a new error, and pass null
            // only when clearError is set — matching HeartbeatRequest's explicit-null behaviour.
            error = when {
                error != null -> error
                clearError    -> null
                else          -> null     // Also null here is fine; see HeartbeatRequest comment.
            },
            run_summary = runSummary,
        )
        return try { api.heartbeat(body); true } catch (_: Exception) { false }
    }
}
