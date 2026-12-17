# Smile Media Streamer

*(Formerly “Video Browser”. Your existing data folder is moved to the new name automatically the first time you start it.)*

A private, local video library that runs as its own desktop app, with a built-in player. No browser and no internet needed.

## Download and install

1. Open the **[releases](../../releases)** and, from the newest one at the top, download `SmileMediaStreamer-<version>-setup.exe` (or the `-portable.exe`, which needs no install).
2. Run it. Windows may show a SmartScreen warning because the app isn't code-signed: click **More info → Run anyway**.
3. Create your account, then add your video folders in **your name → ⚙ All settings**.

Windows 10 or 11 is needed. The installer puts the app in a folder called `SmileVideoViewer` and the portable app keeps its data in `Smile Video Viewer Data`: those are the app's earlier name, kept on purpose so updates find existing installs.

**iPhone and iPad:** the iOS app, with the same library and player, has its own repository: [smile-media-streamer-ios](https://github.com/SmileDaemon/smile-media-streamer-ios). iPhones only install apps signed through Apple, so it is installed with SideStore, AltStore or Sideloadly using your Apple ID; its README says how.

**Phones and TVs (Android):** the Android app only works together with a PC running Smile Media Streamer, so it isn't offered on the release page. Once the PC is set up, open the PC's address on the phone and go to **/android** to download the app from your own PC. (The file is still called `SmileVideoViewer.apk`, its earlier name, so phones that have it can update.)

**Movie, show, anime and comic info:** the downloadable installer contains no API keys. Without them, movie, show and anime info (TMDB and MyAnimeList) comes through the login service by default: it looks titles up for you and keeps nothing about who asked. Videos in the Adult section never go to it, and an admin can turn it off in **Settings → Account → Signing in**. You can also paste your own free keys (TMDB, MyAnimeList, Comic Vine, Trakt) in **⚙ All settings**, starting with **Movie & show info**. Or link to a PC that has keys (**Linked PCs**): as long as that PC leaves **Info lookups** ticked for yours (it's on by default), TMDB, MyAnimeList and Comic Vine info comes through that PC, and its keys never leave it. Trakt and OpenSubtitles still need your own keys.

The source code is shown here so people can see what the app does. No license is granted to reuse it.

## Start

- **Install it (recommended):** run the `SmileMediaStreamer-<version>-setup.exe` in `dist\` (currently `SmileMediaStreamer-0.7.0-setup.exe`). This adds Start-menu and desktop shortcuts, and an **Open with → Smile Media Streamer** option for video files in Explorer. The installer always puts the app in its own **`SmileVideoViewer`** folder: by default `%LOCALAPPDATA%\Programs\SmileVideoViewer`, and if you pick another place (say `F:\`) it installs into `SmileVideoViewer` inside it (`F:\SmileVideoViewer`). Your data is kept in a **`data` folder inside the installation folder** (for example `F:\SmileVideoViewer\data`). Updates and uninstalling leave that folder alone, so your accounts, tags and history are kept. **Everything stays inside that folder**: your data and the app's own caches are in `data`, downloaded updates wait in `data\updates`, and nothing is written to `%APPDATA%`. Install it somewhere you can write to: if the app can't write to its folder (for example under Program Files), it says so and doesn't start. The portable `.exe` keeps everything in `Smile Video Viewer Data` next to it.
- **Only one copy runs at a time.** Starting the app again just brings the open window to the front (and plays the file, if you opened one with **Open with**). This also applies across different copies (the installed app, the portable `.exe`, another install): if another copy is already open, the new one shows "Multiple instances of Smile Media Streamer cannot be run simultaneously." and closes.
- **Portable app:** double-click the `SmileMediaStreamer-<version>-portable.exe` in `dist\`. Nothing needs to be installed, and you can run it from a USB drive. Its data is kept in a **`Smile Video Viewer Data`** folder next to the .exe, so move the two together. You can drag a video onto the .exe to play it.
- **From the source folder:** double-click **`start.bat`**, or run `npm start`. Its data is kept in `data\`.
- **Browser mode (optional):** `node server.js`, then open <http://localhost:8420>.

On first run you'll create your account. Then click **your name** (top right) → **⚙ All settings** and click **Browse…** to add your video folders.

**Your name in the top bar opens the account menu**: **⚙ All settings**, shortcuts straight to the settings about you (your account and picture, password, two-step sign-in, signed-in devices, appearance, playback, subtitle style, after watching, privacy, announcements, new-episode alerts, Trakt & Letterboxd), **⌨ Keyboard shortcuts**, **⇄ Switch profile** (when there's more than one) and **↪ Sign out**. It closes when you click anywhere else, press Esc or pick something; ↑ ↓ move through it. On a phone the button shows just your picture.
Windows may show a SmartScreen warning the first time, because the app isn't code-signed. Click **More info → Run anyway**.

To rebuild after changing the code, run `npm run dist`. This builds both the installer and the portable .exe. `npm run release` also writes `dist\latest.json` for automatic updates (see Maintenance).

## Desktop features

- **Open any video:** use "Open with" in Explorer, 📂 / Ctrl+O, or drag a file onto the .exe. Files inside your library keep their tags and watch progress.
- **Mini player:** click **⧉ Mini player** to keep watching in a small, always-on-top window while you browse or work. Double-click it, or press ⤢, to go back to the main window at the same spot. When one video ends, it plays the next one in the queue.
- **Media keys & taskbar:** your keyboard's play/pause/next/previous keys work. Hovering over the taskbar icon shows ⏮ ⏯ ⏭ buttons, and the taskbar icon shows playback progress.
- **Keeps running in the tray:** closing the window pauses playback and leaves the app in the notification area (next to the clock), so your phone and other devices can still reach the library. Click the tray icon, or start the app again, to bring the window back. Right-click it to **Quit**, or untick **Keep running in the tray when closed** to make closing the window quit the app.
- **Watches your folders:** new, renamed or deleted videos appear within a few seconds without rescanning.
- **Convert to MP4 (needs ffmpeg):** install it with `winget install ffmpeg`, then go to Settings → Tools → **Check again**. After that:
  - Files the player can't open (AVI/WMV/FLV and so on) get a **Convert to MP4** button.
  - Conversion shows live progress, keeps the original file, and copies tags, title, group and section to the new MP4.
  - Those files also get thumbnails and durations.
  - Conversions and phone copies use the **graphics card** when it can (NVIDIA NVENC, Intel Quick Sync or AMD AMF, found automatically), which is many times faster. If the graphics card can't handle a file, it's converted on the processor instead. Settings → Tools shows which one is used.
- Also: a native folder picker, **Show in folder**, F11 for fullscreen, Ctrl+R to reload, and the window size and position are remembered.

## Features

- **Folder library**: scans the folders you choose, including subfolders, and updates automatically when files change.
- **🎵 Music and 📚 books** sit next to the videos, each with its own folders and player or reader (see [Music](#music) and [Books](#books-comics-and-manga)).
- **Details first, then play**: clicking a video opens its details screen. It shows the artwork, progress, time left, tags, section, series and file info, with **Play** / **Resume from…** / **Start over** buttons. On this screen, Enter plays the video, Shift+N/P shows the next or previous video's details, and Esc goes back to the library.
- **Built-in player**: while a video plays, only the video and a small auto-hiding control bar are shown (← Details, previous/next, mini player, close). It resumes where you left off and plays the next episode automatically. Keys: Space, ←/→, F, M, Shift+N/P. Esc returns to the details screen.
- **Clean titles**: `the.dark.knight.2008.1080p.BluRay.x264-GRP.mkv` becomes **The Dark Knight (2008)**. Click a title in the player to rename it.
- **Shows**: grouped by show, then season, then episode. If a file is only named like `S01E02.mkv`, the show name comes from its folder.
- **Movies & collections**: sequels are grouped automatically (*Toy Story 1–3*, *Star Wars Episode IV/V*). If a series isn't detected, type its name in **Series / collection** in the player, or use **Rename group**.
- **Anime section**: picks up folders named `Anime`, fansub-style names like `[Group] Show - 01.mkv`, and the tag `anime`.
- **Adult section**: picks up folders named `Adult` / `NSFW` / `XXX` / `18+` and the tags `adult` / `nsfw`. These videos **never appear in other sections or their search results**, and their thumbnails are blurred until you hover over them (you can turn this off in Settings).
- You can set any video's **section** by hand in the player, or for many at once with the bulk bar.
- **Tags**: add them in the player (you can separate several with commas). Click tags in the sidebar to filter. To tag many videos at once, Ctrl+click cards or use the checkbox on a card.
- **Search**: words match titles, file names, folders, tags and your notes. Press `/` to jump to the search box. Filters (hover over the search box to see the list):
  - `tag:comedy`, `-tag:kids`, `-trailer` (a minus excludes)
  - `section:anime` / `regular` / `adult`
  - `is:watched`, `unwatched`, `started`, `favorite`, `untagged`, `rated`, `bookmarked`, `episode`, `movie` or `unplayable`
  - `rating>=4`, `year:2008`, `year<2000`, `longer:90m`, `shorter:30m`, `added<7d`, `added>1y`, `size>2gb`, `ext:mkv` and `folder:kids`
- **Thumbnails**: your browser captures them as you scroll, so no ffmpeg is needed.
- **Accounts**: watch progress, favorites, ratings, notes, bookmarks and smart collections are **separate for every user**. There are four roles:
  - **Admin** can do everything.
  - **Standard** can browse, play and edit tags and titles.
  - **Restricted** sees only the sections and/or tags you allow, and can't change shared details. Use it for parental controls.
  - **Kid** sees only videos rated at or under its limit (G, PG, PG-13 or R; US ratings looked up from TMDB, or MyAnimeList for anime), never the Adult section, in a simpler view with big cards. Videos with no known rating are hidden unless you tick **Unrated too**. To rate home videos by hand, select them and use **Age rating…**.
- **Login & lockout**: account data is encrypted and passwords are hashed with scrypt plus a secret pepper (see "Your data" → Encryption). After **5 wrong attempts** the account locks for 5 minutes, and each repeat lockout doubles the time, up to 24 h. After 20 failures from one device, that device is blocked for 15 minutes. A locked account can be unlocked in Settings → Users.
- **Sign in with your email or Google** (once a login server is set up; see cloud/login-server/README.md): the sign-in screen takes an email address, or a username you pick, with its password, or **Continue with Google**. **Create an account** and **Forgot password?** send a 6-digit code to your email. An admin adds people by email or username (Settings → Users); anyone not added can't get in, even with an account. Existing profiles are asked once to link an email address or Google account, and keep their old password until they do. Kids profiles get no account: they open with their quick-switch PIN, or a parent or admin signs in for them on this PC. If the login server can't be reached, people can still sign in on a PC where they signed in before. Passwords never reach the login server: the PC stretches them first, and the login server keeps only a keyed check value. Until a login server is set, sign-in works as before.
- **Two-step sign-in** (Settings → Your account): scan a QR code with an authenticator app. After that, signing in from another device (phone, other PC, Tailscale) also asks for the app's 6-digit code; signing in on this PC doesn't. You get 10 single-use recovery codes, and an admin can reset it for someone who lost their phone (Settings → Users → Reset two-step).
- **Sign-in history & devices** (Settings → Your account): the last 50 sign-ins and failed attempts, with when, from where (this PC, home network, Tailscale) and which device, plus the devices signed in now and **Sign out all other devices**.
- **Profile pictures & quick switching**: pick a built-in picture or upload a photo (kept in the data folder). On this PC the sign-in screen shows a "Who's watching?" grid, and **⇄ Switch** in the top bar goes back to it. A profile can have a short **quick-switch PIN** for that grid; other devices always need the full password.
- **Screen time for kids** (Settings → Users → Screen time…): a daily allowance and a bedtime for each kids profile. Time left shows in the top bar, with a warning 5 minutes before the end. 🎵 Music counts too, on the same allowance: a song that's playing counts, a paused one doesn't. When it's up, videos and music stop playing (the server refuses them, on every device) and a "time's up" screen appears; a parent can allow 15–120 more minutes there with an admin's password or quick-switch PIN, or with **+30 min today** in Settings. Note: the TV media server (DLNA) has no accounts, so on a TV neither screen time nor a kid's age limit applies — only the sections you offer there (never Adult). Kids profiles can't download videos or songs or save them on a device (the server refuses), so nothing plays outside their screen time. On a shared phone or tablet, videos a grown-up saved there are hidden while a kids profile is signed in and come back when a grown-up signs in; that hiding is kept in the browser's storage, so clearing it brings them back.
- **🎞 Shared playlists**: make lists of videos (**＋ Playlist** on a details screen or in the selection bar), play them in order, reorder them, and share each one with other accounts on this PC as **Can watch** or **Can edit**. Everyone only sees the videos their own account is allowed to see.
- **🎟 Guest passes** (Settings → Guest passes, or **Guest pass** on a details screen; admin): a link and QR code that lets someone watch without an account, from a phone or PC on your home network or Tailscale. Choose everything except Adult (optionally up to an age rating), one video, or one playlist, and how long it works (2 hours to a week). Guests never see the Adult section or any settings. A pass can be ended early, and wrong links count toward the usual lockout.
- **Keyboard shortcuts & high contrast**: press **?** anywhere to see every shortcut. Settings → Appearance → **High contrast** switches to stronger colors and thick focus outlines (works with Day and Night).
- **Show password**: every password box has a 👁 button for checking what you typed. The password is hidden again when you leave the box or submit the form.
- **Day / night mode** (Settings → Appearance): choose 🌙 Night, ☀️ Day or 🖥 Match my device. The choice is saved with your account, so it follows you to other devices. The video player always stays dark.
- **Setup wizard**: after you create the first account, a short wizard walks you through adding video folders, the TMDB / MyAnimeList keys, checking ffmpeg and VLC, and picking colors and subtitle options. Every step can be skipped. Run it again any time from Settings → ✨ Run setup wizard (admin).

## Library and organization

- **Tags follow moved files.** Every file gets a fingerprint (its size plus its first and last 64 KB). If you move or rename a video in Explorer, its tags, title, progress, rating and notes follow it to the new path.
- **Smart collections**: type a search (for example `section:anime is:unwatched`), then click ☆ next to the search box to save it. It appears in the sidebar and updates itself as your videos change.
- **Duplicates** (Settings → Library tools → Find duplicates): finds identical files, and the same movie or episode stored twice (for example an AVI next to its converted MP4).
  - **Hide** keeps a file on disk but out of the library.
  - **Recycle** moves the file to the Recycle Bin.
- **Bulk editing**: select videos (Ctrl+click, or use the card checkboxes). Then you can:
  - add or remove tags, or move them to another section
  - **set the series**
  - **find & replace in titles**
  - **reset titles** to the ones detected from the file names
- **Quality labels and filters**: every card shows its resolution (4K, 1080p, 720p, SD), plus HDR / DV (Dolby Vision) and HEVC / AV1 when they apply. The app reads them in the background (needs ffmpeg). Search with `is:4k`, `is:1080p`, `is:720p`, `is:sd`, `is:hd` (720p or better), `is:hdr`, `is:dv`, `codec:hevc` (also `codec:h264`, `codec:av1`…) or `res>=1080`; put `-` in front to exclude, like `-is:sd`. **Sound** too: cards show **5.1**, **7.1**, **Atmos** or **DTS:X**, and you can search `is:5.1`, `is:7.1`, `is:stereo`, `is:surround`, `is:atmos`, `is:dtsx` or `audio:dts` (also `audio:truehd`, `audio:dd+`, `audio:aac`…).
- **Import videos** (＋ in the top bar, or drag videos onto the window; editors and admins): each video is looked up online (TMDB; MyAnimeList for anime), renamed ("Movie (Year)", "Show - S01E02 - Episode title") and filed into **Movies / Shows / Anime** folders in the library, with its subtitle files. The desktop app copies the files you pick (tick **Move them** to remove the originals); phones and other devices upload them. Anything it can't identify for sure waits in **📥 Import → Needs a match**, where you pick the right title (🔍 Search) or type it. A video that's already in the library is flagged instead of added twice. **Books, comics and manga** work the same way: PDF, EPUB, CBZ/CBR and similar files, and folders of pictures, go to the bookshelf (`dataBooks`) with their folders kept. Text files are left where they are.
- **The inbox and the hidden library**: the organized library is a **hidden** folder, `dataLibrary` in the app's folder. Anything you put in the **inbox** (`dataInbox`) is imported by itself, as above: the video is taken out of its folder, renamed and filed away, and the folders it emptied are removed. Folders with anything else left in them are kept. Turn on **Also delete leftover junk** in Settings → Library & import to also clear .nfo files, small text files, pictures and "sample" clips from folders a video was taken from. Books are never deleted. In the same place you can **move the library** to another drive or folder: it then becomes `<folder>Smile Media Streamer` (the inbox, where you drop videos) with the hidden library inside it. Every file is copied and checked before the old copy is removed, and tags and progress stay.
- **Rename files** (admin): **✎ Rename files…** on a show page, or in the bulk bar for selected videos, renames them to a standard pattern: "Show - S01E02 - Episode title.mkv" (episode titles from TMDB) and "Movie (Year).mkv". You see every new name first. Subtitle files next to a video are renamed with it, and tags, progress and thumbnails follow.
- **Organize into folders** (admin): use it on a show page or on selected episodes. It moves loose episodes into `Show\Season N` folders, reusing a show folder that already exists, after showing you every move first. Subtitle files move with their video, and tags and progress follow.

## Movie & show information

- **Posters, plots, cast, genres and ratings** come from [themoviedb.org](https://www.themoviedb.org). Create a free account there and copy your API key into Settings → Movie & show info. The info then appears on each video's details screen. Videos in the **Anime** section get theirs from [MyAnimeList](https://myanimelist.net) instead: this works without a key (through the free Jikan mirror), or paste a MAL Client ID (myanimelist.net → Account Settings → API) into the same Settings section to use the official API. Each anime season is looked up as its own MAL entry. Use **Wrong match?** to pick the right title by hand, or **Refresh** to look it up again.
- **Adult section info** (adults only): hentai (Adult videos with anime-style names, folders or tags) comes from MyAnimeList; other Adult videos come from [ThePornDB](https://theporndb.net) with a free API token pasted into Settings → Movie & show info. It can be switched off there.
- **Age gate:** every account has a date of birth (the setup wizard asks first; other accounts are asked when they sign in, and admins can set it in Settings → Users). The Adult section, its settings and its info are only for accounts aged 18 or older: accounts under 18, accounts with no date of birth yet and kids profiles never see them, and the server refuses them too. It lifts by itself on the 18th birthday. An account under 18 can't change its own date of birth; an adult admin can. The first date an account enters for itself is taken on trust, so for a teenager's account, set their date of birth yourself when you create it (or use a Kid profile).
- **Missing episodes**: on a show's page, **🔍 Missing episodes…** compares your episodes with the show's episode list on TMDB, season by season. It lists the aired episodes you don't have and when the next one airs. Specials (season 0) aren't counted. This needs the TMDB key. Anime is compared with [AniList](https://anilist.co) instead (no key needed), season by season. **🧩 Missing episodes** in the sidebar lists the gaps of every show at once; it refreshes itself once a week, or click **Check all shows now**.
- **Trailers**: **🎞 Trailer** on a details screen plays the movie's or show's trailer right in the app (YouTube's privacy-enhanced player, from TMDB), with an **Open it on YouTube** link if it can't play there.
- **Recommended for you**: a row on **All videos** with titles from your own library that match what you've watched and rated well (genres, actors, ratings), each with **Because you watched …**. Shows you're already watching stay in **Next up** instead. It needs movie & show info (the TMDB key).
- **🕘 History**: in the sidebar. **Timeline** lists what you watched day by day, with how long (only time actually spent watching counts). **Year in review** shows the hours you watched, days with something on, your longest streak, month by month, and your top shows, movies and genres. **Clear my history** removes it (progress and ratings stay).
- **📣 Announcements**: in the sidebar, with an unread count; new ones also pop up as a notice. Everyone who shares the library gets them (people on linked PCs too):
  - **someone new joined** (never announced for kids profiles);
  - **new videos** in the library, grouped when many arrive at once (never Adult or hidden videos, and each person only hears about videos their account may watch);
  - **a video is leaving the library**, with the date and a button to save a copy first;
  - **messages from the admin**: admins write them at the top of the Announcements page.
  - Choose which kinds you get in Settings → Announcements (admin messages always arrive). ✕ dismisses one; admins can remove one for everyone.
- **Automatic tags** (Settings → Automatic tags, admin, off by default): adds genre tags (comedy, drama…), the decade (1990s) and the three main actors from each video's movie & show info; tick which of the three kinds you want. Anime gets its MyAnimeList genres and themes when a MAL Client ID is set. **Look up every video and tag it now** fetches missing info for the whole library first. Tags you added yourself are never touched; turning it off removes only the automatic ones. Adult videos are skipped.
- **🔔 New-episode alerts**: when a new episode of a show you've been watching appears in the library, you get a notice in the app (🔔 **New episodes** in the sidebar, with ▶ Watch) and, if you allow it, a desktop notification. Turn it off for your account in Settings → New-episode alerts.
- **Next up**: the top of All videos / Shows / Anime shows the next episode of each show you're partway through.
- **Ratings & notes**: give any video 1–5 stars and a private note (details screen, right side). Use **Highest rated** in the sort menu, or `rating>=4` in the search box.
- **📅 Upcoming**: new episodes of the shows you follow (any show you've watched an episode of), by day, from a few days ago to two months ahead. Episodes already in your library are marked. Shows come from TMDB (needs the TMDB key), anime from AniList. Air dates are checked twice a day, or press **Check now**.
- **🗑 Delete after watching** (Settings → After watching; off by default): choose **Delete the videos I mark** (then use **🗑 Delete after I finish** on a video's details screen) or **Delete every video I finish**. “Finished” means past the credits (or 92% of the length).
  - **Any account except kids profiles can do this, and it really deletes the shared file** (the default an admin can narrow in the same place to **Admins only**; then everyone else just removes it from their own library, and **Put back** undoes it). Kids profiles never get the option.
  - The video leaves your library at once. The file itself is kept while anyone else (another account here, a linked PC, a TV) is watching it, has watched it in the last 24 hours, or has it in their Up next or a playlist. It goes to the **Recycle Bin** 24 hours after anyone else last watched it, or soon after you finish if nobody else needs it.
  - Everyone else who can see it gets a notice (“leaving on …”) with **⬇ Download a copy** (and linked PCs see “Leaving” on it, so they can save a copy). **Keep it** in Settings → After watching cancels a deletion that hasn't happened yet.
  - It never deletes a file outside your library folders, or one that's in use (being watched, converted, copied or imported).
- **Trakt & Letterboxd** (Settings → Trakt & Letterboxd): link your own [Trakt](https://trakt.tv) account, and videos you finish are marked as watched there, and your star ratings are copied over (1–5 stars become 2–10). If the app has no built-in Trakt key, an admin first adds a Trakt app's Client ID once (new Trakt apps have no Client Secret; an older app's secret still works) (trakt.tv → Settings → Your API Apps → New Application, Redirect URI `urn:ietf:wg:oauth:2.0:oob`). Letterboxd has no way for apps to connect, so **Download for Letterboxd** gives you a file of your watched movies and ratings to import at letterboxd.com → Settings → Import & Export. Adult videos are never sent or exported.

## Books, comics and manga

- **📚 Books** in the sidebar. Put books in the app's `data\Books` folder, use **＋ Add books**, or add your own folders in Settings → Books. Book files inside your video folders show up too. Books work on computers, phones and tablets; the Android TV app leaves them out.
- **Formats:** PDF, EPUB, CBZ, CBR, CB7, CBT, TXT, MD, FB2, and folders of pictures. MOBI, AZW3, DJVU, RTF and DOCX are listed and can be downloaded; they can also be read in the app when [Calibre](https://calibre-ebook.com) (free) is installed. Copy-protected (DRM) books can't be opened.
- **Reading:** arrow keys, a click on the left or right side, or a swipe turns the page; **F** is full screen, **+** / **−** change the text size. Manga reads right to left. Your place is remembered, on every device.
- **Book info** comes from Open Library (books), AniList (manga) and Comic Vine (comics; needs a free key). Adult titles are never looked up by themselves.
- **Who sees what:** books in a folder called Adult (or marked Adult) follow the Adult rules. Kids profiles see a book only when an admin ticks **OK for kids profiles**, unless the profile allows unrated things.

## Music

- **🎵 Music** in the sidebar. An admin adds the folders with music in **Settings → Music** (type a path or use **Choose…**). New songs show up by themselves. Music works on computers, phones and tablets; the Android TV app leaves it out.
- **Formats:** MP3, FLAC, M4A/AAC, OGG, Opus and WAV. With ffmpeg installed (Settings → Tools), songs a device can't play, such as Apple Lossless, are converted to MP3 while they play. Without ffmpeg they are still listed and can be downloaded.
- **Tags:** title, artist, album, album artist, track and disc number, year, genre and the cover picture are read from the files. ffprobe double-checks them when ffmpeg is installed. A folder picture (`cover.jpg`, `folder.jpg`…) is used when a song has none. Untagged songs are named after their folder and file name; `CD1` / `Disc 2` folders are one album.
- **Browsing:** **Albums** (a cover grid), **Artists**, **Songs**, **Genres** and **Playlists**. The search box finds albums, artists and songs.
- **The player bar** at the bottom keeps playing while you browse or read. It has shuffle, repeat (the queue or one song), a seek bar and volume. Click the song in the bar for **Now playing** and the queue. **⋯** on any song has **Play next**, **Add to queue**, **Add to playlist**, **Go to album / artist** and **Download**. The next song is loaded early, so an album plays on without gaps. Media keys and the taskbar buttons work in the desktop app. On phones the lock screen and headphone buttons show and control the song, with its artist and cover. Starting a video pauses the music.
- **Playlists** are kept per account: rename them, put songs in order and **👥 Share** them with other accounts (they can listen, or also change them). **🆕 Recently added**, **🔥 Most played** and **🕘 Recently played** fill themselves. Play counts, and your place in long tracks (15 minutes or more, such as audiobooks or DJ mixes), are kept per account.
- **Who sees what:** everyone with an account sees the music. Kids profiles see it too, unless an admin ticks **Hidden from kids profiles** on an album's or artist's page; they can't download songs, and listening counts against their screen time and stops at bedtime, as videos do. Restricted accounts see music when their limits allow the general section. Music in a folder called **Adult** follows the Adult rules, as books do: never for kids or guests, and the Adult PIN for everyone else. Guests see none, except through a guest pass for a music playlist (**🎟 Guest pass** on the playlist's page, or Settings → Guest passes).
- **Music stays on this PC.** It isn't shared with linked PCs, a cluster or TVs (DLNA). Sharing it could be added later.

## Playback extras

- **Subtitles**: `.srt` / `.vtt` files next to a video are picked up automatically, for example `Movie.srt`, `Movie.en.srt` or `Movie.English.forced.vtt`. Subtitles built into MKV/MP4 files work too when ffmpeg is installed. Choose them in the playback bar. In Settings → Playback you can pick the text size and a language to turn on automatically.
- **Skip intro / credits**: while an episode plays, open **Intro… → ✨ Find intros & credits automatically**. The app listens to the show's episodes, finds the theme song and the end-credits music that repeat in every episode, and marks them in each episode, even when the intro starts at a different moment each time (needs ffmpeg; takes a minute or two per season). Or set them by hand once per show with **Intro starts here / Intro ends here / Credits start here**. Episodes then get a **Skip intro** button, and a **Next episode** button during the credits. When new episodes of a show arrive, the app finds their intros **by itself** (Settings → Intros, subtitle search and captures; needs two or more episodes). If one episode is a little off, **Intro… → ⏱ Adjust this episode’s markers…** moves its intro and credits a few seconds at a time; adjusted episodes are never changed by a later detection.
- **Speed & A–B loop**: play at 0.5×–2× speed. **A–B** loops a section: click once at the start, once at the end, and a third time to stop.
- **Bookmarks & chapters**: press 🔖 or **B** while playing to bookmark a moment. Your bookmarks, and the file's built-in chapters (needs ffmpeg), are listed on the details screen; click one to jump there. **📑 Chapters** on the details screen edits them: add, rename, move or remove chapters (saved in the app, the file stays as it is). An admin can also **Write into the file** (a quick copy without re-encoding).
- **💬 Find a line**: in the sidebar. Type a line you remember and it lists every video whose subtitles contain it, with the time; click one to play from that moment. It searches subtitle files next to videos and downloaded ones; an admin can also have it read subtitles inside video files (Settings → Intros, subtitle search and captures; slow for big libraries).
- **📷 Screenshots and clips**: 📷 in the playback bar saves a screenshot (PNG), a 10- or 30-second clip (MP4) or a 5-second GIF of the moment you’re at (needs ffmpeg). They go to `datacaptures`, or a folder an admin picks; the desktop app offers **Show in folder**, a browser **Download**.
- **Hover previews**: resting the mouse on a card plays a short silent preview. You can turn this off in Settings → Playback.
- **Seek-bar previews**: hover over the thin timeline above the controls (or the VLC bar's slider) to see a small picture of that moment before you jump (needs ffmpeg; made the first time a video plays, in seconds).
- **👥 Watch together**: in the playback bar, **Start watching together** gives a 5-letter room code. On another device (any account that may see the video), tap 👥 and enter the code. Play, pause, jumping, speed and the next episode then stay in sync for everyone in the room. The room shows a QR code to scan (with the Tailscale or home-network address, also on this PC). The one who started the room is the host (★): they can switch on **Only I control playback**, and if they leave, someone else becomes host. Everyone can send quick **reactions** (😂 🔥 👏 …), which float over the picture, and short **chat** messages.
- **📲 Continue on another device**: sends what you're watching, at the current moment, to one of your other signed-in devices (phone, another PC). It pauses here, and the other device asks **Continue …? ▶ Play here**. Devices that were open recently but aren't right now (for example a phone with the app in the background) are listed as *away*: the video waits for them and is offered when the app is opened there (within 30 minutes).
- **⚙ menu in the playback bar**:
  - **Sound:** switch between a file's audio tracks (desktop app; in a browser, switching goes through VLC), and **Night mode**, which evens out loud explosions and quiet dialogue. Night mode works in VLC too (VLC restarts at the same moment).
  - **Subtitles:** **🔎 Find subtitles online** searches OpenSubtitles.com (matches for this exact file first) and adds the one you pick to the subtitle list. An admin adds a free API key in Settings → Subtitles. **Earlier / Later** (keys **G** / **H**) fix subtitles that are out of sync, also in VLC; the fix is remembered for that video, on all your devices. **Second subtitles** shows another language at the top of the picture at the same time (handy for learning a language).
  - **Sleep timer:** pause after 15–90 minutes or at the end of the video. In the last minute the picture dims, and the sound fades out at the end. Works in VLC too.
  - **Picture:** whole picture, fill the screen, or **Remove black bars** (measured with ffmpeg); in VLC: picture shape (16:9, 4:3, 2.35:1). Your choice is remembered for the show (or movie). **Frame** steps one frame at a time (keys **,** and **.**).
  - **Up next:** add videos to your own play list, and switch on **When an episode ends, add the next one**.
- **Subtitle style** (Settings → Subtitle style, per device): text size, colour, background, font and how high they sit, with a preview; applies to both subtitle tracks. Also there: **download subtitles in my language by themselves** when a video has none (needs the OpenSubtitles key).
- **📋 Up next**: your own play list. Add videos with **＋ Up next** on their details screen or from the ⚙ menu, then open **📋 Up next** in the sidebar to **drag** videos into a new order (or use ↑ ↓), remove them, **▶ Play all** or **🔀 Shuffle**. Each video leaves the list once it has played, and the list follows you to your other devices.

## Other devices

- **Watch on your phone, tablet or another PC** (Settings → Other devices, admin):
  - **Allow devices on my home network** makes the app available on your home network (and to Tailscale devices) on port 8420.
  - **Allow Tailscale devices only** lets only your tailnet in.
  - Either way the app shows each address with a **QR code** to scan with your phone. Everyone still has to sign in. Devices outside your home network and tailnet are refused.
  - The first time, Windows Firewall may ask whether to allow Smile Media Streamer on private networks. Allow it.
- **iPhone and iPad without an app** (the iPhone web app):
  - On the PC, go to **Settings → Your account → Pair the iPhone web app**. It shows a QR code (and a link to copy) that works once, for 10 minutes. Every time you ask for one you get a new code, and the earlier ones stop working.
  - Scan it with the iPhone's Camera. Safari opens the web app on the Smile Media Streamer website. Add it to the Home Screen (**Share → Add to Home Screen**) and open it from there.
  - It then opens your library from your PC, signed in as you, and works like the phone app: full screen, playback, lock-screen controls, and **⬇ Download** (saved to Files).
  - It accepts only home-network or Tailscale addresses, and a new pairing waits for you to tap **Open**. If someone else is already signed in on that phone, it asks before switching accounts.
  - It does nothing until it's paired. The phone has to be on your home network, or have Tailscale on it to watch from anywhere. With **Share over Tailscale with HTTPS** on, the web app checks that address first.
  - Two-step sign-in asks for your code on the phone. The phone shows as **iPhone web app** under **Signed-in devices**, and **Sign out all other devices** signs it out. Kids can't make a pairing; a grown-up pairs their phone.
  - New-episode notifications: on the phone, tap **Settings → Your account → Get new-episode notifications on this phone** (iOS 16.4 or later, in the Home Screen app). Your PC sends them itself, encrypted, and only for shows matched online. Saving shows for offline in the background and Wake-on-LAN need the app.
- **Tailscale** ([tailscale.com](https://tailscale.com)) lets you watch from anywhere, without opening ports on your router. The app manages it in **Settings → Other devices → Tailscale**, so the Tailscale tray app doesn't need to be open:
  - **Install Tailscale** (if it's missing; uses winget and shows the Windows permission prompt) and **Start the Tailscale service** if it's stopped.
  - **Connect / Disconnect**, and **Sign in to Tailscale**: the app shows the sign-in page as a link and a QR code (you can approve it from your phone) and updates by itself when you're done. You can also connect with an **auth key** from the Tailscale admin console; it's used once and not stored.
  - **Rename** this PC on your tailnet, see your **other devices** and whether they're online, and **sign out**.
  - Options: **connect automatically when the app starts**, **unattended mode** (stays connected without the tray app, even when no one is signed in to Windows), whether the **tray icon starts with Windows**, and a button to **close the tray app** if it's open.
  - Install the Tailscale app on your phone too, signed in to the same account. Then either tick **Share over Tailscale with HTTPS** (runs `tailscale serve` and gives you an `https://<pc-name>.<tailnet>.ts.net/` address; needs HTTPS certificates turned on in your Tailscale admin console), or use **Allow Tailscale devices only**. The HTTPS address is the one to use on phones, because it's the one that allows saving videos on the phone.
- **Android app:** the first time you open the app on an Android phone over Tailscale, it offers **Get the Android app**. You can also open `<address>/android/` on the phone. The app has the same library, player and settings as the desktop app, plus lock-screen and headphone controls, picture-in-picture, fullscreen in landscape, and downloads to the phone's Downloads folder. It updates itself from the PC, and takes over the desktop app's own choices (the section you were viewing, sort order, volume, Adult blur); turn that off in Settings → This phone app. Account settings are shared already, and no keys are sent to the phone. To build it, or rebuild it after a version change, run `npm run android` (see `android/README.md`).
- **Phone as a remote** (📡 in the top bar, shown when another of your devices is open): control what's playing on your other devices signed in to the same account, such as the desktop app from your phone, or the other way round. You can play and pause, jump ±10 seconds or drag the position bar, go to the previous or next episode, set the volume, mute, go fullscreen, choose subtitles and sound tracks, and stop. **Play on…** lets you browse the library (Continue, Shows, Movies, Anime, All, or search) and start something on the other device. On a video's details screen, **📡 Play on…** sends it there. A phone app in the background that isn't playing drops off the list until it's opened again.
- **Cast to a TV**: use 📺 in the playback bar or **Cast to TV** on the details screen. This works from the desktop app, a browser and the Android app, because the PC does the casting.
  - It works with Chromecast / Google TV and most smart TVs (DLNA), as long as they're on the same network as the PC.
  - Files the TV can't play are **converted on the fly** (needs ffmpeg). If only the sound is the problem (e.g. AC3 on a Chromecast), just the sound is converted. **Format** in the cast window can force the original file or always convert.
  - **Subtitles**: pick them in the cast window. Chromecasts show them as a subtitle track, with a CC button in the cast bar. Smart TVs get a subtitle file, which most Samsung, LG and Sony TVs pick up.
  - The **cast bar** shows the position (drag to jump), ±10 s, play/pause, the TV's volume and stop. It appears on all of your devices, so you can start casting on the phone and pause from the desktop.
  - **Play queue on the TV**: when a video ends, the next one (the rest of the season, or the list you started from) starts on the TV by itself. ⏭ in the cast bar skips to it, and your watch progress is saved while casting.
  - The TV fetches the video straight from this PC, through a private link that expires after 12 hours.
- **TVs can browse the library (DLNA)** (Settings → Other devices, admin): turn it on, and the library appears in the TV's sources or media player (and on game consoles and other DLNA players) as "Smile Media Streamer (PC name)", with Recently added, Shows (by season), Movies, Anime and Folders, plus thumbnails and subtitle files. Files a TV can't play are also offered converted. TVs have no accounts, so anyone on the home network can then watch the sections you tick. Adult and hidden videos are never shown.
- **Streaming on mobile data**: on phones connected through Tailscale, videos play as an **adaptive stream** that switches between 1080p, 720p and 480p as the connection allows, so they keep playing on a slow connection (needs ffmpeg; the PC converts a few seconds at a time, using the graphics card when it can). Choose Automatic / Always / Off per device in Settings → Streaming on mobile data. Browsers that can’t play adaptive streams themselves (most desktop browsers) always get the original file.
- **Android app: choose the sound track.** The phone's browser engine can't switch sound tracks, so the app has its own player as well. On a video with more than one sound track, the details screen offers **🎧 Choose sound track…**, and **🎧** in the playback bar switches to it at the same spot. It often also plays files the normal player can't (AC3/DTS sound, HEVC). Where you stop is saved as usual.
- **Android app: new episodes while the app is closed.** About once an hour the app asks the PC for new episodes of shows you watch and shows a notification. Tap it to open the episode. It works whenever the phone can reach the PC (Tailscale connected, or on the home network), with no push service involved. It's on by default; turn it off in Settings → This phone app. It uses a key that can only read the new-episode list, and turning it off deletes the key.
- **Keep the next episodes on the phone** (Settings, on phones using the HTTPS address): while you watch a show, the next 2 or 3 episodes are saved on the phone, up to a size limit you choose (2–16 GB), on Wi-Fi only by default. Episodes saved this way are deleted again once watched.
- **Android TV / Google TV:** install the same app on the TV. It shows in the TV's launcher, has a larger layout, and the remote's arrows move between items (OK opens, Back goes back), while its play/pause and skip buttons control the player. The phone's own player works with the remote too.
- **Wake the PC from your phone (Wake-on-LAN)**: the Android app remembers the PC's network card. When the PC is asleep, the "Can't reach your PC" screen (or the offline page) has **Wake the PC**, then the app waits for it and opens the library. This only works while the phone is on the PC's **home network**: Tailscale can't carry the wake-up signal. On the PC, turn on Wake-on-LAN for its network card (Device Manager → the network adapter → Power Management: "Allow this device to wake the computer" and "Only allow a magic packet"; Advanced: "Wake on Magic Packet"), and in the BIOS/UEFI if it has the option. A cable connection is the most reliable.
- **Offline copies**: on any details screen you can:
  - **Download** the original file.
  - **Make a smaller copy for phones** (720p, needs ffmpeg), then download it.
  - **Copy to folder / USB…** (desktop app).
- **Save on a phone for watching offline**: open the app on your phone through the Tailscale HTTPS address, open a video and tap **📱 Save on this device** (or **Save phone copy on this device** once the 720p phone copy exists; phones often can't play MKV files, so that's the safer choice).
  - The video is kept inside the browser on the phone, in 16 MB pieces, so a download that stops (screen off, lost signal) continues where it left off. Keep the page open while it saves.
  - **📱 Saved on this device** in the sidebar lists what's saved, with how much space it uses.
  - With no connection, or when the PC is off, just open the app's address: the **offline player** appears and plays the saved videos. Where you stopped is remembered and sent back to your account the next time the app is online.
  - Tip: use **Add to Home screen** in the phone's browser so it opens like an app.
  - This needs the HTTPS address (browsers only allow it on secure addresses). On a plain `http://` home-network address, use **⬇ Download** instead.
  - Adult videos can't be saved this way, because they could then be played without the PIN. Anything saved on a phone can be played by anyone using that phone's browser.
- **Other PCs** (Settings → Other PCs, admin): show the library of another PC running Smile Media Streamer, over Tailscale or your home network.
  There are two ways to link them (the PC with the videos needs **Other devices** turned on):
  - **Code:** on the PC with the videos, an admin ticks what to share (copies on, Adult and hidden off by default) and presses **Make a code** (Settings → Other PCs). It works once, for 10 minutes. On this PC: Settings → **Libraries on other PCs** → **Enter a code**, with that PC's address (shown with the code). There's no approval step, because making the code was the approval.
  - **Request:** on this PC: Settings → **Libraries on other PCs** → **Ask to share**, with the other PC's address. Its admin sees the request (“says they're <name> on <PC>”) under **Approve requests** in Settings → Other PCs and approves it, choosing what to share, or declines it. Requests expire after 7 days.
  - Either way, the other PC then appears in the sidebar here (🖥 its name). Its videos play from there, through this PC, so phones signed in here can watch them too. What each PC gets can be changed later in Settings → Other PCs. Wrong codes and too many requests lock that address out for 10 minutes.
  - **Copies:** **⬇ Save a copy to this PC** (on each video, in its player, or **Save all shown**) downloads videos into a library folder an admin picks in Settings → Other PCs, with progress. A copy that's interrupted resumes where it stopped. Copies never overwrite a file (they get “(2)”), check free space first, and keep their Adult / hidden status here. The PC that shares can turn copies off (on by default), for all PCs or one.
  - **Adult and hidden videos** aren't shared unless the PC that shares ticks **Adult** / **Hidden** (off by default; only an admin aged 18+ can tick Adult). Shared Adult videos follow this PC's own rules: the Adult section's PIN/password lock, and never for accounts under 18, without a date of birth, restricted accounts or kids profiles. Shared hidden videos are listed under **Hidden** in that PC's view.
  - **Movie, show, anime and comic info**: a PC without its own TMDB, MyAnimeList or Comic Vine key gets that info through a linked PC that has one. The keys stay on that PC: it looks things up itself and sends back only the answer. Untick **Info lookups** for a PC to stop it. When several linked PCs have keys, the lookups are spread over them: each PC asks the one with the most lookups left today, and a PC with its own key hands lookups to the others once it has used a quarter of its daily allowance, so no single key carries everything. Settings → Movie & show info shows how many are left for each source.
  - **Books** are shared too: the **📚 Books** tab in that PC's view. Read them here, or **⬇ Save a copy** into this PC's Books folder. Adult books and copies follow the same switches as videos. Your place in a book is kept on this PC. A kids profile only sees another PC's book if an admin here ticks **OK for kids profiles here** on it.
  - Otherwise, restricted accounts and kids profiles don't see other PCs. To show libraries both ways, link from each side. **Stop sharing** on the PC with the videos cuts a PC off right away.
  - **🏠 Home videos stay home:** a video goes to another PC only once it has a match on TMDB, MyAnimeList or the Adult info source. Videos with no match (your own recordings), not looked up yet, or whose lookup failed are never listed, played, or copied for another PC or cluster. Fixing a match with **Wrong match?** makes it shareable. Guest passes, Watch together and TVs (DLNA) aren't affected.
- **Cluster** (Settings → Cluster, admin): several PCs linked at once.
  - **Start or join:** an admin of any PC in the cluster makes a **join code** (once, 10 minutes, choosing what this PC shares with the newcomer: copies on, Adult and hidden off). On the joining PC: **Join with a code**. Or press **Ask to join instead**, and a member's admin approves it under **Approve requests** (Settings → Other PCs): the request says it asks to **join the cluster**, and only **Approve: join the cluster** lets it in. A PC that is already linked with a member on its own (Settings → Other PCs) can't join until that link is removed on both PCs; Settings → Cluster shows which member refused and why. The new PC is then linked with every member, both ways; members that were off get linked when they come back (or press **⟳ Link missing members**).
  - **🔎 Find PCs** lists PCs running the app on your tailnet and home network (it asks each one on the app's port; nothing is shared by being found).
  - **🖧 <cluster name>** in the sidebar: every member's shared videos (and books) as **one library**. A title that is on several PCs shows once and plays from the PC that answers fastest, switching to another one with the same file if that PC goes away. Titles that are on this PC too open from here. Your place in each title is kept, whichever PC played it.
  - **⬇ Save a copy** of a title that is on several PCs takes pieces from all of them at once (faster, and it keeps going if one stops). It resumes after a pause, and the copy is checked (size and SHA-256 against the PCs that have it) before it's kept. The copies list shows which PCs it came from.
  - Each PC's own sharing choices (above) still apply to what it gives the others, and this PC's Adult lock and age rules to what its accounts see. A member can **Leave the cluster**, and any member's admin can **Remove** a member, which ends sharing with it on every PC.
  - **Links with other clusters:** an admin makes a **link code** (choosing what the other cluster gets: copies on, Adult and hidden off by default); on a PC of the other cluster, **Link with a code**. Both clusters then see each other's combined library in their 🖧 view, and either side can **Cut** the link. The link's Adult and hidden choices cover only the videos of the PC that made the link code; the other members' Adult and hidden videos never go to a linked cluster, even if they share them with that PC. Untick **Share this PC’s videos with linked clusters** to keep one PC out of them. Info lookups aren't shared across a cluster link.

## Maintenance

- **Backup & restore** (Settings → Backup & restore): **Download backup** saves everything in one file: users, tags, titles, sections, watch history, ratings, notes, collections, intro markers, movie info and settings. **Restore** brings it all back. Thumbnails aren't included; they're made again automatically.
- **Scheduled backups** (Settings → Scheduled backups, admin): back up automatically every day or week, keeping the last N (default 7). Backups go to `data\backups` inside the app's folder unless you choose another folder (for example another drive). **Back up now** makes one straight away. Tick **Also keep thumbnails and posters** to save them in a folder next to each backup. The list of backups has **Restore…** for each one (and **Restore images** when it has them), so you don't have to find the file yourself.
- **Library health** (Settings → Library health): **Check library** finds files that are empty, unfinished, damaged or have no picture; **Thorough check** also decodes a few seconds of each file. It runs **by itself** every week (choose daily, weekly, monthly or never, and whether it’s thorough). Problems get a one-click fix: **Repair** copies a file with a broken structure into a fresh file without re-encoding, and **Convert now / Tonight** makes a clean MP4 of a file with decoding errors; the original is kept either way. It shows how full each library drive is and warns admins when one is nearly full (less than 10% or 20 GB free), at start-up and every 6 hours.
- **Overnight conversions**: on a details screen, **🌙 Tonight: Phone copy / Convert to MP4** puts the job on a list that runs between 01:00 and 07:00 (change the hours in Settings → Overnight conversions), one job at a time, so the PC isn't busy while you use it. **Start now anyway** runs the whole list immediately. Besides conversions, the list takes **Seek previews** and **Quality check** (details screen) and **🌙 Find intros tonight** (show page). You can reorder jobs (↑ ↓) and **⏸ Pause** the list, and the PC is kept awake while a job runs.
- **Logs** (Settings → Logs): recent messages and errors from the app, with a filter, a choice of area (casting, Tailscale, conversions, library…), **Copy** and **Download log file**. They're also saved in `data\logs\app.log` (1 MB, then the older part moves to `app.1.log`).
- **Big libraries**: the video list is sent compressed (several times smaller, noticeably faster over Tailscale on a phone), and searching for words checks a ready-made text of each video first, so typing in the search box stays quick with thousands of videos.
- **Windows "unknown publisher" warning**: the installer isn't code-signed yet, so Windows may show *Windows protected your PC* the first time: click **More info → Run anyway**. Signing needs a paid certificate; MAINTAINING.md → "Code signing" explains how to add one to the build.
- **Library stats**: sidebar → Library stats. It shows video count, size, hours of video, how much you've watched, breakdowns by section and file type, the biggest files, and roughly how much space converting to MP4 would save.
- **Automatic updates** (Settings → Updates): out of the box the app checks the Smile Media Streamer releases on GitHub, at most every few hours, and quietly does nothing while offline. To use your own source instead, enter a folder or web address holding a `latest.json` (made by `npm run release`), plus the two `.exe` files. When a newer version is there, an **⬆ Update** button appears for admins. It opens a short message with what's new and an **Install now** button. Other accounts get a one-time note to ask whoever runs the PC.
  - **Installed app:** the button downloads and runs the new installer.
  - **Portable app:** the button saves the new `.exe` next to the old one.
- **What's new**: the first time each device opens the app after the PC updated (the desktop window, a browser, the phone app, the iPhone web app), it shows the new version's release notes once.
- **Privacy**:
  - **Adult section:** ask for a PIN (or your password) before it opens. This is on by default. You can also hide the section completely for some users.
  - **Auto sign-out:** sign out after a set time with no activity. Watching counts as activity.
  - **Windows lock:** sign out when Windows locks (desktop app).
  - Find all of these in Settings → Your account.

## Playback formats

MP4, M4V, WebM, MOV and most MKV files play in the app (it includes H.264/AAC support). AVI, WMV and FLV are listed with a "may not play" badge.

### With VLC installed (recommended)

If [VLC](https://www.videolan.org) 3.x is installed, it's found automatically (see Settings → Tools). You can also point the app at `vlc.exe` there. Then everything plays, in two ways:

- **VLC conversion (desktop and browser mode):** files the built-in player can't open are converted on the fly by VLC and streamed into the normal player, with no copy saved to disk. A control bar marked **Converted by VLC** replaces the usual controls. Jumping restarts the conversion, which takes 1–3 seconds. If a video plays without sound (AC3/DTS audio), the player offers **Play sound through VLC**.
- **VLC inside the app (desktop only):** click **▶ Play in VLC** in the player. VLC draws the video right inside the player area: every format, smooth seeking, and audio-track and subtitle menus (subtitle files next to the video are picked up). Click the picture to pause, double-click for fullscreen. **Use built-in player** switches back at the same spot.

Resume, watch progress, auto-next, the taskbar buttons and media keys work in both modes. In Settings → Tools, **When a file won't play** chooses between conversion (the default) and VLC inside the app, or lets you use VLC for everything.

Without VLC, convert those files to MP4 (H.264/AAC) with ffmpeg (see Desktop features).

## Options (environment variables)

| Variable | Default | Meaning |
|---|---|---|
| `PORT` | `8420` | Port for browser mode (the desktop app uses an internal port) |
| `HOST` | `127.0.0.1` | Set to `0.0.0.0` to allow phones and other PCs on your network |
| `VB_DATA` | see above | Where accounts, tags and thumbnails are stored (overrides the defaults) |
| `VB_ACCOUNTS` | built app: `%APPDATA%\Smile Video Viewer`; otherwise the data folder | Where the login data (`users.json` + `vault.json`) is kept |
| `VLC_PATH` | auto-detect | Path to `vlc.exe`, if it isn't found automatically |

## Your data

Everything lives in the data folder (see Start), with one exception. The login data (`users.json` and the encryption key `vault.json`, a few KB) is kept in **`%APPDATA%\Smile Video Viewer`**, so your accounts survive deleting or reinstalling the app. The data folder keeps an encrypted second copy as well, in case that folder is ever deleted.

### Encryption

Account data is encrypted at rest with **AES-256-GCM**: `users.json` (accounts, 2-step sign-in secrets), `userdata.json`, `signins.json`, `security.json`, `config.json` (it holds API keys) and every backup. The encryption key is protected by **Windows (DPAPI)** for your Windows account, so the app opens without asking for anything. Copying the files to another PC or Windows account doesn't let anyone read them.

- **Passwords and PINs** are hashed with scrypt (64 MiB) plus a secret "pepper" that's kept with the encryption key, not in `users.json`. A stolen copy of the accounts file can't be brute-forced, not even short PINs. Passwords from older versions are upgraded the next time you sign in.
- **Recovery key:** when the data is first encrypted, an admin is shown a recovery key once. Write it down somewhere away from the PC. You need it if the data is moved to another PC or Windows account, if `%APPDATA%\Smile Video Viewer` is deleted, or to restore a backup on another installation. The app then asks for it and won't start until it's entered. Settings → Change password has **Make a new recovery key…**.
- **If you lose the recovery key** and the Windows-protected key is gone too, the encrypted data can't be recovered by anyone.
- Older plain files are encrypted automatically the first time a new version starts.

| File / folder | What's in it |
|---|---|
| `users.json` | Accounts and roles (in `%APPDATA%\Smile Video Viewer`, with a copy here) |
| `vault.json` | Encryption key (in `%APPDATA%`); the copy here only opens with the recovery key |
| `userdata.json` | Each user's progress, favorites, ratings, notes, bookmarks, collections and preferences |
| `meta.json` | Tags, titles, sections and series |
| `shows.json` | Intro and credits markers |
| `tmdb.json` and `posters/` | Movie info |
| `fingerprints.json` | Fingerprints used to follow moved files |
| `config.json` | Folders, network and update settings |
| `security.json` | Lockouts |
| `thumbs/` | Thumbnails |
| `offline/` | Phone-sized copies |

Use Settings → Backup & restore to keep a copy.
