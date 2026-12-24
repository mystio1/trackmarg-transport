package `in`.trackmarg.reminder

import android.os.Bundle
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.material3.darkColorScheme
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.ui.graphics.Color
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import `in`.trackmarg.reminder.data.TokenStore
import `in`.trackmarg.reminder.ui.LoginScreen
import `in`.trackmarg.reminder.ui.StatusScreen
import `in`.trackmarg.reminder.work.HeartbeatSender

// Compose host. Deliberately NO navigation library — the app has exactly two screens and a
// couple of overlays, so a simple state variable is the right fit and keeps the APK small.
class MainActivity : ComponentActivity() {

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)

        // Fire-and-forget heartbeat on app open — the server will mark the phone as online
        // immediately, instead of waiting on the next 15-min worker tick.
        val store = TokenStore.get(this)
        if (!store.token.isNullOrBlank()) {
            CoroutineScope(Dispatchers.IO).launch { HeartbeatSender.send(applicationContext) }
        }

        setContent {
            // Binance-inspired palette (gold on dark) — matches the website's look so an admin
            // flipping between phone and laptop doesn't feel the jar.
            MaterialTheme(
                colorScheme = darkColorScheme(
                    primary = Color(0xFFF0B90B),
                    onPrimary = Color.Black,
                    background = Color(0xFF0B0E11),
                    surface = Color(0xFF181A20),
                ),
            ) {
                Surface(modifier = Modifier.fillMaxSize(), color = MaterialTheme.colorScheme.background) {
                    var loggedIn by remember { mutableStateOf(!store.token.isNullOrBlank()) }
                    if (loggedIn) {
                        StatusScreen(onLoggedOut = { loggedIn = false })
                    } else {
                        LoginScreen(onLoggedIn = { loggedIn = true })
                    }
                }
            }
        }
    }
}
