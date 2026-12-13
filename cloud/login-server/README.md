# Smile Media Streamer login server

A small Cloudflare Worker that lets people sign in to Smile Media Streamer with their **email address** (or a username
they pick) or with **Google**, instead of a password kept on each PC. It runs on Cloudflare's free plan, on a
`workers.dev` address, so no domain is needed. It isn't part of the desktop app's build.

## What it keeps, and what it doesn't

- **Kept (in a Cloudflare D1 database):** each account's email address, optional username, Google ID if linked, and a
  check value for the password. Also short-lived email codes, rate-limit counters, and a key for each PC that uses it.
- **Never sent here:** passwords. The PC stretches the password with scrypt first, and this server stores only a keyed
  hash of that (keyed with the `PEPPER` secret), so even a copy of the database doesn't reveal or test passwords.
- **Never kept here:** anything about anyone's library, watch history, profiles, roles or kids. Who may use which PC is
  decided on that PC. Kids profiles stay on their PC and never get an account here.
- Accounts that are never confirmed are deleted after 7 days; codes, lockouts and unfinished Google sign-ins sooner
  (a daily cleanup at 04:17 UTC).

## Setting it up (once)

You need Node.js (already on this PC), a free Cloudflare account, a free Brevo account for the emails, and a Google
account for "Continue with Google". Run the commands in PowerShell **in this folder** (`cloud\login-server`). Wrangler
(Cloudflare's command-line tool) is already in `node_modules`; on another PC run `npm install` here first.

Nobody else needs to see your keys: each `wrangler secret put` asks for the value and sends it straight to Cloudflare.
Never write a key into a file in this folder.

### 1. Sign in to Cloudflare

```powershell
npx wrangler login
```

A browser opens: sign in to Cloudflare and allow Wrangler.

### 2. Put the login server online

```powershell
npx wrangler deploy
```

- The first time, Cloudflare asks you to pick a `workers.dev` subdomain if your account has none yet. **Every
  installed copy of the app can see this address**, so pick one that isn't your name or email
  (for example `smile-media-streamer`).
- Wrangler also creates the database (`smile-media-streamer-login`) by itself. The login server makes its own tables
  the first time it runs, so there is no separate database step.
- At the end it prints the address, like `https://smile-media-streamer-login.<your-subdomain>.workers.dev`.
  You'll need it below.

### 3. Add the PEPPER secret (required)

A long random value that makes the stored password checks useless without it. This makes one and sends it to
Cloudflare without showing it:

```powershell
node -e "process.stdout.write(require('crypto').randomBytes(32).toString('base64url'))" | npx wrangler secret put PEPPER
```

**Never change or delete it once people have accounts:** every password would stop working (people could still get in
with "Forgot password?"). Until it is set, the address answers "not set up yet".

### 4. Sign-in emails (Brevo, free: 300 emails a day)

The codes for confirming an email address and for "Forgot password?" are sent through Brevo.

1. Make a free account at brevo.com.
2. **Senders, Domains & Dedicated IPs → Senders → Add a sender**: the address the emails come from (your Gmail works),
   then confirm it from the email Brevo sends you.
3. **SMTP & API → API keys → Generate a new API key**, and copy it.
4. Send both to Cloudflare (each command asks for the value):

```powershell
npx wrangler secret put BREVO_KEY
```

```powershell
npx wrangler secret put SENDER_EMAIL
```

Emails sent through Brevo "from" a Gmail address sometimes land in spam; the app already tells people to check there.
The login server sends at most 280 emails a day and 6 an hour to any one address, under Brevo's free limit.

### 5. "Continue with Google" (optional)

1. Go to console.cloud.google.com and create a project (any name, e.g. "Smile Media Streamer").
2. **Google Auth Platform** (older screens: **APIs & Services → OAuth consent screen**): app name
   "Smile Media Streamer", your support email, audience **External**. Only the basic `openid` and `email` scopes are
   used, so Google doesn't need to review the app. Under **Audience**, choose **Publish app** so anyone can sign in
   (while it is in "Testing", only the test users you list can).
3. **Clients → Create client** (older screens: **Credentials → Create credentials → OAuth client ID**), type
   **Web application**. Under **Authorized redirect URIs** add your address from step 2 followed by
   `/google/callback`, e.g. `https://smile-media-streamer-login.<your-subdomain>.workers.dev/google/callback`.
4. Copy the client ID and client secret, and send them to Cloudflare:

```powershell
npx wrangler secret put GOOGLE_CLIENT_ID
```

```powershell
npx wrangler secret put GOOGLE_CLIENT_SECRET
```

Leave this step out and the app simply doesn't show "Continue with Google".

### 6. Check it

Open your address in a browser. It should show something like
`{"service":"smile-media-streamer-login","version":1,"email":true,"google":true}`:
`email` is true once step 4 is done, `google` once step 5 is.

### 7. Connect the app

- **On a PC that already runs the app:** sign in as an admin on that PC, open **Settings → Signing in → Login server
  (admins)**, paste the address and choose **Save login server**. From then on, the sign-in screen offers email,
  username and Google sign-in, and each existing profile is asked once to link an email address or Google account.
- **For new installs (builds):** create `lib\login-server.local.json` in the project folder with
  `{ "url": "https://smile-media-streamer-login.<your-subdomain>.workers.dev" }`. The next build puts it into the app,
  but it's never published with the source (`*.local.json` is git-ignored). Without it, the app signs in the old way
  until an admin sets a login server in Settings.

## Changing it later

- After editing `src/`, run `npx wrangler deploy` again (the database, secrets and address stay).
- To replace a key: run its `npx wrangler secret put …` again. Never `PEPPER` (see step 3).
- To see what it's doing: `npx wrangler tail` shows its log live.
- Cloudflare dashboard: **Workers & Pages → smile-media-streamer-login** (usage, logs, secrets), and
  **Storage & Databases → D1** for the database.

## Testing on this PC

Nothing here touches the real login server or sends real emails.

- `npx wrangler dev` runs it at `http://127.0.0.1:8787` with the values in `.dev.vars` (local only, never published),
  which keeps emails in a local outbox (`/dev/outbox`) and uses a fake Google on port 8799.
  In the Claude app this is the launch configuration **login-server-dev**.
- `node test/run.js` tests the login server itself (with it running).
- `node ..\..\tools\test-cloudlogin.js` tests the app against it end to end. It also needs a throwaway app server with
  an empty data folder on port 8441: the launch configuration **login-app-test**.

## Free plan limits

Cloudflare's free plan allows 100,000 requests a day and 10 ms of CPU time per request, which is why the PC does the
slow password stretching, not this server. D1's free plan allows 5 GB and millions of reads a day, far more than this
needs.
