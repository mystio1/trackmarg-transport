package `in`.trackmarg.reminder.sms

import android.Manifest
import android.annotation.SuppressLint
import android.app.PendingIntent
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.content.pm.PackageManager
import android.os.Build
import android.telephony.SmsManager
import androidx.core.content.ContextCompat
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.TimeoutCancellationException
import kotlinx.coroutines.withTimeout
import java.util.UUID

sealed class SmsResult {
    object Sent : SmsResult()
    data class Failed(val reason: String) : SmsResult()
}

// Sends one SMS via the chosen SIM. Uses divideMessage + sendMultipartTextMessage so messages
// longer than 160 chars don't silently truncate, and waits on the sent-PendingIntent of every
// part so a radio-level failure (no service / no SMS balance / limit exceeded) actually comes
// back as SmsResult.Failed instead of being lost.
//
// A single invocation is self-contained: it registers a short-lived BroadcastReceiver, sends,
// awaits, unregisters, and returns. No singleton state. 60-second overall timeout — enough
// for a handful of long parts but short enough that a stuck radio doesn't freeze the worker.
object SmsSender {

    private const val MAX_WAIT_MS = 60_000L

    @SuppressLint("MissingPermission")
    suspend fun send(
        context: Context,
        subscriptionId: Int,
        toPhone: String,
        message: String,
    ): SmsResult {
        if (ContextCompat.checkSelfPermission(context, Manifest.permission.SEND_SMS)
            != PackageManager.PERMISSION_GRANTED) {
            return SmsResult.Failed("SMS permission not granted")
        }

        val manager: SmsManager = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
            // getSystemService(SmsManager::class.java).createForSubscriptionId requires API 31+.
            context.getSystemService(SmsManager::class.java).createForSubscriptionId(subscriptionId)
        } else {
            @Suppress("DEPRECATION")
            SmsManager.getSmsManagerForSubscriptionId(subscriptionId)
        }

        val parts = manager.divideMessage(message)
        val action = "in.trackmarg.reminder.SMS_SENT_${UUID.randomUUID()}"
        val expected = parts.size
        val remaining = CompletableDeferred<Int>()
        var failed: String? = null
        var seen = 0

        val receiver = object : BroadcastReceiver() {
            override fun onReceive(context: Context, intent: Intent) {
                if (intent.action != action) return
                seen += 1
                val rc = resultCode
                if (rc != android.app.Activity.RESULT_OK && failed == null) {
                    failed = describeResult(rc)
                }
                if (seen >= expected) {
                    remaining.complete(expected)
                }
            }
        }

        // Android 13+ requires the explicit RECEIVER_EXPORTED/NOT_EXPORTED flag. The SMS send
        // callback comes from the OS, which is a different UID — RECEIVER_NOT_EXPORTED is correct
        // (PendingIntent is addressed back to our own app's package regardless).
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            context.registerReceiver(receiver, IntentFilter(action), Context.RECEIVER_NOT_EXPORTED)
        } else {
            @Suppress("UnspecifiedRegisterReceiverFlag")
            context.registerReceiver(receiver, IntentFilter(action))
        }

        return try {
            val sentIntents = ArrayList<PendingIntent>(parts.size).also {
                repeat(parts.size) { i ->
                    val intent = Intent(action).setPackage(context.packageName).putExtra("part", i)
                    // Needs FLAG_IMMUTABLE on API 31+; ONE_SHOT so the pending-intent slot isn't
                    // reused by a later send accidentally delivering to this listener.
                    val flags = PendingIntent.FLAG_ONE_SHOT or
                        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) PendingIntent.FLAG_IMMUTABLE else 0
                    it.add(PendingIntent.getBroadcast(context, i, intent, flags))
                }
            }
            manager.sendMultipartTextMessage(toPhone, null, parts, sentIntents, null)
            try {
                withTimeout(MAX_WAIT_MS) { remaining.await() }
            } catch (e: TimeoutCancellationException) {
                return SmsResult.Failed("Timed out waiting for the SMS send confirmation")
            }
            failed?.let { SmsResult.Failed(it) } ?: SmsResult.Sent
        } catch (e: SecurityException) {
            SmsResult.Failed(e.message ?: "SecurityException while sending SMS")
        } catch (e: Exception) {
            SmsResult.Failed(e.message ?: e.javaClass.simpleName)
        } finally {
            try { context.unregisterReceiver(receiver) } catch (_: Exception) { /* ignore */ }
        }
    }

    // Translates the raw SmsManager result codes into something a non-technical admin can act on.
    // RESULT_ERROR_* names (not values) stay stable across Android versions.
    private fun describeResult(code: Int): String = when (code) {
        SmsManager.RESULT_ERROR_GENERIC_FAILURE -> "Generic send failure (carrier rejected the message)"
        SmsManager.RESULT_ERROR_NO_SERVICE -> "No service — phone has no cell signal"
        SmsManager.RESULT_ERROR_NULL_PDU -> "Internal error (null PDU)"
        SmsManager.RESULT_ERROR_RADIO_OFF -> "Radio is off (airplane mode?)"
        SmsManager.RESULT_ERROR_LIMIT_EXCEEDED -> "SMS rate limit exceeded — slow down between sends"
        SmsManager.RESULT_ERROR_FDN_CHECK_FAILURE -> "Number is blocked by FDN (Fixed Dialling Numbers) on the SIM"
        SmsManager.RESULT_ERROR_NO_SMS_PACK_AVAILABLE -> "No SMS pack / balance on the SIM"
        SmsManager.RESULT_ERROR_NO_DEFAULT_SMS_APP -> "No default SMS app set on this phone"
        else -> "SMS send failed (error code $code)"
    }
}
