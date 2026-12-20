<p align="center">
  <img src="app/icons/icon-192.png" width="88" alt="">
</p>

<h1 align="center">vrtti</h1>

<p align="center">
  An offline-first text and note editor for desktop, browser, and phone.<br>
  Write without save dialogs, organize synced notes into encrypted spaces or local folders, and keep full control of your files and keys.
</p>

<p align="center">
  <a href="https://urza.github.io/editor/"><b>Open vrtti</b></a>
  &nbsp;·&nbsp;
  <a href="https://github.com/urza/editor/releases/tag/desktop-latest">Desktop builds</a>
  &nbsp;·&nbsp;
  <a href="server/README.md">Sync server</a>
  &nbsp;·&nbsp;
  <a href="https://urza.github.io/editor/docs/how-it-works.html">How it works</a>
  &nbsp;·&nbsp;
  <a href="https://urza.github.io/editor/docs/trust-model.html">Trust model</a>
  &nbsp;·&nbsp;
  <a href="https://urza.github.io/editor/docs/note-lifecycle.html">Recent and Trash</a>
</p>

![vrtti with notes and a folder in the sidebar, and a Czech spelling suggestion open in a travel note](docs/screenshots/hero.png)

## What vrtti is

vrtti is a fast, zero-build editor built for everyday notes, scratch text, and real files on disk. It runs directly in a web browser, installs as an offline PWA on desktop or phone, and ships as a small Tauri desktop shell that restores native shortcuts like `Ctrl+N`, `Ctrl+S`, and `Ctrl+W`.

Every note saves automatically 300 ms after you stop typing. Closing a tab never asks for confirmation. Sync is optional, end-to-end encrypted with standard `age`, and runs against your own self-hosted server.

## Features

### Notes, drawers, and unified Trash

- **Instant notes.** Press `+` (or `Alt+N` / `Ctrl+N`) and type. The first line is the title until you set a custom title. When `+` targets a synced space, a smaller `+ local` button appears next to it for device-local notes.
- **No save prompts.** Closing a local note moves it to **Recent** (30-day retention before moving to Trash). Closing a synced note moves it to its **space drawer**, where its full text stays stored locally for offline reading. Closing an empty note drops it right away.
- **Per-device layout.** Open tabs, Recent, and space drawers belong to each device and never sync.
- **Unified 30-day Trash.** **Move to trash** works across local notes, local files, and synced notes with no confirmation dialog. It keeps a 30-day safety copy in Trash, deletes any linked file on disk, and tells other devices in a space to trash their copies too. **Restore** or **Restore to \<space\>** brings the note and its disk file back. [Recent and Trash](https://urza.github.io/editor/docs/note-lifecycle.html) covers every transition.

### Spaces, sync, and desktop space folders

![Devices with their own keys syncing through a blind relay server, with colored spaces and a paper recovery key](docs/diagrams/spaces-and-sync.jpg)

- **Self-hosted blind relay.** Sync uses a small ASP.NET Core (`.NET 11`) + SQLite server that stores only `age`-encrypted payloads and sealed metadata. See [server/README.md](server/README.md).
- **Colored spaces.** Synced notes live in named spaces (such as `personal`, `work`, or `ideas`). Each note belongs to one space, and each device belongs to the spaces you tick in **Settings > Devices**. A device outside a space never receives its notes or titles.
- **Open as tabs or Keep in drawer.** Each device chooses per space whether incoming notes open as tabs or stay closed in the space drawer with their full text ready offline.
- **Desktop space folders.** On desktop, each space in **Settings > Spaces** chooses its local storage: **App storage only**, **Folder, plain files**, or **Folder, encrypted files**. Folder-backed spaces write each note as `yyyy-MM-dd-HH-mm-<slug>.md` (or `.md.age`) using the note's creation time and first line. Even plain synced files encrypt on the wire before upload. Foreign files in the folder stay untouched.
- **Per-note overrides and moves.** Individual notes can override their space's storage format or move to a custom file path through the note menu (`⋯`), and switch back at any time. **Move to \<space\>** moves a note to another space and re-encrypts it for that space's members.
- **History and conflict copies.** Every push appends a server revision. **History** opens any past revision beside the current text. If two devices edit the same note offline, the newer server revision wins and your local edit stays as a separate conflict note.
- **Folder backup.** **Back up to a folder** (**Settings > Spaces**) exports every note of a space as plain `.md` or `.md.age` files.

![The history of a synced note with three revisions](docs/screenshots/history.png)

### Files, folders, and windows

![How local storage works: scratch notes in IndexedDB, optional save to disk into files, and folders opening in their own window](docs/diagrams/where-notes-live.jpg)

- **Single source of truth.** Every note stores its body in one place: IndexedDB or a linked file on disk. When linked to disk, the file is the truth and vrtti reloads external edits automatically on focus.
- **Local files and folder trees.** Open single files or whole folders (in Chrome/Edge via the File System Access API, or in the desktop app via native Rust I/O). The desktop app also supports drag-and-drop and system "Open with".
- **Windows and Space Windows.** The main window holds your scratchpad. In the desktop app, opening a folder or clicking **Open \<space\> in new window** opens a dedicated window. Closing a session window sends its notes to Recent or the space drawer; quitting keeps all open windows for the next launch.
- **Find in files.** `Ctrl+Shift+F` searches across notes and opened folders in the current window.

![Search results for "prague" across two notes and a file in the blog folder](docs/screenshots/search.png)

### Editor, syntax, and typography

- **CodeMirror 6 with Mariana colors.** Syntax highlighting covers Markdown (with highlighted fenced code blocks), JavaScript, TypeScript, JSX, TSX, HTML, CSS, JSON, and C#. Files pick their mode from the extension; scratch notes detect it when you paste.
- **Separate UI and editor sizing.** Adjust sidebar and editor text sizes independently in Settings, or use `Ctrl+wheel` to zoom a single note. **View > Word Wrap** in the desktop menu toggles line wrapping per device.
- **Multiple cursors.** `Ctrl+D` selects the next match, `Alt+F3` selects all matches, `Ctrl+Shift+L` splits a selection into one cursor per line, `Ctrl+Alt+Up/Down` adds cursors vertically, `Ctrl+click` adds a cursor, and middle-drag or `Alt+drag` selects a column (`Cmd` equivalents on macOS).
- **Offline emoji.** Emoji render as bundled [Twemoji](https://github.com/jdecked/twemoji) SVG graphics while keeping standard Unicode characters in the file.

![A C# snippet with syntax colors](docs/screenshots/syntax.png)

### Offline spellcheck and optional vLLM

![Offline English and Czech spellcheck on the device compared with the optional vLLM diacritics command](docs/diagrams/spellcheck-and-vllm.jpg)

- **English and Czech together.** English runs on [Harper](https://github.com/Automattic/harper) and Czech on Hunspell, both in WebAssembly offline. You can mix both languages in one sentence; a word is marked only when every active language rejects it. Per-note **cs** and **en** toggles sit in the status bar (and in Settings on phone) and sync with the note.
- **Typos, diacritics, and synced rules.** Red marks flag typos; blue marks flag Czech words missing diacritics (`tlacitko` -> `tlačítko`) and Harper grammar/style rules. Press `Ctrl+.` (or hover, or tap on phone) for fixes, **Add to my words**, or **Turn off** for a rule. **Settings > Editor > Spellcheck rules and words** searches all 823 Harper rules and manages **My words**, synced encrypted across devices.
- **Add diacritics (local).** `Ctrl+K Ctrl+A` fixes every word with one unambiguous Czech form offline in a single undo step.
- **Add diacritics (vllm).** `Ctrl+K Ctrl+G` resolves ambiguous Czech words (`ze` / `že`) through your own OpenAI-compatible vLLM model (`VRTTI_MODEL_URL` on the sync server). vrtti keeps only changes that add Czech diacritics to valid Czech words.
- **Ask model (vllm).** Click **vllm** in the status bar or choose **Ask model (vllm)...** from the note menu (`⋯`) to run a custom prompt against the selection or whole note, then inspect the answer and replace, insert below, open as a new note, or copy it. Model requests relay only on your explicit command and the server stores or logs no note text.

### Encryption and device trust

![Inviting a device in one paste, signed member lists, and safety rules for conflicts and 30-day Local Trash](docs/diagrams/invites-and-safety.jpg)

- **Standard `age` encryption.** Every synced note encrypts for its space's current devices and your offline recovery key via [typage](https://github.com/FiloSottile/typage). Any `.age` file on disk decrypts with the standard `age` CLI.
- **Per-device keys.** Each device generates its own `X25519` encryption key and `Ed25519` signing key. By default keys live as non-extractable WebCrypto keys with no prompt at startup. **Ask for a passphrase at start** (**Settings > Security**) wraps them with a passphrase on laptops that might be stolen.
- **One-paste device invites.** **Settings > Devices > Invite a device** creates a one-time `vrtti-invite:...` string (valid 10 minutes) with the server URL, code, and initial spaces. Paste it into **Settings > Sync > Connect** on the new device.
- **Signed trust chains.** Space membership logs and device introductions are signed by your devices. The server cannot add a reader or tamper with membership. See [The trust model](https://urza.github.io/editor/docs/trust-model.html).
- **PIN screen lock.** **Lock with PIN** in a note's menu hides sensitive notes behind a per-device 4-digit PIN in the editor, previews, and search.

![The settings panel](docs/screenshots/settings.png)

### Phone

Open vrtti in Safari or Chrome and add it to the home screen for a one-thumb layout. The floating button at the bottom right opens a new note, the note list, and Settings. The note list anchors the most recent note at the bottom next to your thumb, swipe left closes a note into Recent or its space drawer, and Android Back closes the active overlay. Space drawers keep full note bodies offline so sync also acts as your phone backup.

<p align="center">
  <img src="docs/screenshots/phone.png" width="700" alt="vrtti on a phone: a note with the round buttons open, and the note list">
</p>

### Quiet updates and recovery

Both the web app (service worker precache with per-file hash reuse) and the desktop shell (signed update manifests) download updates quietly in the background without interrupting typing. When an update is ready, a single calm button appears in the status bar and in **Settings > App** (and as a dot on the phone thumb button). Clicking it flushes pending edits across all open windows before reloading or restarting. If a bad cache ever stalls startup for more than 10 seconds, an inline start watch offers a one-click reset to load the newest build without losing local notes.

## Get it

**Browser and PWA.** Open <https://urza.github.io/editor/>. Install it from the browser address bar (Chrome, Edge) or "Add to Home Screen" (iOS Safari). It works offline after the first visit.

**Desktop app.** Download from the [desktop-latest](https://github.com/urza/editor/releases/tag/desktop-latest) release:

| System  | File |
| ------- | ---- |
| Windows | `vrtti-setup.exe` |
| macOS   | `vrtti-macos-universal.dmg` |
| Linux   | `vrtti-linux-x86_64.AppImage` or `vrtti-linux-x86_64.deb` |

Builds are currently unsigned, so Windows and macOS show a first-launch warning. Once installed, the app checks for both page and shell updates automatically.

**Sync server.** Generate a registration token and run the multi-arch container behind an HTTPS reverse proxy:

```sh
export VRTTI_TOKEN=$(openssl rand -hex 32); echo "$VRTTI_TOKEN"
docker run -d --name vrtti --restart unless-stopped \
  -p 8080:8080 -v vrtti-data:/data -e VRTTI_TOKEN \
  -e VRTTI_ORIGINS=https://urza.github.io \
  ghcr.io/urza/vrtti-server:latest
```

On your first device, open **Settings > Sync > Sync with a server**, pick "This is the first device of a server", and enter the URL and token. Invite every other device from **Settings > Devices**. See [server/README.md](server/README.md) for all environment variables (including `VRTTI_MODEL_URL`) and API details.

## Keyboard shortcuts

| Action | Browser / PWA | Desktop app |
| ------ | ------------- | ----------- |
| New note | `Alt+N` | `Ctrl+N` |
| Close note | `Alt+W` | `Ctrl+W` |
| Save now / save scratch note | automatic | `Ctrl+S` |
| New window | `Alt+Shift+N` | `Ctrl+Shift+N` |
| Close window | close tab | `Ctrl+Shift+W` |
| Find in files | `Ctrl+Shift+F` | `Ctrl+Shift+F` |
| Toggle sidebar | `Alt+B` | `Alt+B` |
| Zoom note | `Ctrl+wheel` | `Ctrl+wheel` |
| Spelling fixes | `Ctrl+.` | `Ctrl+.` |
| Add diacritics (local) | `Ctrl+K Ctrl+A` | `Ctrl+K Ctrl+A` |
| Add diacritics (vllm) | `Ctrl+K Ctrl+G` | `Ctrl+K Ctrl+G` |

`Alt` shortcuts also work in the desktop app. On macOS, `Cmd` replaces `Ctrl`.

## How it is built

- **No build step.** Plain ES modules and one import map, with zero Node and zero npm at runtime. Vendored libraries live in `app/vendor/` and are tracked in [app/VENDOR.md](app/VENDOR.md).
- **Editor:** [CodeMirror 6](https://codemirror.net).
- **Storage:** IndexedDB for notes and metadata, File System Access API for desktop browsers, and a native Rust disk backend in the desktop shell.
- **Offline:** Service worker precache with per-file content hashes (`app/tools/gen_sw.py`).
- **Desktop shell:** Tauri 2 (`src-tauri/`). Loads the deployed GitHub Pages app so web pushes update desktop installs too. See [src-tauri/README.md](src-tauri/README.md).
- **Sync server:** ASP.NET Core minimal API on `.NET 11` with SQLite (`server/`). See [server/README.md](server/README.md).

[architecture.md](architecture.md) records the engineering design and decision history.

## Repository layout

```text
app/            the web app, deployed directly to GitHub Pages
src-tauri/      the Tauri 2 desktop shell (Rust)
server/         the sync server (ASP.NET Core on .NET 11, SQLite)
docs/           How it works, Trust model, Recent and Trash pages, screenshots, and diagrams
design/icons/   icon sources and candidates
crypto-proto/   early age encryption prototype and benchmark report
tests/perf/     performance benchmark harness
```

## Run it locally

```sh
cd app
python3 -m http.server 8000
```

Open <http://localhost:8000> (ES modules do not load from `file://`). Because the service worker serves cached files first, use a cache-bypassing reload or enable "Update on reload" in DevTools after local edits.

## Credits

- The Mariana color scheme and multi-cursor shortcuts come from [Sublime Text](https://www.sublimetext.com).
- [CodeMirror](https://codemirror.net) (MIT), [Harper](https://github.com/Automattic/harper) (Apache-2.0), Hunspell (MPL-1.1) with the [Czech dictionary](https://www.npmjs.com/package/dictionary-cs) (GPL-2.0), [typage](https://github.com/FiloSottile/typage) (BSD-3-Clause), and the noble and scure libraries (MIT). See [app/VENDOR.md](app/VENDOR.md) for versions and sources.
- Emoji graphics from [Twemoji](https://github.com/jdecked/twemoji). Copyright 2022-present Jason Sofonia & Justine De Caires. Copyright 2014-2021 Twitter, Inc and other contributors. Licensed under [CC-BY 4.0](https://creativecommons.org/licenses/by/4.0/).

The name is Sanskrit. *Vṛtti* means the movements of the mind, and also a commentary written on a text.

## License

YOU CAN USE THIS SOFTWARE "AS IS" (NO WARRANTY) IN ANY WAY YOU WANT, BUT BY DOING SO YOU ACKNOWLEDGE THAT:

Science is a force for human liberation and one of humanity's greatest inventions. Through open inquiry, evidence, and the willingness to correct our errors, we expand our understanding and our ability to improve the human condition.

Technology is the physical manifestation of our discoveries. By building better tools, we overcome limitations, reduce suffering, and create abundance.

Free markets enable cooperation on an extraordinary scale. Through competition, exchange, and entrepreneurship, they reward useful ideas, spread innovation, and help lift people out of poverty.
