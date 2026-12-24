package `in`.trackmarg.reminder.data

import com.jakewharton.retrofit2.converter.kotlinx.serialization.asConverterFactory
import kotlinx.serialization.json.Json
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.logging.HttpLoggingInterceptor
import retrofit2.Retrofit
import java.util.concurrent.TimeUnit

// Retrofit factory. The base URL is read from TokenStore on every build because an admin can
// retarget the app mid-session (e.g. laptop IP changed) without a restart — so the client is
// cheap to rebuild and NOT cached as a long-lived singleton. The interceptor reads the Bearer
// token at request time (per-request, not when the client was built) for the same reason.
object ApiClient {

    private val json = Json {
        ignoreUnknownKeys = true
        prettyPrint = false
        encodeDefaults = false
        explicitNulls = false
    }

    fun build(store: TokenStore): ReminderApi {
        val auth = okhttp3.Interceptor { chain ->
            val req = chain.request()
            val token = store.token
            val withAuth = if (!token.isNullOrBlank()) {
                req.newBuilder().addHeader("Authorization", "Bearer $token").build()
            } else req
            chain.proceed(withAuth)
        }
        val logging = HttpLoggingInterceptor().apply {
            level = HttpLoggingInterceptor.Level.BASIC
        }
        val ok = OkHttpClient.Builder()
            .connectTimeout(15, TimeUnit.SECONDS)
            .readTimeout(30, TimeUnit.SECONDS)
            .writeTimeout(30, TimeUnit.SECONDS)
            .addInterceptor(auth)
            .addInterceptor(logging)
            .build()
        val base = store.apiBase.let { if (it.endsWith("/")) it else "$it/" }
        return Retrofit.Builder()
            .baseUrl(base)
            .client(ok)
            .addConverterFactory(json.asConverterFactory("application/json".toMediaType()))
            .build()
            .create(ReminderApi::class.java)
    }
}
