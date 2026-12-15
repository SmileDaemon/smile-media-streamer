# Smile Media Streamer login server

A small Cloudflare Worker that lets people sign in to Smile Media Streamer with their **email address** (or a username
they pick) or with **Google**, instead of a password kept on each PC. It runs on Cloudflare's free plan, on a
`workers.dev` address, so no domain is needed. It isn't part of the desktop app's build.

## What it keeps, and what it doesn't

- **Kept (in a Cloudflare D1 database):** each account's email address, optional username, Google ID if linked, and a
  check value for the password. Also short-lived email codes, rate-limit counters, a key for each PC that uses it, and for sign-ins on the website's Account page a hash of a session token that lasts about an hour.
- **Never sent here:** passwords. The PC stretches the password with scrypt first, and this server stores only a keyed
  hash of that (keyed with the `PEPPER` secret), so even a copy of the database doesn't reveal or test passwords.
- **Never kept here:** anything about anyone's library, watch history, profiles, roles or kids. Who may use which PC is
  decided on that PC. Kids profiles stay on their PC and never get an account here.
- Accounts that are never confirmed are deleted after 7 days; codes, lockouts and unfinished Google sign-ins sooner
  (a daily cleanup at 04:17 UTC).

## Setting it up (once)

You need Node.js (already on this PC), a free Cloudflare account, and a Gmail account for sending the emails (step 4). Run the commands in PowerShell **in this folder** (`cloud\login-server`). Wrangler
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

### 4. A Google Cloud project (for the emails and "Continue with Google")

The codes for confirming an email address and for "Forgot password?" are sent from a Gmail account through Gmail's
own API, so they pass Gmail's, Yahoo's and Microsoft's sender checks without a domain of your own, and need no app
password. The same Google project also gives you "Continue with Google".

1. **Make a new Gmail account just for sending** (accounts.google.com → Create account), e.g.
   `smilemediastreamer.app@gmail.com`. People see this address on the codes, with the name "Smile Media Streamer".
2. Go to **console.cloud.google.com** (signed in with any Google account you'll keep, e.g. your own) and create a
   project, e.g. "Smile Media Streamer".
3. **APIs & Services → Library**: search for **Gmail API** and choose **Enable**.
4. **Google Auth Platform** (older screens: **APIs & Services → OAuth consent screen**):
   - **Branding**: app name "Smile Media Streamer", your support email and developer contact email.
   - **Audience**: **External**, then **Publish app** so it is "In production". (While it is "Testing", only listed
     test users can sign in, and the Gmail connection would stop working after 7 days.)
5. **Clients → Create client** (older screens: **Credentials → Create credentials → OAuth client ID**), type
   **Web application**, name "Smile Media Streamer login server". Under **Authorized redirect URIs** add both, with
   your address from step 2:
   - `https://smile-media-streamer-login.<your-subdomain>.workers.dev/google/callback`
   - `https://smile-media-streamer-login.<your-subdomain>.workers.dev/gmail/callback`
6. Copy the **client ID** and **client secret** it shows. Send them, and the sending Gmail address from point 1, to
   Cloudflare (each command asks for the value):

```powershell
npx wrangler secret put GOOGLE_CLIENT_ID
```

```powershell
npx wrangler secret put GOOGLE_CLIENT_SECRET
```

```powershell
npx wrangler secret put GMAIL_USER
```

"Continue with Google" works from here on. It only asks people for their email address, so Google doesn't need to
review the app.

### 5. Connect the sending Gmail account (once)

Open `https://smile-media-streamer-login.<your-subdomain>.workers.dev/gmail/connect` in a browser and sign in as the
**sending** Gmail account (the GMAIL_USER one; no other account is accepted).

- Google says **"Google hasn't verified this app"**, because sending email is a permission Google reviews for public
  apps. It is your own app, and only this one account ever grants it: choose **Advanced → Go to … (unsafe)**.
- Tick **"Send email on your behalf"** and choose **Continue**. The login server can only send from the account, not
  read its mail. The page then says **Gmail connected**.
- **"Access blocked: … has not completed the Google verification process"** means the app is still "Testing": go
  back to step 4.4, choose **Publish app** under **Audience** so it says "In production", and open the link again.

The login server keeps Google's key for this sealed in its database. It sends at most 280 emails a day and 6 an hour
to any one address, well under Gmail's limit. If the codes ever stop (the account's password changed, or the access
was removed at myaccount.google.com/connections), open `/gmail/connect` again.

### 6. Check it

Open your address in a browser. It should show something like
`{"service":"smile-media-streamer-login","version":1,"email":true,"google":true}`:
`google` is true once step 4 is done, `email` once step 5 is.

### 7. Connect the app

- **On a PC that already runs the app:** sign in as an admin on that PC, open **Settings → Account → Signing in → Login server
  (admins)**, paste the address and choose **Save login server**. From then on, the sign-in screen offers email,
  username and Google sign-in, and each existing profile is asked once to link an email address or Google account.
- **For new installs (builds):** create `lib\login-server.local.json` in the project folder with
  `{ "url": "https://smile-media-streamer-login.<your-subdomain>.workers.dev" }`. The next build puts it into the app,
  but it's never published with the source (`*.local.json` is git-ignored). Without it, the app signs in the old way
  until an admin sets a login server in Settings.

## The website's Account page

The website (`docs/account.html`, on GitHub Pages) lets people sign in to their account in a browser: sign in with email
or username and password or with Google, create an account and confirm the email code, Forgot password, and once
signed in change the username or password, link or unlink Google, delete the account, and sign out.

- **Turning it on:** put the login server's address in `docs/account.html` in two places, the `login-server` meta and
  the `connect-src` of its Content-Security-Policy. Until then the page says accounts can't be managed there yet.
  Nothing else to set up: no new secrets, and Google uses the same `/google/callback` address as before.
- **Routes:** `POST /web/*` (`webRoute` in `src/index.js`). The PC routes are unchanged.
  - Only the website's origin, `https://smiledaemon.github.io`, gets in (CORS; anything else gets 404). With
    `DEV_OUTBOX=1` (local testing) `http://localhost` and `http://127.0.0.1` on any port are let in too.
  - Rate limits and lockouts count per IP address (`cf-connecting-ip`) where the PC routes count per PC: 600
    requests an hour, 60 wrong passwords an hour, plus the same per-account lockout (10 wrong passwords, 15 minutes).
  - The page stretches the password itself with exactly the same scrypt settings as the app (a copy of
    `@noble/hashes` in `docs/assets/vendor/noble-hashes`, MIT), so one password check works on PCs and the website.
  - Signing in gives a random session token for an hour (`web_sessions` keeps only its hash). The page keeps it in
    the tab's sessionStorage and sends it as `authorization: Bearer <token>`; no cookies. Sign out, a new password, a
    password reset, unlinking Google and deleting the account end it (a change made on the page keeps that page's own
    sign-in).
  - Every change (username, password, link or unlink Google, delete) needs the password again, or a code emailed with
    `/web/code`, like `/account/update` and `/account/delete` for PCs. The account is always the signed-in one.
  - "Continue with Google" from the page returns only to exactly `https://smiledaemon.github.io/smile-media-streamer/account.html`.
    The flow is tied to a random secret the page keeps (only the browser that started can finish it), and PCs and the
    page can't collect each other's flows. Linking Google to a signed-in account refuses a Google account that is
    already another account's.
  - The server still never learns anything about anyone's library, roles or kids profiles.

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
- `node test/run.js` tests the login server itself (with it running), and `npm run test:gmail` the Gmail sending
  (with a stand-in for Google; no email is sent).
- `node test/web.js` tests the website's `/web/*` routes (with it running; not at the same time as `test/run.js`,
  as both use port 8799 for the stand-in Google). To try `docs/account.html` itself, serve `docs/` on
  `http://localhost:<port>` with the page's `login-server` meta and `connect-src` set to `http://127.0.0.1:8787`
  (or open it with `?server=http://127.0.0.1:8787` and that address in `connect-src`).
- `node ..\..\tools\test-cloudlogin.js` tests the app against it end to end. It also needs a throwaway app server with
  an empty data folder on port 8441: the launch configuration **login-app-test**.

## Free plan limits

Cloudflare's free plan allows 100,000 requests a day and 10 ms of CPU time per request, which is why the PC does the
slow password stretching, not this server. D1's free plan allows 5 GB and millions of reads a day, far more than this
needs.
