package `in`.trackmarg.reminder.data

import kotlinx.serialization.Serializable
import retrofit2.http.Body
import retrofit2.http.GET
import retrofit2.http.POST

// Matches the backend contract exactly — see backend/src/routes/reminders.routes.ts and
// backend/src/routes/auth.routes.ts for authoritative response shapes.

@Serializable
data class LoginRequest(val phone: String, val password: String)

@Serializable
data class LoginUser(val id: String, val role: String, val name: String)

@Serializable
data class LoginGroup(val code: String, val name: String, val frozen: Boolean = false)

@Serializable
data class LoginResponse(
    val token: String,
    val user: LoginUser,
    val group: LoginGroup,
    // Multiple-business disambiguation form — ignored here since the sender app only talks to
    // one business at a time; the user re-enters credentials to switch.
    val needsGroupPick: Boolean = false,
)

@Serializable
data class DueItem(
    val customerId: String,
    val name: String,
    val toPhone: String,
    val amount: Double,
    val message: String,
)

@Serializable
data class DueResponse(
    val remindersEnabled: Boolean,
    val inWindow: Boolean,
    val items: List<DueItem>,
    val windowStartMinutes: Int = 0,
    val windowEndMinutes: Int = 0,
    val serverTimeIstMinutes: Int = 0,
    val maxPerRun: Int = 25,
    val senderPhoneLastSeen: String? = null,
)

@Serializable
data class ResultRequest(
    val customerId: String,
    val status: String,   // SENT | FAILED
    val sender: String,
    val message: String,
    val error: String? = null,
)

@Serializable
data class HeartbeatRequest(
    val device_name: String? = null,
    val sim: String? = null,
    val app_version: String? = null,
    val error: String? = null,       // explicit null clears a prior error; absent key leaves it
    val run_summary: String? = null,
)

interface ReminderApi {
    @POST("auth/login")
    suspend fun login(@Body body: LoginRequest): LoginResponse

    @GET("reminders/due")
    suspend fun due(): DueResponse

    @POST("reminders/result")
    suspend fun result(@Body body: ResultRequest)

    @POST("reminders/device/heartbeat")
    suspend fun heartbeat(@Body body: HeartbeatRequest)
}
