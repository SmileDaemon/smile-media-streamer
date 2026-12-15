// The login server's tables. The Worker makes them itself on first use (ensureSchema in index.js), so setting up needs
// no separate database step. Nothing about anyone's library is kept here: accounts and what sign-in needs.
// Changing them later: add statements that are safe to run again (CREATE ... IF NOT EXISTS), never edit these.
export const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS accounts (
    id TEXT PRIMARY KEY,                      -- random; each PC links its local profile to this
    email TEXT NOT NULL UNIQUE COLLATE NOCASE,
    email_verified INTEGER NOT NULL DEFAULT 0,
    username TEXT UNIQUE COLLATE NOCASE,      -- optional; can be typed instead of the email
    salt TEXT,                                -- for the scrypt the PC does before sending; NULL = no password (Google only)
    kdf TEXT,
    verifier TEXT,                            -- HMAC(PEPPER, stretched key): the password itself never reaches this server
    google_sub TEXT UNIQUE,
    created INTEGER NOT NULL,
    updated INTEGER NOT NULL
  )`,
  // one-time email codes (confirm an address, reset a password); only a keyed hash of the code is kept
  `CREATE TABLE IF NOT EXISTS codes (
    email TEXT NOT NULL COLLATE NOCASE,
    purpose TEXT NOT NULL,
    code_hash TEXT NOT NULL,
    expires INTEGER NOT NULL,
    tries INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (email, purpose)
  )`,
  // each Smile Media Streamer PC that uses this server (only a hash of its secret)
  `CREATE TABLE IF NOT EXISTS pcs (
    id TEXT PRIMARY KEY,
    secret_hash TEXT NOT NULL,
    created INTEGER NOT NULL,
    last_seen INTEGER NOT NULL
  )`,
  // "Continue with Google" in progress: started by a PC, finished in a browser, collected by the same PC
  `CREATE TABLE IF NOT EXISTS google_flows (
    id TEXT PRIMARY KEY,
    pc_id TEXT NOT NULL,
    verifier TEXT NOT NULL,                   -- PKCE
    return_to TEXT NOT NULL,                  -- the PC's /api/login/google/done address
    created INTEGER NOT NULL,
    account_id TEXT,
    done_hash TEXT,                           -- hash of the one-time code handed back through the browser
    tries INTEGER NOT NULL DEFAULT 0,
    error TEXT
  )`,
  // counters for rate limits and lockouts
  `CREATE TABLE IF NOT EXISTS limits (
    key TEXT PRIMARY KEY,
    count INTEGER NOT NULL,
    reset INTEGER NOT NULL
  )`,
  // the server's own settings: 'gmail' = the connected Gmail account the emails come from ({ user, token (sealed), at })
  `CREATE TABLE IF NOT EXISTS settings (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL,
    updated INTEGER NOT NULL
  )`,
  // signed in on the website (docs/account.html, routes under /web/): only a hash of each token, about an hour each
  `CREATE TABLE IF NOT EXISTS web_sessions (
    token_hash TEXT PRIMARY KEY,
    account_id TEXT NOT NULL,
    created INTEGER NOT NULL,
    expires INTEGER NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS web_sessions_account ON web_sessions (account_id)`,
  // local testing only (DEV_OUTBOX=1 in .dev.vars): emails are kept here instead of being sent
  `CREATE TABLE IF NOT EXISTS dev_outbox (
    at INTEGER NOT NULL,
    to_addr TEXT NOT NULL,
    subject TEXT NOT NULL,
    body TEXT NOT NULL
  )`,
];
