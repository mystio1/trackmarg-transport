package `in`.trackmarg.reminder.ui

import androidx.compose.foundation.layout.*
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.*
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import `in`.trackmarg.reminder.data.TokenStore
import `in`.trackmarg.reminder.sms.SimOption
import `in`.trackmarg.reminder.work.ReminderWorker

// Main post-login screen — a stacked list of cards for the sections the admin needs to see
// and the two actions they need to take (Send now / Log out).
@Composable
fun StatusScreen(onLoggedOut: () -> Unit) {
    val context = LocalContext.current
    val store = remember { TokenStore.get(context) }

    var sims by remember { mutableStateOf<List<SimOption>>(emptyList()) }
    var showSimPicker by remember { mutableStateOf(false) }
    var autoSend by remember { mutableStateOf(store.autoSendEnabled) }
    var simLabel by remember { mutableStateOf(store.simLabel) }

    // Refresh the SIM list on composition and whenever the picker closes so the chosen label
    // reflects whatever the user just picked (or "none" if they swapped the SIM out).
    LaunchedEffect(showSimPicker) {
        if (!showSimPicker) sims = currentSims(context)
    }

    Column(
        modifier = Modifier.fillMaxSize().verticalScroll(rememberScrollState()).padding(16.dp),
    ) {
        // ── Header ────────────────────────────────────────────────────────────
        Row(verticalAlignment = Alignment.CenterVertically) {
            Column(modifier = Modifier.weight(1f)) {
                Text(store.groupName ?: "TrackMarg", fontWeight = FontWeight.Bold,
                    style = MaterialTheme.typography.titleLarge, color = MaterialTheme.colorScheme.primary)
                Text("Signed in as ${store.adminName ?: "admin"}",
                    style = MaterialTheme.typography.bodySmall,
                    color = MaterialTheme.colorScheme.onSurface.copy(alpha = 0.7f))
            }
            IconButton(onClick = {
                store.clear()
                ReminderWorker.cancelPeriodic(context)
                onLoggedOut()
            }) { Icon(Icons.Filled.Logout, "Log out") }
        }

        Spacer(Modifier.height(16.dp))

        // ── Permissions ────────────────────────────────────────────────────────
        Card(modifier = Modifier.fillMaxWidth()) {
            Column(modifier = Modifier.padding(16.dp)) {
                Text("Permissions", fontWeight = FontWeight.Bold)
                Spacer(Modifier.height(8.dp))
                PermissionsBlock(onAllGranted = { sims = currentSims(context) })
            }
        }

        Spacer(Modifier.height(12.dp))

        // ── SIM ───────────────────────────────────────────────────────────────
        Card(modifier = Modifier.fillMaxWidth()) {
            Column(modifier = Modifier.padding(16.dp)) {
                Text("Sending SIM", fontWeight = FontWeight.Bold)
                Spacer(Modifier.height(8.dp))
                Text(
                    simLabel ?: "Not picked yet — SMS will go out from the system default SIM.",
                    style = MaterialTheme.typography.bodyMedium,
                )
                Spacer(Modifier.height(8.dp))
                Row {
                    OutlinedButton(onClick = { showSimPicker = true }) {
                        Icon(Icons.Filled.SimCard, null); Spacer(Modifier.width(6.dp)); Text(if (simLabel == null) "Pick SIM" else "Change SIM")
                    }
                }
            }
        }

        Spacer(Modifier.height(12.dp))

        // ── Auto-send switch ──────────────────────────────────────────────────
        Card(modifier = Modifier.fillMaxWidth()) {
            Row(
                modifier = Modifier.fillMaxWidth().padding(16.dp),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                Column(modifier = Modifier.weight(1f)) {
                    Text("Auto-send", fontWeight = FontWeight.Bold)
                    Text(
                        if (autoSend) "Checking every 15 min when the backend says there's something to send."
                        else "Paused — won't send unless you tap 'Send due reminders now' below.",
                        style = MaterialTheme.typography.bodySmall,
                    )
                }
                Switch(
                    checked = autoSend,
                    onCheckedChange = {
                        autoSend = it
                        store.autoSendEnabled = it
                        if (it) ReminderWorker.schedulePeriodic(context) else ReminderWorker.cancelPeriodic(context)
                    },
                )
            }
        }

        Spacer(Modifier.height(12.dp))

        // ── Battery optimisation ──────────────────────────────────────────────
        Card(modifier = Modifier.fillMaxWidth()) {
            Column(modifier = Modifier.padding(16.dp)) {
                Text("Keep running in background", fontWeight = FontWeight.Bold)
                Spacer(Modifier.height(4.dp))
                Text(
                    "Android will kill background apps to save battery. Grant this exemption so " +
                        "the 15-min worker keeps firing with the screen off.",
                    style = MaterialTheme.typography.bodySmall,
                )
                Spacer(Modifier.height(8.dp))
                OutlinedButton(onClick = { openBatteryOptimizationSettings(context) }) {
                    Icon(Icons.Filled.BatteryChargingFull, null); Spacer(Modifier.width(6.dp))
                    Text("Battery settings")
                }
                Spacer(Modifier.height(4.dp))
                OutlinedButton(onClick = { openAppInfoPage(context) }) {
                    Icon(Icons.Filled.Settings, null); Spacer(Modifier.width(6.dp))
                    Text("App settings (Allow restricted settings on Android 13+)")
                }
            }
        }

        Spacer(Modifier.height(20.dp))

        // ── Send now ──────────────────────────────────────────────────────────
        Button(
            onClick = { ReminderWorker.triggerOnce(context) },
            modifier = Modifier.fillMaxWidth().height(56.dp),
        ) {
            Icon(Icons.Filled.Send, null); Spacer(Modifier.width(8.dp))
            Text("Send due reminders now", fontWeight = FontWeight.Bold)
        }
        Spacer(Modifier.height(8.dp))
        Text(
            "The site's Reminder Activity tab shows live status, logs and errors.",
            style = MaterialTheme.typography.bodySmall,
            color = MaterialTheme.colorScheme.onSurface.copy(alpha = 0.6f),
        )

        Spacer(Modifier.height(24.dp))
    }

    if (showSimPicker) {
        SimPickerDialog(
            sims = sims,
            onPicked = { picked -> simLabel = picked.label; showSimPicker = false },
            onDismiss = { showSimPicker = false },
        )
    }
}
