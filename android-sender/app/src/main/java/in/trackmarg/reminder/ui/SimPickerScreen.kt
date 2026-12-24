package `in`.trackmarg.reminder.ui

import androidx.compose.foundation.layout.*
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.SimCard
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import `in`.trackmarg.reminder.data.TokenStore
import `in`.trackmarg.reminder.sms.SimOption
import `in`.trackmarg.reminder.sms.SimRegistry

// Dialog-style SIM picker. Called from StatusScreen when the current subId is -1 or the user
// explicitly taps "Change SIM". List comes from SubscriptionManager via SimRegistry — requires
// READ_PHONE_STATE (and READ_PHONE_NUMBERS for the per-SIM number); PermissionsScreen chases those.
@Composable
fun SimPickerDialog(
    sims: List<SimOption>,
    onPicked: (SimOption) -> Unit,
    onDismiss: () -> Unit,
) {
    val context = LocalContext.current
    val store = remember { TokenStore.get(context) }
    AlertDialog(
        onDismissRequest = onDismiss,
        title = { Text("Pick sending SIM") },
        text = {
            if (sims.isEmpty()) {
                Text("No active SIMs detected. Insert a SIM or grant phone permissions, then try again.")
            } else {
                Column(modifier = Modifier.verticalScroll(rememberScrollState())) {
                    sims.forEach { sim ->
                        ElevatedCard(
                            modifier = Modifier.fillMaxWidth().padding(vertical = 4.dp),
                            onClick = {
                                store.subscriptionId = sim.subscriptionId
                                store.simLabel = sim.label
                                onPicked(sim)
                            },
                        ) {
                            Row(
                                modifier = Modifier.padding(16.dp),
                                verticalAlignment = Alignment.CenterVertically,
                            ) {
                                Icon(Icons.Filled.SimCard, null, tint = MaterialTheme.colorScheme.primary)
                                Spacer(Modifier.width(12.dp))
                                Column {
                                    Text(sim.label, fontWeight = FontWeight.Bold)
                                    val sub = buildString {
                                        if (sim.carrier.isNotBlank()) append(sim.carrier)
                                        if (sim.maskedNumber != null) {
                                            if (isNotEmpty()) append(" · ")
                                            append(sim.maskedNumber)
                                        }
                                    }
                                    if (sub.isNotBlank()) {
                                        Text(sub, style = MaterialTheme.typography.bodySmall)
                                    }
                                }
                            }
                        }
                    }
                }
            }
        },
        confirmButton = {},
        dismissButton = { TextButton(onClick = onDismiss) { Text("Close") } },
    )
}

// Pure helper so StatusScreen can refresh the list on demand.
fun currentSims(context: android.content.Context): List<SimOption> = SimRegistry.list(context)
