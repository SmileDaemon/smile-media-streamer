# Bug reports from the support Discord: a guide for the bot

The support Discord's bot files bug reports as **GitHub issues** on
[SmileDaemon/smile-media-streamer](https://github.com/SmileDaemon/smile-media-streamer/issues). People can also
report bugs there themselves, with the bug report form (`.github/ISSUE_TEMPLATE/bug_report.yml`). Both kinds look
the same. The maintainers read the bot's reports with `node tools/bug-reports.js` (MAINTAINING.md, "Bug reports").

**The repository is public.** Everything the bot files can be read by anyone, so it files only what this guide
lists, and nothing that identifies the person beyond the display name they use on the server.

## Access: one fine-grained token

The repository's owner makes the token (GitHub → Settings → Developer settings → Fine-grained personal access tokens):

- **Repository access:** Only select repositories → `SmileDaemon/smile-media-streamer`.
- **Permissions:** Repository → **Issues: Read and write**. Metadata: read-only is added by itself. Nothing else.
- **Expiration:** 90 days or so, then a new one.

Better still, if the bot's host allows it: a **GitHub App** of its own, installed on this repository only, with the
same single permission (Issues: Read and write). Its reports then show as filed by the app's bot, not by the owner's
account; it uses tokens that last an hour, made from the app's private key; and the owner can remove it with one click
without touching their own account. Either way, the token or key can only touch issues here.

The bot keeps it in its secret store or an environment variable (for example `GITHUB_TOKEN`). It never goes into
code, logs, Discord messages or this repository. Issues the bot files show the token owner's account as their
author; the person who reported it is named in the text (see "Who reported it").

Make the labels `bug`, `from-discord` and `needs-triage` before the bot files anything (see "Labels"), so they have
their colours and descriptions. Every report needs `from-discord`: `tools/bug-reports.js` finds the bot's reports by
it. (GitHub only lets labels be set by an account that can push to the repository, which the owner's token can.)

## One report, one issue

1. Collect the answers in Discord (a slash command with a form, or a few questions in a thread): what happened,
   steps, what they expected, app version, device. Tell the person, before they send it, that it becomes a public
   GitHub issue.
2. Clean the text (see "Keeping it public-safe").
3. Look for an open issue about the same bug (see "Duplicates"). If there is one, add a comment to it instead.
4. Otherwise file a new issue (below).
5. Reply in Discord with the issue's link (`html_url` in GitHub's answer).
6. Keep "Discord message → issue number" in the bot's own storage, never in the issue. A retried command or an
   edited report then adds a comment to the same issue instead of filing a second one.

## The call

```http
POST https://api.github.com/repos/SmileDaemon/smile-media-streamer/issues
Authorization: Bearer <the fine-grained token>
Accept: application/vnd.github+json
X-GitHub-Api-Version: 2022-11-28
User-Agent: smile-media-streamer-support-bot
Content-Type: application/json
```

```json
{
  "title": "[Bug]: Music stops after the first song on Android",
  "body": "### What happened\n\nThe next song doesn't start; the player shows 0:00.\n\n### Steps to reproduce\n\n1. Open Music\n2. Play an album\n3. Wait for the first song to end\n\n### What you expected\n\nThe second song plays.\n\n### App version\n\n0.6.1\n\n### Device\n\nAndroid app\n\n### Where it was reported\n\nDiscord\n\n### Anything else\n\nReported on Discord by **Sam**.\n\nAttachments (in the Discord message, for server members): `screenshot.png`, `log.txt`",
  "labels": ["bug", "from-discord", "needs-triage"]
}
```

GitHub answers `201 Created` with the issue as JSON: `number` and `html_url` are the ones the bot needs.

A Node 18+ version of the same call:

```js
const res = await fetch('https://api.github.com/repos/SmileDaemon/smile-media-streamer/issues', {
  method: 'POST',
  headers: { authorization: `Bearer ${process.env.GITHUB_TOKEN}`, accept: 'application/vnd.github+json',
    'x-github-api-version': '2022-11-28', 'user-agent': 'smile-media-streamer-support-bot', 'content-type': 'application/json' },
  body: JSON.stringify({ title, body, labels: ['bug', 'from-discord', 'needs-triage'] }),
});
if (res.status === 201) { const issue = await res.json(); /* reply with issue.html_url */ }
```

### Title and text

- **Title:** `[Bug]: ` and a short summary, 80 characters at most, the way the form starts it.
- **Text:** the form's headings, in the form's order, each as `### Heading`, a blank line, the answer and a blank
  line: **What happened**, **Steps to reproduce**, **What you expected**, **App version**, **Device**,
  **Where it was reported**, **Anything else**. An empty answer is `_No response_`, as GitHub writes it for the
  form. `tools/bug-reports.js` reads the version, the device and where it was reported back out by these headings.
- **Device:** one or more of exactly these, separated by `, `: `Windows (desktop app)`, `Android app`,
  `Android TV`, `iPhone web app`, `iOS app`, `Web browser on another device`.
- **Where it was reported:** `Discord`.
- **Anything else:** whatever else they said, then the "Reported on Discord by" line and the attachments (below).

## Who reported it

Only the **display name** the person shows on the server (their server nickname, else their Discord display name),
as `Reported on Discord by **Name**.` Never their user ID, username or tag, avatar, roles, email address, or any
server, channel or user number. Escape Markdown in the name (`*`, `_`, `` ` ``, `[`, `]`), and take out an `@` at
its start.

## Attachments

GitHub's API can't upload files to an issue, and Discord's file links
(`cdn.discordapp.com/attachments/…?ex=…&is=…&hm=…`) are signed and **stop working after about a day**. So:

- List the files by name, as in the example, and say they're in the Discord message. A maintainer who is on the
  server finds them there through the bot's message → issue record.
- Or ask the person to drag screenshots into the GitHub issue themselves (the link the bot replies with).
- Never paste a Discord file link: it goes dead, and its signature has no place in a public issue.

Screenshots can show names, addresses and library contents: remind people to check theirs first.

## Keeping it public-safe

Before filing, the bot:

- **Removes personal details:** email addresses, IP addresses (IPv4 and IPv6) and local server addresses
  (`http://192.168.…`, `….ts.net`, a PC's name such as `DESKTOP-…`), phone numbers, anything that looks like a key
  or token (a run of 24 or more letters, digits, `-`, `_`, `+`, `/` or `=` with both letters and digits in it;
  `eyJ…` sign-in tokens; `ghp_…`, `github_pat_…`, `sk-…`, `AIza…`, `xox…-`), Discord invite links, and Discord mentions
  (`<@…>`, `<@&…>`, `<#…>`, `@everyone`, `@here`). Replace each with `[removed]`.
- **Removes the person's own folders from paths:** the user-folder part of a path (`C:\Users\<name>\`,
  `/home/<name>/`, `/Users/<name>/`) becomes `[user folder]\`, since the folder name is often a real name. Paths
  inside the media library can show what someone owns: keep only the file's own name when the bug needs it.
- **Stops links:** the issue is filed under the token owner's account (or the app's), so a link in it looks vouched
  for. Leave links to `github.com/SmileDaemon/…` and `smiledaemon.github.io/…` as they are; put any other link in
  backticks so it isn't clickable.
- **Stops GitHub pings:** `@name` in an issue notifies the GitHub user of that name. Put a zero-width space
  (U+200B) after every remaining `@`, or wrap such words in backticks.
- **Caps the size:** title 80 characters, each answer 4,000, the whole text 60,000 (GitHub's limit is 65,536).

## Duplicates

Before filing, look for an open bug about the same thing, in one of two ways:

- **Search** (30 requests a minute):
  `GET https://api.github.com/search/issues?q=repo:SmileDaemon/smile-media-streamer+is:issue+is:open+label:bug+in:title+<a+few+words>`
- **Or list** the open bugs every few minutes (`GET https://api.github.com/repos/SmileDaemon/smile-media-streamer/issues?state=open&labels=bug&per_page=100`)
  and compare in the bot. The list call doesn't count against the search limit.

Treat it as the same bug when the titles match after lowercasing and dropping `[Bug]:` and punctuation, or share
most of their words, and the device matches. Then add a comment instead of a new issue:

```http
POST https://api.github.com/repos/SmileDaemon/smile-media-streamer/issues/<number>/comments
```

```json
{ "body": "Also reported on Discord by **Sam** (Android app, 0.6.1):\n\nThe next song doesn't start." }
```

When unsure, file a new issue: the maintainers close duplicates during triage (the `duplicate` label).

## Rate limits

- **GitHub:** 5,000 requests an hour for the token. Separately, at most about **80 new issues or comments a
  minute and 500 an hour**, and searches 30 a minute. Leave at least a second between issues or comments.
- **The bot's own:** at most 3 reports an hour from one person (tell them when they hit it), and one queue that
  files reports one at a time.
- **When GitHub says no:**
  - `403` or `429` with `retry-after`: wait that many seconds.
  - `x-ratelimit-remaining: 0`: wait until `x-ratelimit-reset` (Unix seconds).
  - Otherwise wait a minute, then longer each time.
  - `422`: the text was refused. Don't retry the same text; tell the person.
  - `401`: the token expired or was revoked. Stop, and tell the server's owner privately, without the error's
    headers.

## Labels

The owner makes the two new labels once (`bug` exists already):

```
gh label create from-discord -R SmileDaemon/smile-media-streamer --color 5865F2 --description "Reported through the support Discord (filed by its bot)"
gh label create needs-triage -R SmileDaemon/smile-media-streamer --color FBCA04 --description "New: nobody has looked at it yet"
```

## After filing

New reports carry `needs-triage`. A maintainer (project_Main) runs `node tools/bug-reports.js`, which lists the
open `from-discord` issues opened since its last check. Triage removes `needs-triage`. If the bot wants to tell
people when their bug is fixed, it can look up its open issues now and then
(`GET /repos/SmileDaemon/smile-media-streamer/issues/<number>`) and post in Discord when `state` is `closed`.
