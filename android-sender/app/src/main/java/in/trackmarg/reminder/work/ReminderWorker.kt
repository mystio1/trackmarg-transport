package `in`.trackmarg.reminder.work

import android.Manifest
import android.content.Context
import android.content.pm.PackageManager
import androidx.core.content.ContextCompat
import androidx.work.CoroutineWorker
import androidx.work.ExistingPeriodicWorkPolicy
import androidx.work.ExistingWorkPolicy
import androidx.work.OneTimeWorkRequestBuilder
import androidx.work.PeriodicWorkRequestBuilder
import androidx.work.WorkManager
import androidx.work.WorkerParameters
import androidx.work.Constraints
import androidx.work.NetworkType
import `in`.trackmarg.reminder.data.ApiClient
import `in`.trackmarg.reminder.data.ResultRequest
import `in`.trackmarg.reminder.data.TokenStore
import `in`.trackmarg.reminder.sms.SmsResult
import `in`.trackmarg.reminder.sms.SmsSender
import kotlinx.coroutines.delay
import java.util.concurrent.TimeUnit

// WorkManager coroutine worker — runs every 15 min when the auto-send switch is on, plus
// one-shot from the Status screen's "Send due reminders now" button.
//
// Each run:
//   1. Preflight — token + SIM + SMS permission. Any problem, heartbeat an error and stop.
//   2. GET /reminders/due. Stops without sending if master switch is off / outside window /
//      nothing due (the server returns items = [] in those cases anyway).
//   3. For each item: send via chosen SIM, wait on the sent-PendingIntent, POST /result.
//      6-second gap between sends because Android's SmsManager throttles above ~30 msgs / 30 s.
//   4. Heartbeat with run summary + device info.
class ReminderWorker(appContext: Context, params: WorkerParameters) : CoroutineWorker(appContext, params) {

    override suspend fun doWork(): Result {
        val ctx = applicationContext
        val store = TokenStore.get(ctx)

        if (store.token.isNullOrBlank()) {
            // Not logged in — nothing we can do. Don't retry; the Status screen requires login.
            return Result.success()
        }

        if (ContextCompat.checkSelfPermission(ctx, Manifest.permission.SEND_SMS)
            != PackageManager.PERMISSION_GRANTED) {
            HeartbeatSender.send(ctx, error = "SMS permission is not granted")
            return Result.success()
        }

        val subId = store.subscriptionId
        if (subId < 0) {
            HeartbeatSender.send(ctx, error = "No SIM picked — open the app and choose a sending SIM")
            return Result.success()
        }

        if (!store.autoSendEnabled && inputData.getBoolean("manual", false).not()) {
            // User turned auto-send off from the Status screen. Still post a heartbeat so the
            // server knows the device is online.
            HeartbeatSender.send(ctx)
            return Result.success()
        }

        val api = ApiClient.build(store)
        val due = try {
            api.due()
        } catch (e: Exception) {
            HeartbeatSender.send(ctx, error = "Could not reach the server: ${e.message ?: e.javaClass.simpleName}")
            return Result.retry()
        }

        if (!due.remindersEnabled || !due.inWindow || due.items.isEmpty()) {
            HeartbeatSender.send(ctx, clearError = true)
            return Result.success()
        }

        var sent = 0
        var failed = 0
        for ((index, item) in due.items.withIndex()) {
            val outcome = SmsSender.send(ctx, subId, item.toPhone, item.message)
            val status = if (outcome is SmsResult.Sent) "SENT" else "FAILED"
            val errText = (outcome as? SmsResult.Failed)?.reason
            try {
                api.result(ResultRequest(
                    customerId = item.customerId,
                    status = status,
                    sender = store.simLabel.orEmpty(),
                    message = item.message,
                    error = errText,
                ))
            } catch (_: Exception) {
                // If /result fails we already SENT the SMS (or already failed). The server will
                // keep the customer "claimed" for 15 min then it'll become due again. The log is
                // the only lost side-effect, which is acceptable.
            }
            if (outcome is SmsResult.Sent) sent += 1 else failed += 1

            // Spec: wait 6s between SMS. Also gives the radio a chance to breathe on dual-SIM phones.
            if (index < due.items.size - 1) delay(6_000)
        }

        HeartbeatSender.send(
            ctx,
            clearError = true,
            runSummary = "Sent $sent, failed $failed",
        )
        return Result.success()
    }

    companion object {
        private const val PERIODIC_NAME = "reminder-periodic"
        private const val ONE_SHOT_NAME = "reminder-oneshot"

        fun schedulePeriodic(context: Context) {
            val constraints = Constraints.Builder()
                .setRequiredNetworkType(NetworkType.CONNECTED)
                .build()
            val req = PeriodicWorkRequestBuilder<ReminderWorker>(15, TimeUnit.MINUTES)
                .setConstraints(constraints)
                .build()
            WorkManager.getInstance(context)
                .enqueueUniquePeriodicWork(PERIODIC_NAME, ExistingPeriodicWorkPolicy.KEEP, req)
        }

        fun cancelPeriodic(context: Context) {
            WorkManager.getInstance(context).cancelUniqueWork(PERIODIC_NAME)
        }

        fun triggerOnce(context: Context) {
            val constraints = Constraints.Builder()
                .setRequiredNetworkType(NetworkType.CONNECTED)
                .build()
            val req = OneTimeWorkRequestBuilder<ReminderWorker>()
                .setConstraints(constraints)
                .setInputData(androidx.work.Data.Builder().putBoolean("manual", true).build())
                .build()
            WorkManager.getInstance(context)
                .enqueueUniqueWork(ONE_SHOT_NAME, ExistingWorkPolicy.REPLACE, req)
        }
    }
}
