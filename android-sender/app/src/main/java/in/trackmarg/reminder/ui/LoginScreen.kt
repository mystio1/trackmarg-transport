package `in`.trackmarg.reminder.ui

import androidx.compose.foundation.layout.*
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.Visibility
import androidx.compose.material.icons.filled.VisibilityOff
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.PasswordVisualTransformation
import androidx.compose.ui.text.input.VisualTransformation
import androidx.compose.ui.unit.dp
import kotlinx.coroutines.launch
import `in`.trackmarg.reminder.data.ApiClient
import `in`.trackmarg.reminder.data.LoginRequest
import `in`.trackmarg.reminder.data.TokenStore
import `in`.trackmarg.reminder.work.HeartbeatSender
import `in`.trackmarg.reminder.work.ReminderWorker

@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun LoginScreen(onLoggedIn: () -> Unit) {
    val context = LocalContext.current
    val store = remember { TokenStore.get(context) }
    val scope = rememberCoroutineScope()

    var apiBase by remember { mutableStateOf(store.apiBase) }
    var phone by remember { mutableStateOf("") }
    var password by remember { mutableStateOf("") }
    var showPassword by remember { mutableStateOf(false) }
    var loading by remember { mutableStateOf(false) }
    var error by remember { mutableStateOf<String?>(null) }

    Column(
        modifier = Modifier.fillMaxSize().padding(24.dp),
        verticalArrangement = Arrangement.Center,
        horizontalAlignment = Alignment.CenterHorizontally,
    ) {
        Text(
            "TrackMarg Reminder",
            style = MaterialTheme.typography.headlineSmall.copy(fontWeight = FontWeight.Bold),
            color = MaterialTheme.colorScheme.primary,
        )
        Spacer(Modifier.height(8.dp))
        Text(
            "Send SMS reminders from your admin account",
            style = MaterialTheme.typography.bodyMedium,
            color = MaterialTheme.colorScheme.onSurface.copy(alpha = 0.7f),
        )
        Spacer(Modifier.height(24.dp))

        OutlinedTextField(
            value = apiBase, onValueChange = { apiBase = it },
            label = { Text("Server URL") },
            singleLine = true,
            modifier = Modifier.fillMaxWidth(),
            supportingText = { Text("Example: http://192.168.1.5:4000/api") },
        )
        Spacer(Modifier.height(12.dp))

        OutlinedTextField(
            value = phone, onValueChange = { phone = it.trim() },
            label = { Text("Phone") }, singleLine = true,
            modifier = Modifier.fillMaxWidth(),
        )
        Spacer(Modifier.height(12.dp))

        OutlinedTextField(
            value = password, onValueChange = { password = it },
            label = { Text("Password") },
            singleLine = true,
            modifier = Modifier.fillMaxWidth(),
            visualTransformation = if (showPassword) VisualTransformation.None else PasswordVisualTransformation(),
            trailingIcon = {
                IconButton(onClick = { showPassword = !showPassword }) {
                    Icon(if (showPassword) Icons.Filled.VisibilityOff else Icons.Filled.Visibility, null)
                }
            },
        )

        error?.let {
            Spacer(Modifier.height(12.dp))
            Text(it, color = MaterialTheme.colorScheme.error)
        }

        Spacer(Modifier.height(20.dp))
        Button(
            onClick = {
                error = null
                if (phone.isBlank() || password.isBlank()) {
                    error = "Enter your phone and password"
                    return@Button
                }
                loading = true
                scope.launch {
                    try {
                        store.apiBase = apiBase.trim().trimEnd('/')
                        val api = ApiClient.build(store)
                        val res = api.login(LoginRequest(phone = phone, password = password))
                        if (res.user.role != "admin") {
                            error = "This sender app is for business admin accounts only."
                            return@launch
                        }
                        if (res.group.frozen) {
                            error = "This business account is frozen. Contact support."
                            return@launch
                        }
                        store.token = res.token
                        store.adminName = res.user.name
                        store.groupName = res.group.name
                        // Send an immediate heartbeat so the website's "No phone yet" turns into
                        // "Online" before the admin has time to switch tabs.
                        HeartbeatSender.send(context)
                        ReminderWorker.schedulePeriodic(context)
                        onLoggedIn()
                    } catch (e: retrofit2.HttpException) {
                        error = when (e.code()) {
                            401 -> "Invalid phone or password"
                            403 -> "Access denied (admin only)"
                            423 -> "This business is frozen — contact support"
                            else -> "Login failed (${e.code()})"
                        }
                    } catch (e: Exception) {
                        error = "Could not reach the server: ${e.message ?: e.javaClass.simpleName}"
                    } finally {
                        loading = false
                    }
                }
            },
            enabled = !loading,
            modifier = Modifier.fillMaxWidth().height(52.dp),
        ) {
            if (loading) CircularProgressIndicator(strokeWidth = 2.dp, modifier = Modifier.size(20.dp))
            else Text("Sign in", style = MaterialTheme.typography.titleMedium.copy(fontWeight = FontWeight.Bold))
        }
    }
}
