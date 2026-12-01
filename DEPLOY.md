# Putting Nexus Ledger online (Vercel + Neon or Supabase)

Both have free tiers that are enough for a demo and first testers. Check their current limits before relying on them.

## 1. Database (Neon or Supabase)

1. Create a project. Choose PostgreSQL 16 or newer and a region close to your customers.
2. Copy the **direct** (non-pooled) connection string. On your computer put it in `.env` as `DIRECT_URL`.
3. Run `npm run db:migrate`. This creates the tables, the three database roles and the security rules.
   The migrations need no superuser and no BYPASSRLS attribute. This was tested here against a plain non-superuser owner,
   not against Neon or Supabase themselves, so watch the output the first time.
4. Give the three roles real passwords. On your own computer run `npm run secrets -- --db-host <pooled-host>:5432/<db>`.
   It writes `secrets.local.sql` and `secrets.local.env` (git ignores both). Run the SQL once in the provider's SQL editor
   or with `psql "$DIRECT_URL" -f secrets.local.sql`. It sets new passwords for the three roles.
5. The three connection strings are already in `secrets.local.env`: `DATABASE_URL` (nexus_app), `AUTHN_DATABASE_URL`
   (nexus_authn) and `SERVICE_DATABASE_URL` (nexus_service), each using the provider's **pooled** host.

## 2. App (Vercel)

1. Push this folder to a GitHub repository and import it in Vercel. The defaults work (`npm run build`).
2. Add environment variables: every line of `secrets.local.env` (the three database URLs, `AUTH_SECRET`, `JWT_SECRET`,
   `CRON_SECRET`), and `APP_URL` (your site address, no trailing slash). Then delete both secrets files. The server refuses
   to start sign-ins with the example secrets or ones shorter than 32 characters. [KEYS.md](KEYS.md) lists every key.
3. Deploy, open the site and create your account.

## 3. Optional services

| Service | Variables | Notes |
|---|---|---|
| Paystack | `PAYSTACK_SECRET_KEY`, `PAYSTACK_PLAN_CODE`, `PAYSTACK_PLAN_CODE_MULTI` | Create two monthly plans (R250 and R470) in the Paystack dashboard. Set the webhook URL to `https://your-site/webhooks/paystack`. |
| Resend | `RESEND_API_KEY`, `EMAIL_FROM` | Verify your sending domain in Resend first. |
| Anthropic (Claude) | `ANTHROPIC_API_KEY`, optional `RECEIPT_MODEL` | Reads receipt photos on the Receipts screen (default model `claude-opus-5-5`). Without it, receipts are typed in by hand. Receipt images are sent to Anthropic to be read: mention this in your privacy policy (POPIA). |
| Daily jobs | `CRON_SECRET` | Payment reminders go out each morning. `vercel.json` schedules `/api/cron/daily` at 05:00 UTC (07:00 SAST) and Vercel sends the secret automatically. On your own server, call it from cron: `curl -H "Authorization: Bearer $CRON_SECRET" https://your-site/api/cron/daily`. |
| WhatsApp (Meta) | `WHATSAPP_ACCESS_TOKEN`, `WHATSAPP_PHONE_NUMBER_ID` | Optional second channel for reminders. Create an approved template named `payment_reminder` with five body parameters: customer name, invoice number, amount, due date, pay link. |
| S3 or R2 | `S3_BUCKET`, `S3_ACCESS_KEY_ID`, `S3_SECRET_ACCESS_KEY`, `S3_REGION`, and for R2 `S3_ENDPOINT` | Required for file attachments on Vercel. Without it attachments return a clear "not set up" message. |

## Things that behave differently on serverless hosting

- **Rate limiting** on sign-in is counted per server instance, so on Vercel it is only a speed bump. Add a shared limiter
  (for example Upstash) or Vercel's firewall rules before a public launch.
- **Database connections.** Always use the pooled connection strings for the three app roles. `DB_POOL_MAX` (default 5)
  caps connections per role per instance.
- **Backups.** Free database tiers keep little or no history. Schedule `pg_dump` yourself or pay for point-in-time recovery
  before real customers rely on it.
- **Invoice pay links** use the same Paystack key as subscriptions, so that money lands in your account. Each company needs
  its own Paystack key before pay links are used for real.

## Updating

The app tells owners and admins when a newer version is out (a banner, and Settings > Updates with the release notes).
It reads this project's GitHub releases; for a private repository set `UPDATE_CHECK_TOKEN` to a GitHub token that can
read it, point `UPDATE_CHECK_URL` at another feed, or turn checks off with `UPDATE_CHECK=off`.

**The database updates itself.** `npm run build` applies any new database changes before the new code goes live, using
`DIRECT_URL`. If a change fails it is rolled back and the build stops, so the live site keeps running the old version.

### On Vercel

1. Add `DIRECT_URL` (the owner connection string) to the project's environment variables, so builds can update the database.
2. Merge the new version into the branch Vercel deploys. Vercel builds it, the build updates the database, and the new
   version goes live.

### On your own server

Install with `git clone` so the app can update itself. Then:

```bash
npm run update:check        # is there a newer version? changes nothing
npm run update              # back up, install, update the database, restart, check, roll back on failure
```

`npm run update` backs up the database to `backups/` with `pg_dump` (needs the PostgreSQL client tools and `DIRECT_URL`),
checks out the newest `vX.Y.Z` release, installs and builds it, restarts the app with `UPDATE_RESTART_CMD`
(for example `pm2 restart nexus` or `sudo systemctl restart nexus`), and waits for `APP_URL/health` to report the new
version. If the build fails or the new version does not answer within 90 seconds, it puts the previous version back.
Database changes are additive, so the previous version keeps working; restore a backup with
`pg_restore --clean --if-exists --dbname="$DIRECT_URL" backups/<file>.dump` only if the data itself looks wrong.

Options: `--yes` (no question asked), `--channel=main` (follow the latest commit on main instead of releases),
`--no-backup`. To update every night at 03:15, add a cron line:

```
15 3 * * * cd /srv/nexus && npm run update -- --yes >> backups/update.log 2>&1
```

### Publishing a new version

1. Raise `version` in `package.json` and add a section for it at the top of `CHANGELOG.md`.
2. Merge to main, then tag and push: `git tag v2.2.0 && git push origin v2.2.0`.
3. The Release workflow publishes the GitHub release with the changelog section as its notes. Running installs then
   show "2.2.0 is available", and servers on nightly updates install it.

## Connections to other apps

Events for webhooks, Slack, Teams and email are sent straight after the change. Anything that fails is retried, and the
daily job (`/api/cron/daily`) also sends the morning digest, runs the Google Drive backups and retries what is waiting.
On a server where you control cron, call it more often for faster retries, for example every 15 minutes:
`*/15 * * * * curl -s -H "Authorization: Bearer $CRON_SECRET" https://your-site/api/cron/daily` (reminders and backups
only run once a day; a second call the same day skips them).

Shop orders arrive at `https://your-site/webhooks/shopify?c=…` and `https://your-site/webhooks/woocommerce?c=…`; the
Apps page shows the exact address for each shop. Google Drive needs `GOOGLE_CLIENT_ID` and `GOOGLE_CLIENT_SECRET`
(see KEYS.md).

## Installing Nexus as an app

Nexus is a web app, so every installed copy opens your live site and stays in sync. Deploy it first (above), then send
people to **your-site/download**. That page puts their own device first, shows a one-click **Install** button where the
browser offers one, and links to the Windows, Mac and Android files once you have published them (below). The sign-in
page links to it ("Get the app"), and so does Settings > Install the app.

| Device | How |
|---|---|
| Android | Chrome menu (⋮) > **Install app**, or the Android APK below |
| iPhone / iPad | Open in **Safari** > Share > **Add to Home Screen** (Apple only allows home-screen apps or the App Store) |
| Windows | The Windows installer below, or in **Chrome** or **Edge** the install icon in the address bar |
| Mac | The Mac app below, or Safari > File > **Add to Dock**, or the install icon in Chrome |

Without a connection the app shows "You're offline" and reconnects by itself; financial data is never stored on the device.

**Publishing the files.** When you run the **Android app** or **Desktop apps** workflow by hand (Actions > workflow >
Run workflow, with your site address and "Put the file on the public download page" ticked), the files are uploaded to
a GitHub release named `apps` under fixed names: `Nexus-Ledger-Setup.exe`, `Nexus-Ledger-Mac.dmg` and `Nexus-Ledger.apk`.
The /download page checks that release every ten minutes and shows a download button for each file it finds. The
release is marked as a pre-release, so it never shows up as a Nexus update. Set `APP_DOWNLOADS_REPO` (owner/repo) if your
code lives in another repository, or `APP_DOWNLOADS=off` to show only the browser install steps.

**The GitHub Pages demo** (`docs/demo/`, linked from the Nexus website at `docs/index.html`) installs too: open it and press **Install app** in the demo banner (on iPhone it shows
the Safari steps). It works offline, because the demo keeps its sample books in the browser.

### Android app (APK)

The `android/` folder is a small Android app that opens your Nexus site full-screen (a Trusted Web Activity: Chrome
runs it, so everything works as on the web). GitHub builds it:

1. **Make a signing key once** and keep it safe. Phones only accept updates signed with the same key:
   ```bash
   keytool -genkeypair -v -keystore nexus.jks -alias nexus -keyalg RSA -keysize 2048 -validity 10000
   base64 -w0 nexus.jks > nexus.jks.b64     # macOS: base64 -i nexus.jks -o nexus.jks.b64
   ```
2. In GitHub > Settings > Secrets and variables > Actions, add `ANDROID_KEYSTORE_BASE64` (the contents of
   `nexus.jks.b64`), `ANDROID_KEYSTORE_PASSWORD`, `ANDROID_KEY_ALIAS` (`nexus`) and `ANDROID_KEY_PASSWORD`.
3. Actions > **Android app** > **Run workflow**, and enter your site address (for example `https://books.example.co.za`).
4. Download the APK from the run's **Artifacts**. The run summary shows a line `ANDROID_CERT_SHA256=...`: add that
   to your site's environment variables (and `ANDROID_PACKAGE_NAME` if you changed `appId`) and redeploy. Android then
   opens the app full-screen without a browser bar; until then it opens with a small address bar.
5. Install: send the APK to the phone and open it (allow "Install unknown apps" for the browser or file manager), or
   upload it to the Google Play Console to publish it in the Play Store.

Without the secrets the workflow still builds, with a temporary key: fine for trying it out, but each build is signed
differently, so phones cannot update from one to the next.

### Windows and Mac apps

The `desktop/` folder is a small desktop app (Electron) that opens your Nexus site in its own window, with a desktop
and Start-menu icon. Pages from your site stay in the app; payment and other outside links open in the browser.
Without a connection it shows "You're offline" with a Try again button. GitHub builds the installer:

1. Actions > **Desktop apps** > **Run workflow**, and enter your site address (for example `https://books.example.co.za`).
2. When the run finishes (about 5 to 10 minutes) both files are on the /download page. They are also under the run's
   **Artifacts**: **nexus-ledger-windows** (`Nexus-Ledger-Setup-<version>.exe`) and **nexus-ledger-mac** (a `.dmg`
   that runs on both Apple-silicon and Intel Macs).
3. Windows: run the .exe. It installs for the current user (no administrator needed) and you can choose the folder.
   Mac: open the .dmg and drag Nexus Ledger into Applications.

The installer is not code-signed unless you add a certificate, so Windows SmartScreen says "Windows protected your PC":
click **More info** > **Run anyway**. To remove that warning, buy a code-signing certificate (.pfx) and add the
repository secrets `WINDOWS_CERT_BASE64` (`base64 -w0 cert.pfx`) and `WINDOWS_CERT_PASSWORD`; the next build is signed.
The Mac app is not signed by Apple (that needs a paid Apple Developer account, about $99 a year, and notarisation),
so the first time it opens the Mac refuses: open System Settings > Privacy & Security and click **Open Anyway**.
Because the app shows your live site, updates to Nexus reach it straight away; rebuild the installer only to change
the site address or the app itself. To try it locally: `cd desktop && npm install && npm start`.
