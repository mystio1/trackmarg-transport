package `in`.trackmarg.reminder

import android.app.Application
import `in`.trackmarg.reminder.data.TokenStore
import `in`.trackmarg.reminder.work.ReminderWorker

// Application entry point. Schedules the periodic worker on first process start so an admin
// signed in on the previous launch keeps sending without having to open the app.
class ReminderApp : Application() {
    override fun onCreate() {
        super.onCreate()
        val store = TokenStore.get(this)
        if (!store.token.isNullOrBlank() && store.autoSendEnabled) {
            ReminderWorker.schedulePeriodic(this)
        }
    }
}
