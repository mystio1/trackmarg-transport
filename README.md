# Transport Manager Application

Customer, trip and billing management app for Transport Manager — built with React and a
self-hosted Node.js server (no cloud storage bills). Admin runs the server on one PC; drivers
and the admin connect to it from their phones (via LAN or a Cloudflare Tunnel for access from
anywhere) using the mobile app built with Capacitor.

## Project Structure

- `src/` - React frontend (shared by web, Android and iOS builds)
- `backend/` - Self-hosted Node.js server (zero external dependencies) + JSON file database
  (`backend/data/db.json`)
- `android/`, `ios/` - Capacitor native app projects
- `public/` - Static assets
- `dist/` - Build output (served by the backend in production)

## How it works

- The **admin** runs `npm run start` on an office PC/laptop. This is "the server" — all data
  (customers, trips, bills) lives in `backend/data/db.json` on that machine. No cloud storage
  costs.
- When the admin signs up, a **group code** is generated. Drivers enter that code (or scan the
  admin's join QR code) to link their account to the admin's business.
- Drivers submit trip details (pickup/drop, material, amount, advance, etc.) from their phone.
  These land in the admin's "Pending Approvals" queue in real time and become official once
  approved.
- Bills are generated instantly from a customer's trips, with the business's own logo/colors/
  bank details (editable by the admin under Settings → Bill Branding).
- For drivers away from the office WiFi, run a Cloudflare Tunnel alongside the server so the
  same PC is reachable over the internet — see `CLOUDFLARE_TUNNEL.md`.

## Development

### Prerequisites

- Node.js (v18 or later)

### Setup

```
npm install
cp .env.example .env   # then fill in Gmail app password etc.
```

### Running

```
npm run dev       # Vite dev server (frontend only, hot reload)
npm run server    # Backend API + serves the built frontend
npm run start     # Build frontend, then start the backend (what the admin runs day-to-day)
```

### Building the mobile apps

```
npm run mobile:sync   # builds the frontend and syncs into android/ and ios/
```

Then open `android/` in Android Studio or `ios/` in Xcode to build/run on a device or emulator.

### Backups

Use the Backup/Restore option in the app menu to download/upload a JSON snapshot of all
customers and trips at any time. Since everything lives in one file
(`backend/data/db.json`), you can also just copy that file to back it up manually.

## SMS Reminders (Android gateway)

TrackMarg sends automated payment-due SMS reminders through an Android phone that acts as an
SMS gateway. The server (this app) decides **who** to remind and **when**; the phone physically
sends the SMS from its real SIM.

The gateway app is the open-source [SMS Gateway for Android][gw] (package: `app.sms_gate`).

[gw]: https://docs.sms-gate.app

### 1. Install the gateway app

1. On any Android phone with an active SIM and an SMS pack:
   - Install **SMS Gateway for Android** from the [official releases](https://docs.sms-gate.app/getting-started/android/)
     (Google Play's SEND_SMS policy now forbids general-purpose SMS senders, so the APK is only
     distributed outside the Play Store).
2. Pick a connection mode inside the app:
   - **Local** — phone and TrackMarg server on the same Wi-Fi/LAN. Fastest, no third party.
   - **Cloud** — relayed through `https://api.sms-gate.app`. Works from anywhere; your customer
     numbers + message text pass through that relay.
   - **Private** — your own self-hosted gateway server (Docker).
3. The app shows a username, password and address — keep that screen open.

### 2. Configure TrackMarg

1. In TrackMarg → **Reminder Activity → Reminder settings → SMS Gateway (Android)**:
   - Pick the matching **Connection mode**.
   - Paste the **Base URL** shown in the Android app (e.g. `http://192.168.1.42:8080` for local,
     `https://api.sms-gate.app` for cloud, your HTTPS origin for private).
   - Paste the **Username** and **Password** from the Android app.
   - Pick **SIM 1** or **SIM 2** (or leave blank to let the phone choose).
   - Click **Save settings**.
2. A **Webhook signing key** appears on screen. Copy it, then in the Android app go to
   **Settings → Webhooks → Signing Key** and paste it there. This lets the server verify that
   webhook callbacks really came from your gateway.
3. Click **Test connection** — a 10-second round-trip to the gateway. Fix any errors it reports
   (see table below).
4. Click **Send test SMS** to your own number. If it arrives, the pipeline works.

### 3. Keep the phone awake

Android aggressively suspends background apps. On the sender phone:
- Disable battery optimisation for *SMS Gateway for Android* (Settings → Battery → App battery
  management → No restrictions).
- Enable autostart. Instructions vary per brand:
  - **Xiaomi/Redmi/POCO**: Settings → Apps → Autostart → enable for the gateway.
  - **Oppo/Realme**: Settings → Battery → Power Saving → App quick freeze → exclude the gateway.
  - **Vivo/iQOO**: Settings → Battery → Background power consumption management → allow.
  - **Samsung**: Settings → Device care → Battery → Background usage limits → remove from Deep
    sleeping.
- Keep the phone **plugged into power** and connected to Wi-Fi (local mode) or mobile data
  (cloud/private).

### 4. Network reachability

- **Local mode**: both the TrackMarg server and the phone must be on the same network. The
  phone must also be able to reach `PUBLIC_BASE_URL` for webhook delivery; if it can't, set
  up a Cloudflare tunnel or just rely on the server's 10-minute status poll fallback.
- **Cloud / private mode**: the phone needs internet; the server needs to reach the gateway's
  base URL and be reachable at `PUBLIC_BASE_URL` for webhook callbacks.

### 5. Privacy

- **Cloud mode** sends every customer phone number and SMS text through
  `api.sms-gate.app`. The upstream project doesn't retain content by default, but if your
  privacy requirements don't allow a third-party relay to see customer data, use **local** or
  **private** mode, and consider enabling the Android app's end-to-end encryption
  (`encryptionPassphrase` in Settings).
- The gateway password is encrypted at rest (AES-256-GCM via `REMINDER_ENC_KEY`) and never
  returned in API responses.
- Server logs mask phone numbers down to the last 4 digits.

### 6. Dry-run mode (no phone needed)

Set `GATEWAY_DRY_RUN=true` in `.env` to make the server pretend every send succeeded without
actually calling the gateway. Lets you exercise the full cron + scheduling + webhook flow
locally; every `ReminderLog` row flips to `SENT` without leaving the process.

For a browser-only demo (no backend, no phone), build with `VITE_REMINDER_DEMO=true`. The
Reminder Activity tab then reads and writes `localStorage` and exposes "Simulate check-in" /
"Simulate send all due" buttons.

### 7. Required env vars

| Variable            | Purpose                                                                      |
|---------------------|------------------------------------------------------------------------------|
| `REMINDER_ENC_KEY`  | 32-byte base64 key that encrypts the gateway password at rest. Required.     |
| `PUBLIC_BASE_URL`   | Public server URL the phone POSTs webhook callbacks to.                      |
| `GATEWAY_DRY_RUN`   | `true` to skip real HTTP; default off.                                       |

Generate `REMINDER_ENC_KEY` with: `openssl rand -base64 32`.

### 8. Troubleshooting

| Status on Activity tab | Meaning                                                                          | Fix |
|------------------------|----------------------------------------------------------------------------------|-----|
| `GATEWAY_DOWN`         | Server hasn't got an OK from the gateway in 15 min.                              | Is the phone on? Is the app running? Any wrong Base URL? |
| `GATEWAY_ERROR`        | A send failed. Error message is on the card.                                     | Check the Android app's own log; carrier issue? SIM out of balance? |
| `NOT_CONFIGURED`       | Gateway credentials missing.                                                     | Fill in Settings → SMS Gateway block, Save. |
| `auth failed` / `401`  | Username or password doesn't match what the Android app shows.                   | Open the app, verify username/password, paste again. |
| SMS **failed**         | Carrier rejected it (no SMS pack, no balance, blocked number).                   | Top up the SIM's SMS plan; try a different number. |
| SMS not **delivered**  | Sent to carrier, but no delivery receipt. Normal for some carriers.              | `sms:sent` means "handed over"; delivered is best-effort. |
| Wrong SIM used         | Phone ignored `simNumber`.                                                       | Some phones expose SIMs in reverse order; try the other value. |

### Google Play SEND_SMS caveat

The gateway app can't be published on Google Play — Google's policy forbids general-purpose
SMS-sending apps that don't fit a narrow set of use cases (default SMS handler, OTP relay,
etc). That's why it ships as a direct APK from `sms-gate.app`. If you'd prefer not to
sideload, use **cloud** mode with a SIM dedicated to a small VoIP-SMS provider instead.
