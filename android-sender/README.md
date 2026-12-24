# TrackMarg Reminder Sender

A small Android app that reads the `/api/reminders/due` queue from the TrackMarg backend,
sends the resulting SMS from a chosen SIM via the phone's own SMSC, and reports every
success / failure back via `/api/reminders/result`. The website's "Reminder Activity" tab
is the control surface — this app is the sender.

- **Package:** `in.trackmarg.reminder`
- **minSdk 26**, **targetSdk 35**, Kotlin + Jetpack Compose + WorkManager + Retrofit
- **Architecture:** `Application` → `TokenStore` (encrypted prefs) → Retrofit `ReminderApi`
  → `ReminderWorker` (WorkManager, 15-min periodic + one-shot) → `SmsSender` (dual-SIM
  via `SmsManager.createForSubscriptionId`) → `HeartbeatSender`.

## Running locally

### 1. Backend
Run the TrackMarg backend on your laptop and make sure it binds `0.0.0.0` (the default
in `backend/src/env.ts`):

```
npm run server:v2:dev
```

Then find your laptop's **LAN IP** (`ipconfig` on Windows, `ip addr show` on Linux). The
Android phone and the laptop must be on **the same Wi‑Fi**. Open
`app/src/main/java/.../data/BuildConfig.kt` and set `DEFAULT_API_BASE` to
`http://<laptop-ip>:4000/api`. You can also change it in the app's Settings screen at
runtime without rebuilding.

> `network_security_config.xml` permits cleartext HTTP so this LAN setup works out of the
> box. **Switch to HTTPS before you ship to a real phone** — a commented-out TODO marker
> is in the config file.

### 2. Android Studio
Open `android-sender/` in Android Studio Hedgehog (2023.1.1) or newer. Studio will create
the Gradle wrapper and sync. Pick a target device or emulator — note that the Android
emulator can **make calls but not send SMS**, so plan to install on a real phone to
exercise the full flow.

Build & run. The first launch asks for:
- SMS permission (`SEND_SMS`)
- Phone-state / phone-numbers permissions (to list SIMs)
- Notifications (`POST_NOTIFICATIONS` on Android 13+ — the WorkManager-run status
  notification needs it)

### 3. Log in and pick a SIM
Use the **same business admin credentials** as the website. (The sender phone's number
does **not** have to match the login's phone — it's just the SIM the SMS goes out from.)

On dual-SIM phones the SIM picker appears; one-SIM phones auto-select. The chosen
`subscriptionId` is persisted to encrypted prefs.

### 4. First run
Tap "Send due reminders now" to trigger a one-shot run. The 15-minute periodic worker
schedules itself on first login and keeps going until you log out or disable it from the
Status screen.

## Dual-SIM

`SubscriptionManager.getActiveSubscriptionInfoList()` enumerates the SIMs. The selected
`subscriptionId` is fed into `SmsManager.createForSubscriptionId(subId)` — which carries
through to the phone's radio and the SMS goes out from the chosen SIM's number, not from
the "default" SIM you configured in system settings.

On phones that redact SIM numbers (Android 13+ with `READ_PHONE_NUMBERS`), the SIM is
labelled by slot + carrier instead.

## Autostart + battery — manufacturer quirks

**Xiaomi / MIUI**, **Oppo / ColorOS**, **Vivo / FuntouchOS** each ship aggressive battery
managers that will kill any background app regardless of the standard Android battery
optimisation exemption. Each of these ships a separate "Autostart" (or "Auto-launch", or
"Background activity") setting that must be flipped on per-app for the WorkManager job to
keep running reliably across reboots and screen-off periods:

| Phone | Setting to enable |
|---|---|
| Xiaomi / Redmi (MIUI) | Settings → Apps → Permissions → Autostart → TrackMarg Reminder |
| Oppo / Realme (ColorOS) | Settings → Battery → Energy Saver → App Energy Saver → TrackMarg Reminder → Allow background activity |
| Vivo / iQOO (FuntouchOS) | Settings → Battery → Background power consumption → TrackMarg Reminder → Allow |
| Samsung (OneUI) | Settings → Apps → TrackMarg Reminder → Battery → Unrestricted |
| Pixel / stock Android | Settings → Apps → TrackMarg Reminder → Battery → Unrestricted |

Also enable **Battery optimisation exemption** from the Status screen (one-tap) — the
app already requests `REQUEST_IGNORE_BATTERY_OPTIMIZATIONS`.

On **Android 13+** `SEND_SMS` is a restricted permission for sideloaded APKs — the
"Allow restricted settings" switch under Settings → Apps → [⋮] on the app's page must be
toggled before SMS send permission can be granted. The Status screen deep-links to that
page.

## Google Play

Google Play **only publishes apps that request `SEND_SMS` when the app is a Default SMS
Handler** (replaces Messages), or has an **approved use-case exception** from Google
(see https://support.google.com/googleplay/android-developer/answer/10208820). A business
payment-reminder sender is **not** one of the pre-approved cases, so publishing this on
the Play Store will require either filing an exception (approval is not guaranteed) or
sideloading the APK/AAB directly to each admin's phone.

Sideloading flow we recommend:
1. Enable "Install unknown apps" for your file manager or Chrome
2. Download the APK from your own server (or AirDrop / Nearby Share it over)
3. Install
4. On Android 13+: Settings → Apps → TrackMarg Reminder → ⋮ → Allow restricted
   settings → enable
5. Grant SEND_SMS, READ_PHONE_STATE, READ_PHONE_NUMBERS, POST_NOTIFICATIONS, and
   battery-optimisation exemption

## File tour

```
android-sender/
├── app/
│   ├── src/main/
│   │   ├── AndroidManifest.xml            # Permissions + network_security_config + receivers
│   │   ├── java/in/trackmarg/reminder/
│   │   │   ├── ReminderApp.kt             # Application class, schedules the periodic worker
│   │   │   ├── MainActivity.kt            # Compose host, Login ↔ Status screens
│   │   │   ├── data/
│   │   │   │   ├── BuildConfig.kt         # DEFAULT_API_BASE
│   │   │   │   ├── TokenStore.kt          # EncryptedSharedPreferences
│   │   │   │   ├── ReminderApi.kt         # Retrofit interface + /due, /result, /heartbeat DTOs
│   │   │   │   └── ApiClient.kt           # OkHttp + Bearer interceptor + Json
│   │   │   ├── sms/
│   │   │   │   ├── SmsSender.kt           # divideMessage + sendMultipartTextMessage + sent-PendingIntent await
│   │   │   │   └── SimRegistry.kt         # SubscriptionManager → labelled SIM list
│   │   │   ├── work/
│   │   │   │   ├── ReminderWorker.kt      # Due → Send → Result + run-summary heartbeat
│   │   │   │   └── HeartbeatSender.kt     # On-open + post-run heartbeat
│   │   │   └── ui/
│   │   │       ├── LoginScreen.kt
│   │   │       ├── SimPickerScreen.kt
│   │   │       ├── StatusScreen.kt
│   │   │       └── PermissionsScreen.kt
│   │   └── res/xml/network_security_config.xml
│   └── build.gradle.kts
├── build.gradle.kts
├── settings.gradle.kts
├── gradle/libs.versions.toml
└── README.md (this file)
```

The Gradle wrapper (`gradlew`, `gradlew.bat`, `gradle/wrapper/`) is **not checked in** —
Android Studio generates it on first sync.
