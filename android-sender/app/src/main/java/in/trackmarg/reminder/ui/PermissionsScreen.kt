package `in`.trackmarg.reminder.ui

import android.Manifest
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.net.Uri
import android.os.Build
import android.provider.Settings
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.layout.*
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.unit.dp
import androidx.core.content.ContextCompat

// Reusable permissions helper. Lives in the Status screen; renders a chip per permission and a
// one-tap launcher. Also exposes helpers to deep-link into the OS settings for the two cases
// Android doesn't let an app request directly: battery optimisation exemption and "Allow
// restricted settings" (the Android 13+ barrier on sideloaded apps calling SEND_SMS).

fun requiredPermissions(): Array<String> {
    val base = mutableListOf(
        Manifest.permission.SEND_SMS,
        Manifest.permission.READ_PHONE_STATE,
    )
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
        base += Manifest.permission.READ_PHONE_NUMBERS
    }
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
        base += Manifest.permission.POST_NOTIFICATIONS
    }
    return base.toTypedArray()
}

fun missingPermissions(context: Context): List<String> =
    requiredPermissions().filter {
        ContextCompat.checkSelfPermission(context, it) != PackageManager.PERMISSION_GRANTED
    }

@Composable
fun PermissionsBlock(onAllGranted: () -> Unit) {
    val context = LocalContext.current
    var missing by remember { mutableStateOf(missingPermissions(context)) }

    val launcher = rememberLauncherForActivityResult(ActivityResultContracts.RequestMultiplePermissions()) {
        missing = missingPermissions(context)
        if (missing.isEmpty()) onAllGranted()
    }

    if (missing.isEmpty()) {
        Text("All runtime permissions granted.", style = MaterialTheme.typography.bodySmall)
        return
    }

    Column {
        Text("Permissions required (${missing.size} remaining):",
            style = MaterialTheme.typography.bodyMedium)
        Spacer(Modifier.height(8.dp))
        missing.forEach { p ->
            Text("· ${friendlyName(p)}", style = MaterialTheme.typography.bodySmall)
        }
        Spacer(Modifier.height(12.dp))
        OutlinedButton(onClick = { launcher.launch(missing.toTypedArray()) }) {
            Text("Grant permissions")
        }
        Spacer(Modifier.height(8.dp))
        Text(
            "On Android 13+ for a sideloaded APK, open Settings → Apps → TrackMarg Reminder, " +
                "tap ⋮ → Allow restricted settings — otherwise the SMS permission silently " +
                "won't grant.",
            style = MaterialTheme.typography.bodySmall,
            color = MaterialTheme.colorScheme.onSurface.copy(alpha = 0.7f),
        )
        Spacer(Modifier.height(8.dp))
        TextButton(onClick = { openAppInfoPage(context) }) {
            Text("Open app settings")
        }
    }
}

fun openAppInfoPage(context: Context) {
    val intent = Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS).apply {
        data = Uri.fromParts("package", context.packageName, null)
        addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
    }
    context.startActivity(intent)
}

fun openBatteryOptimizationSettings(context: Context) {
    val intent = Intent(Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS).apply {
        data = Uri.parse("package:${context.packageName}")
        addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
    }
    try {
        context.startActivity(intent)
    } catch (_: Exception) {
        // Falls back to the generic battery settings on OEMs that don't support the targeted intent.
        val fallback = Intent(Settings.ACTION_IGNORE_BATTERY_OPTIMIZATION_SETTINGS)
            .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
        context.startActivity(fallback)
    }
}

private fun friendlyName(permission: String): String = when (permission) {
    Manifest.permission.SEND_SMS -> "Send SMS"
    Manifest.permission.READ_PHONE_STATE -> "Phone state (list SIMs)"
    Manifest.permission.READ_PHONE_NUMBERS -> "Phone numbers (per-SIM number)"
    Manifest.permission.POST_NOTIFICATIONS -> "Notifications (run status)"
    else -> permission
}
