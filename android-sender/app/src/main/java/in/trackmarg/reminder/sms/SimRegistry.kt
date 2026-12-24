package `in`.trackmarg.reminder.sms

import android.Manifest
import android.annotation.SuppressLint
import android.content.Context
import android.content.pm.PackageManager
import android.telephony.SubscriptionManager
import androidx.core.content.ContextCompat

data class SimOption(
    val subscriptionId: Int,
    val label: String,
    val carrier: String,
    val slot: Int,
    val maskedNumber: String?,
)

// Enumerates the active SIMs. READ_PHONE_STATE is needed for the subscription list; READ_PHONE_NUMBERS
// (API 30+) gates the per-SIM phone number — missing it just means we fall back to slot+carrier
// labels, which is still enough to pick the right SIM.
object SimRegistry {

    @SuppressLint("MissingPermission")
    fun list(context: Context): List<SimOption> {
        if (!hasBasePermission(context)) return emptyList()
        val sm = context.getSystemService(Context.TELEPHONY_SUBSCRIPTION_SERVICE) as? SubscriptionManager
            ?: return emptyList()
        val subs = sm.activeSubscriptionInfoList ?: return emptyList()
        val canReadNumber = ContextCompat.checkSelfPermission(
            context, Manifest.permission.READ_PHONE_NUMBERS,
        ) == PackageManager.PERMISSION_GRANTED
        return subs.map { info ->
            val carrier = info.carrierName?.toString().orEmpty()
            val slot = info.simSlotIndex + 1
            val number = if (canReadNumber) info.number?.takeIf { it.isNotBlank() } else null
            val masked = number?.let { maskMiddle(it) }
            val label = buildString {
                if (carrier.isNotBlank()) append(carrier)
                if (isNotEmpty()) append(" · ")
                append("slot ").append(slot)
                if (masked != null) append(" (").append(masked).append(")")
            }
            SimOption(
                subscriptionId = info.subscriptionId,
                label = label,
                carrier = carrier,
                slot = slot,
                maskedNumber = masked,
            )
        }
    }

    private fun hasBasePermission(context: Context): Boolean =
        ContextCompat.checkSelfPermission(context, Manifest.permission.READ_PHONE_STATE) ==
            PackageManager.PERMISSION_GRANTED

    private fun maskMiddle(phone: String): String {
        val digits = phone.filter { it.isDigit() }
        if (digits.length < 7) return phone
        val head = digits.take(2)
        val tail = digits.takeLast(3)
        return "$head*****$tail"
    }
}
