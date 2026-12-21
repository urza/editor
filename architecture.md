# vrtti architecture

Status: agreed 2026-09-01, before implementation. This is the reference for the real app.
The PoC in `poc/` is the seed. See `motivation.txt` for goals and `poc-plan.md` for PoC scope.

## 1. Core storage model

Every document is a buffer record in IndexedDB, on every platform: the index
row that carries the id, the title, the language, `enc`, `sync`, `file` and
the timestamps. The body lives in exactly one place, and the record says
where (§23, 2026-09-25):

- a record with `file` keeps its body in that file, and nowhere else;
- every other record keeps it in `content`, in the same IndexedDB row.

A record can also have a server target (section 3). The server holds
revisions; it is never a place this device reads a body from.

Consequences:

- Autosave, crash recovery, and close-without-prompts work everywhere. The
  persist step writes the body to its storage 300 ms after the last edit,
  whichever storage that is.
- One code path serves PC and phone. The phone simply never has a `file`,
  and the file link is per device: a synced note is a file here and an
  internal note there.
- For a file-backed buffer, the file is the truth and vrtti is one of its
  editors. Another program's edit is an edit: the focus poll takes it, and a
  server target pushes it on.

Until 2026-09-25 a file-backed record kept a second body in IndexedDB as a
journal and a cache. §23 records why that went.

### Write pipeline

Each stage is independent. A failed body write never loses text: the row
keeps it, marked, until the write lands (§23, `file.unwritten`).

```
editor (plaintext, in memory)
  -> codec           encrypt, only for docs with `enc` (section 5)
  -> record          in-memory Map, content is now opaque bytes/text
  -> body storage    debounced ~300 ms: the file when linked (checked first, §23),
                     else the IndexedDB row; the index row follows either way
  -> sync outbox     mark dirty, push when online (section 3)
```

Everything below the codec treats content as opaque. This rule is load-bearing:
it is what makes encryption and sync orthogonal to storage.

## 2. Desktop: real files (File System Access API)

- Individual files and folders come from `showOpenFilePicker` and `showDirectoryPicker`.
  Desktop Chrome and Edge only. The whole module sits behind feature detection.
- Handles are stored in IndexedDB. An installed PWA on Chrome 122+ keeps the
  permission across restarts ("allow on every visit"), so folders reopen on launch.
- External changes: check `lastModified` on window focus and on a slow interval.
  Clean buffer: reload silently. Dirty buffer: fork a conflict buffer, no dialogs.
  `FileSystemObserver` can replace polling when it is stable.
- An opened folder becomes a sidebar group.

Implementation decisions (2026-09-01, step 2 build):

- Ships as two units: individual files first, folder sections second.
- IndexedDB v2 migration adds the `handles` store: `{ id, kind: 'file'|'directory',
  handle, name, addedAt }`. Handles are structured-cloneable and live there;
  a runtime map id -> handle is loaded at start.
- Buffer dirty-vs-disk test is timestamps, no hashing: `updatedAt` vs the
  `file.lastSyncAt` set on every successful disk read or write.
  (Superseded 2026-09-25, §23: dirty is a pending persist or `file.unwritten`,
  and "changed on disk" is the file's own `mtime` against `file.mtime`.)
- Disk write-behind: a second debounce (~1 s) after the IndexedDB write.
  A disk failure shows in the save indicator; the text is safe in IndexedDB.
  (Superseded 2026-09-25, §23: one persist stage writes the body to the file,
  and a failed write keeps the text in the row as `file.unwritten`.)
- Silent reload on clean external change goes through a store "replace" path,
  so the editor view gets the new text as one dispatched change.
- Conflict fork: the local text becomes a new scratch buffer with a first
  line "conflict copy of <name>", then the disk version loads. No dialogs.
- Reconnect: handles whose permission is "prompt" show a reconnect row;
  the permission request runs on that click (a user gesture is required).
- UI entry points (mouse-first): "file" and "folder" open buttons under the
  big "+", a save-to-disk statusbar button for scratch buffers. All hidden
  when the File System Access API is absent (Firefox, phones). The row's
  buttons (search, file, folder, window) carry a monochrome inline SVG icon
  plus a label; each button is a container query on its own width, so the
  label folds when the button is too narrow for it (2026-09-25). Below about
  320px of sidebar the four-button row is icons only.
- Folder section: lazy tree. Top-level entries listed; subdirectories expand
  on click and list on demand. Directories first, then files, A-Z. Closing a
  folder removes the section; buffers opened from it stay open.
- FSA entry points are called as window.* at invocation time, so tests can
  stub the pickers with OPFS handles (real FileSystemHandle objects).

## 3. Sync

Sync is optional. The app works fully offline with no server configured.
The sync module stays inert until a server URL and token exist. It never
blocks on the network and never shows a login wall.

One flat document namespace for the single user. No per-device buckets.
The namespace is shared; the membership is not (decided 2026-09-02).
A doc enters the namespace only when a device attaches a server target to it
(section 1). Doc ids are global UUIDs, so a doc can enter late without a rename.
The device id is metadata on revisions, for history display only.

Server model, Dropbox-like and thin:

- Each document has a stable UUID, created with the buffer.
- Each push creates a revision row: docId, revision number, content, deviceId,
  timestamp, tombstone kind. The table is append-only. "Current" is the newest revision.
  This gives version history for free.
- Tombstones have two kinds. `deleted`: other devices remove their copy.
  `detached`: the doc left sync; other devices keep their copy as a local doc.
  "Stop syncing" is not "delete", and nothing is lost.
  (2026-11-27: the note action "Stop syncing" is removed. One click on one
  device turned the note into separate local copies on every device, a
  "Titles only" device kept no copy, and the label read as a pause for this
  device. A note now leaves its space through "Move to trash" and "Restore as
  local". The `detached` kind stays for a synced file ("Remove from list",
  `sealSynced`) and for a mark from an older build.)
- The client keeps a sync cursor and an outbox of dirty docIds in IndexedDB.
  It pulls changes since the cursor, then pushes.
  Triggers: app start, window focus, coming online, slow timer. Polling is enough.
- Conflict rule: if a pull brings a newer revision while the local buffer is dirty,
  the incoming version becomes current. The local text forks into a conflict buffer.
  Nothing is lost, nothing prompts.

Backend: ASP.NET Core minimal API plus SQLite. Endpoints:

- pull changes since cursor
- push revision
- get document
- list history
- purge revisions of one doc (needed when a doc converts to encrypted, section 5)

The server is content-agnostic: opaque content plus metadata. It never inspects text.
Two user-triggered exceptions relay text to the user's own language model when
`VRTTI_MODEL_URL` is configured: "Add diacritics (vllm)" (`POST /api/model/diacritics`,
§11) and "Ask model (vllm)" (`POST /api/model/prompt`). No text, prompt, or answer is
stored or logged; the log names the device, character counts, and outcome only
(server/README.md, "Language model").

### What syncs

Nothing syncs unless the doc has a server target. Three ways set that flag:

- Per doc: one toggle on the doc. This is the base operation and ships first.
- Per folder: a toggle on the folder entry. New docs in the folder inherit it.
  The server also stores the path relative to the folder root, or the other
  device sees a flat pile and cannot rebuild the tree. The disk link stays
  per device. Second phase.
- Per device: a setting "new docs sync by default", plus a one-shot command
  "sync all current docs". Both only set the per-doc flag in bulk.

Defaults: off on desktop, on for phones (section 4). Most desktop docs are
temporary scratch; they should not appear on the other devices.

Sync and encryption stay orthogonal (section 5). But the server is untrusted,
so the dialog that turns sync on for a plaintext doc offers encryption in the
same step. Plaintext on the server is a choice, not an accident.

## 4. Phone

Primary phone is iPhone (decided). Everything must also work on Android.
iOS Safari is the most restrictive target, so it sets the baseline:
install via Add to Home Screen, no File System Access, aggressive storage eviction.
Android Chrome then gets the same features or more, never less.

Buffers live in IndexedDB with `navigator.storage.persist()`.
Sync doubles as the backup, so browser eviction is an inconvenience, not a disaster.
Phones therefore default "new docs sync by default" to on (section 3), because
no disk file backs them. A phone with no server configured still works fully;
it shows a persistent "no backup" hint instead.

Two layout rules come from the first real iPhone session (2026-09-09) and must
survive later CSS work; both carry their reason in app.css at the rule:

- Every text field is 16px under 700px. Below that size iOS Safari zooms the
  page in on focus and never zooms back out, so the page stays wider than the
  screen. The fix is the font size, never a `maximum-scale` lock, which would
  take pinch zoom away from the user.
- A settings row wraps, and long values (62-character age keys) take their own
  line. Without the wrap the label column collapsed to zero width and the two
  texts drew on top of each other.

Confirmed on the device the same day: Czech and English spellcheck run
together, and encryption uses the WebCrypto CryptoKey path (section 5).

## 5. Encryption (age)

Optional, per document. Uses the real age format via typage
(official TypeScript implementation, vendored as an ES module, no WASM, no npm at runtime).

### Format and interop

- Encrypted content is standard age ciphertext everywhere:
  in memory records, IndexedDB, on disk, and on the server.
- File-backed secret docs are written as standard `.age` files.
  The age CLI can decrypt them. The app recognizes `.age` files in opened folders.
  The app is never a data prison.

### Identities and recipients

- **Replaced by §27** for the next two points: a device keeps its keys as
  non-extractable WebCrypto keys by default, and a passphrase is a switch for
  each device; who reads a note follows from the signed space logs.
- Each device generates one X25519 identity at setup.
  The public key is the device recipient. A synced plaintext keyring doc lists
  all device public keys with friendly names. Public keys are not secret.
- The private identity never leaves its device. It is itself age-encrypted to a
  passphrase (scrypt). Unlock once per session. IndexedDB alone never holds a
  usable private key.
- **Master recovery identity** (decided): generated once at setup, kept offline
  (paper or password manager), added to every recipient set by default.
  This is non-optional; it is the answer to a lost device.
- Recipient sets per doc. Start with presets (decided): "all devices" and
  "this device only". Per-device picking comes later. **Replaced by §27:**
  the presets are "space" (the members of the note's space, for every synced
  note) and "this device" (a `.age` file on disk, a local note).
- A device outside the recipient set still stores and syncs the ciphertext.
  It is a courier and shows a locked row.

### Codec placement

Encryption is a codec stage between editor and record (see pipeline, section 1).
Plaintext exists only in the live editor state while the doc is open and unlocked.
Autosave encrypts on each debounced save. age wraps a fresh file key per encryption.
Storage, FSA, sync, and server are unchanged and byte-agnostic.

### Metadata that stays plaintext (accepted, decided)

Doc existence, docId, size, timestamps, device ids, revision counts.
An encrypted doc has an explicit plaintext label with a lock icon,
because the first-line-derived title is unreadable when locked.
Search and spellcheck only see currently unlocked docs.

### Locking (decided: manual lock only)

- One "unlock" command asks the passphrase, decrypts the device identity into memory.
- Manual "lock" command. No auto-lock timeout for now.
- On lock, drop cached editor states of encrypted docs (this drops their undo
  history; acceptable and necessary).
- Opening a locked doc triggers the unlock prompt first. No other dialogs.

### Prototype findings (2026-09-01, see crypto-proto/REPORT.md)

The plan above is validated end to end in `crypto-proto/`. Key facts:

- typage (`age-encryption@0.3.1`) vendors as pure ESM: 67 files, ~895 KB,
  six import-map entries, no bundler, no WASM. Pin the noble/scure deps
  EXACTLY (hashes and curves both 2.0.1): an import map is flat, npm's
  nested-duplicate trick does not exist here, so "latest" can break at runtime.
  Vendor from registry tarballs; jsdelivr's +esm build phones home and breaks
  offline. `crypto-proto/vendor.sh` is the reproducible recipe.
- Interop with the real age CLI (v1.3.2) is proven in both directions,
  armored and binary. The scrypt-wrapped device identity is itself a standard
  age file, so `age -d -i wrapped.age note.age` restores data with the CLI
  alone. That is the recovery story, keep it.
- Performance: encrypt+decrypt is ~1 ms at 100 KB with 3 recipients. The
  autosave debounce is safe by two orders of magnitude. The ONE slow path is
  scrypt at unlock (~600 ms desktop, worse on phone) and it is synchronous:
  the unlock step must run in a Web Worker.
- The unlocked identity lives as a non-extractable X25519 CryptoKey
  (RFC 8410 PKCS#8 prefix; typage accepts CryptoKey identities directly).
  Lock then leaves nothing in the JS heap. Unlock transiently handles the
  identity string; a CryptoKey is structured-cloneable, so nothing may ever
  write it to IndexedDB. Browsers without WebCrypto X25519 fall back to the
  string identity (works, weaker hygiene). Tested on a real iPhone
  2026-09-09: iOS Safari reports "unlocked (CryptoKey)", so the phone takes
  the CryptoKey path and the fallback stays for older engines only. Setup
  and unlock felt immediate there, so scrypt is no problem on the phone;
  the worker stays, because a synchronous 600 ms would still block paint.
- Metadata fix: `enc` stores a PRESET ID, never the resolved recipient list.
  An age header deliberately hides who can decrypt; writing the list into
  record metadata would hand the server exactly that. Presets resolve to
  recipients via the keyring at encrypt time.
- Sync client note: age wraps a fresh file key per encryption, so ciphertext
  changes on every save even when the text did not. Any future "skip write if
  unchanged" optimisation must compare plaintext, not ciphertext.

### Interplay with sync

- Conflict forks work on ciphertext without keys. LWW and history are unchanged.
- Converting a plaintext doc to encrypted must purge its prior server revisions
  (the purge endpoint), or old plaintext history defeats the purpose.
- Removing a lost device: delete its public key from the keyring, re-encrypt
  affected docs from any authorized device, purge old revisions when it matters.

## 6. Frontend structure

Frameworkless, native ES modules, no npm at runtime. Vendored deps via `tools/vendor.py`.
One-way data flow: UI dispatches commands, commands mutate the store,
the store emits events, UI modules re-render their own DOM region.

```
app/js/
  main.js              bootstrap only: create store, mount UI, start sync
  model/
    docs.js            document store: in-memory Map + EventTarget, all mutations here
    codec.js           encrypt/decrypt stage between editor and record
    capabilities.js    feature detection (FSA, persist, ...)
    workspace.js       workspace records, this window's identity, ownership (§14)
    channel.js         BroadcastChannel between windows, typed messages (§14.2)
  commands/
    registry.js        id -> { title, run, keys }
  crypto/
    age.js             vendored typage wrapper
    keyring.js         device identity, unlock state, known recipients
  storage/
    idb.js             working store (grows from poc/js/store.js)
    fsa.js             desktop file/folder targets, loaded only when supported
  sync/
    client.js          cursor, outbox, push/pull engine
  editor/
    editor.js          CodeMirror wrapper, per-buffer state cache
  ui/
    sidebar.js  statusbar.js  palette.js  shortcuts.js
server/
  (ASP.NET Core minimal API + SQLite)
```

- The command registry is the backbone. Shortcuts, sidebar buttons, and the future
  command palette all dispatch the same command ids.
- Types without npm: JSDoc annotations plus `// @ts-check`. Editors check them
  through tsserver, zero build tooling.
- IndexedDB gets separate object stores: buffers, handles, sync state, settings.
  Versioned migrations start from the PoC v1 schema.

## 7. Data shapes

Buffer record:

```
{
  id, createdAt, updatedAt,
  content?,                          // the body; absent when `file` is set (§23)
  kind: 'scratch' | 'file' | 'keyring',
  title?,                            // user label; the plaintext name of an encrypted doc
  lang?, langSource?,
  file?: { handleId, name, path?, mtime?, unwritten? },   // per device, never synced
  sync?: { rev, dirty, tombstone?: 'deleted' | 'detached', purge?: true },
  enc?:  { v: 1, preset: 'all-devices' | 'this-device' },  // never the recipient list (§5)
  trashedAt?,                        // §22
  group, order
}
```

Field notes (revised 2026-09-02, see section 13):

- `title` is the one plaintext label. The sidebar rename (row menu) writes it,
  and encryption reads it. Encrypting asks the user for it (prefilled with the
  first line), because the label is stored unencrypted, on the server too. It
  is never derived behind the user's back; an empty label leaves the row
  reading "encrypted".
- `sync.rev` is the last server revision this record agreed with (0 = never
  pushed). `sync.dirty` means local changes wait for a push. A tombstone is a
  pending push of that kind. `purge` asks the push loop to delete older server
  revisions after the next successful push (encrypt conversion, section 5).
- `kind: 'keyring'` marks the one hidden record that carries the device list
  (section 13.3). The sidebar never shows it.
- `group` and `order` serve manual sidebar grouping (section 9). The Open
  list's manual order is the workspace `tabs` array since section 14, so
  `order` is unused there and only a future Favorites section would rank by
  it.
- `closed` is gone since workspaces (section 14, unit 14.1). Membership in a
  workspace `tabs` list is the single truth for "open"; a buffer in no
  workspace is in Recent.

Server revision row:

```
{ docId, rev, seq, kind: 'text' | 'deleted' | 'detached',
  content, meta, deviceId, clientTime, serverTime }
```

`seq` is the global append counter and the pull cursor. `meta` is an opaque
JSON object the client owns: `{ title, lang, langSource, enc, kind }`.

## 8. Build order

1. Refactor the PoC into the module layout, with the command registry.
   No new features, same behavior.
2. Desktop files and folders: FSA module, stored handles, external change detection.
3. a) Keyring and codec (crypto lands before sync, the server must never see a
      secret in plaintext, not even once).
   b) Backend and sync engine for scratch buffers, plus a simple history view.
4. Sync opt-in for file-backed docs, then optional layers:
   spellcheck (Harper + Hunspell), LLM (vLLM), Twemoji.

## 9. Sidebar organization (future, factored in now)

The sidebar becomes a list of **sections**, each with a heading and rows.
Planned sections, top to bottom: Favorites, Open (scratch buffers), one
section per opened folder, Recent (collapsed disclosure, exists today).
A future `model/sidebar.js` computes the sections from records plus settings;
`ui/sidebar.js` only renders them. The Recent disclosure is the first section
of this kind, so the pattern already exists in miniature.

- **Manual order**: `order` is a fractional rank (float). Drag-drop assigns
  the midpoint of the two neighbors, so one record changes per drop.
  Renormalize all ranks in one pass when midpoints exhaust float precision.
  On first use, existing records get `order = createdAt`. The rank applies to
  scratch buffers; folder sections sort by filename instead.
- **Star/favorite**: `starred: boolean` on the record. Starred docs show in
  the Favorites section (and stay in their own section too).
- **Age grouping**: a sidebar view mode, derived from `updatedAt` at render
  time (Today, This week, This month, Older). Never stored per record;
  toggling the mode must not write anything.
- **Open folder**: a folder section can hold hundreds of rows. Rendering
  stays plain replaceChildren until it measurably lags; virtualize only then.

### Manual order of the Open list (user request, 2026-10-10, shipped)

The use case: a few documents stay at the top, the rest come and go under
them. A row in the Open list drags to a new place, and the order is kept.

- **The order is the tab list.** A workspace's `tabs` array is already the
  Open list's order (§14), so a drop is one write to the workspace record
  (`workspaces.moveTab(id, beforeId)`, by neighbour id, because the sidebar
  skips a tab whose record is gone and row indices can differ from array
  indices). No `order` rank on the buffer record, no renormalizing.
  The order survives a reload with the workspace, and never syncs,
  like everything else in the record.
- **Pointer events, not HTML5 drag and drop.** The desktop shell takes the
  native drag events for file drops (§24), and on Windows that leaves an
  in-page HTML5 drag without dragover or drop. A press of 4px starts the
  drag; the row fades and a line marks the landing edge. A drop just
  above or below the row itself is no move. The click the browser sends
  after the drop is swallowed, so dropping a row never activates it.
- **Mouse and pen only.** A finger on a row scrolls the list, and a touch
  drag would need `touch-action: none` on every row, which would stop the
  scroll. The phone keeps the row menu.
- **The redraw stands down during a drag**, like during a rename: a sync
  arriving mid-drag must not replace the row under the pointer.

### The active row stays in view (user report, 2026-10-23, shipped)

A new note lands at the end of the Open list. Once the list is longer than
the sidebar, the new row was below the fold, and so was any note a search
hit or a chord opened further down.

- **The "active" event reveals the row.** The redraw that follows a change
  of the active note calls `scrollIntoView({ block: "nearest" })` on the
  active row of the Open list. Nearest moves `#sidebar-scroll` only as far
  as it must, so a row already on screen holds the list still.
- **No other redraw scrolls.** Every keystroke emits "change", and a sync
  can redraw at any time; neither may drag the list away from where the
  user scrolled it. The flag is on the "active" listener alone.
- **Hidden sidebars keep their layout** (collapsed by width, the drawer by
  transform, §9 collapse), so the scroll lands while the sidebar is out of
  sight and the row is there when it comes back. The one exception is the
  closed note list of phone mode (below), which is `display: none`; there
  the open itself reveals the row.

### Where a file is (2026-09-22, shipped)

The user wants the full path on hover, as Sublime shows on a tab. A page
cannot have it: the File System Access API hands over a handle with a name
and no location, on purpose. What is known is shown: a file row and the
status bar state sign (its tooltip; the title until 2026-11-20) carry "On disk: <folder>/<path>" for a file opened from a
folder (the folder's name now leads `file.path`), or the file name for a
picker-opened file; a folder heading says its name and that the full path
is not available to the page. The native disk backend (goose patterns §4)
knows real paths and will replace these. The window title is
"<buffer> (<folder path>) — vrtti", set on the document and, in the shell,
on the native window through the core window API, so the taskbar button
says what is on screen. The icon was redrawn the same day: the four lines
and the caret on a rounded square with a gradient, one SVG source in
`app/icons/icon.svg` for the PWA and the desktop icon set. On 2026-09-23
the user rejected that drawing and picked the caret alone from nine
ideas; the four candidates kept (caret, whirl, whirl on orange, loop)
live in `design/icons/` and `design/icons/build.sh <name>` regenerates
every icon file from one of them.

### Recent (user decision, 2026-09-24, shipped)

**Partly replaced by §28 (2026-11-22).** `Recent` now holds closed local notes
and local file links only, expires after 30 days, and lives in the bottom icon
bar's shared drawer instead of its own stacked `#recent` block. The empty-close
discard rule below stays.

The sidebar stays simple; the only organization change for now is what
Recent does.

- **Pinned above settings.** `#recent` is a block of its own under the
  scroller, next to the settings button, not the last section of the
  lists: the heading is always in the same place, whatever the tabs and
  folders above it take. Expanded, the list scrolls inside the block,
  capped at half the sidebar, so the Open list stays in view.
- **Closed unless opened.** The disclosure starts closed in every window
  and nothing stores the state (the old `vrtti.recentCollapsed` key is
  gone). A click opens it for the window's lifetime.
- **An empty document never reaches Recent.** Empty means a scratch
  buffer with no text (whitespace counts as none), no user title, not
  encrypted. Closing one deletes the record; a synced one that the server
  holds goes as a `deleted` tombstone and is removed once the push lands,
  hidden from Recent meanwhile, and a newer text from another device
  brings it back as that text instead of a conflict copy. The same rule
  runs once at start over every closed record (the rows that piled up
  before the rule existed) and over the tabs of a dissolved workspace
  (the untouched first buffer of a folder window). Nothing sweeps on
  other workspace changes: a buffer another window has persisted but not
  tabbed yet would look closed and empty for a moment.

### Sidebar collapse (agreed 2026-09-02, shipped)

`ui/shell.js` owns one piece of state, "is the sidebar showing", and two
layouts read it. The breakpoint is 700px, the one the settings panel uses.

- Wide: the sidebar stays docked. Collapsed means zero width, and the editor
  takes the space back. The resizer hides with it.
- Narrow: the sidebar is a drawer over the editor, with a scrim behind it.
  A 220px column on a 360px screen leaves no editor, so it must not push.
  The drawer closes itself when a row opens a document, when "+" makes one,
  and before the settings panel opens (the panel is below it in z-order).
- Two hamburger buttons, one look: `#sidebar-toggle` in the sidebar header,
  `#sidebar-open` floating in a 30px strip the editor reserves while it shows.
  The strip is reserved, not overlaid, or the button covers the line numbers.
- Command `sidebar.toggle` (Alt+B) and `sidebar.autoclose`, which is the
  drawer rule above and a no-op on a PC.
- The default is open when wide, closed when narrow. Wide-screen toggles
  persist in `vrtti.sidebarOpen`, and phone mode persists whether the user
  left on the full-screen note list or on a note in `vrtti.phoneListOpen`
  (defaulting to the editor on a fresh install). Narrow desktop drawers do
  not persist and always start closed.
- The CSS defaults match those defaults with no state class present, and a
  short inline script right after `<div id="app">` in `index.html` adds
  `sidebar-open` on `#app` when `html.phone` and `vrtti.phoneListOpen === "1"`,
  so the first paint is already right and the mount causes no flash.
- A collapsed sidebar is `inert`, so Tab cannot reach rows nobody can see.

### Row menu (agreed 2026-09-02, shipped)

Each buffer row carries a "⋯" button, the claude.ai pattern. `ui/menu.js` is
the popup: one menu at a time, rendered into `document.body` at fixed
coordinates, because `#sidebar-scroll` would clip a menu built inside a row.
Escape, an outside click, a scroll, or a resize closes it; arrows walk it.

Items: Rename, "Use first line" on a renamed scratch buffer, "Copy text" (the
whole document to the clipboard, the phone's stand-in for Ctrl+A, Ctrl+C; the
status bar's state sign says "copied" for a moment), Sync, Encrypt,
then Close or Reopen. Sync and Encrypt are listed and **disabled** until
sections 3 and 5 ship. A toggle that says "encrypted" while nothing encrypts
would be the one lie this app cannot afford; an empty menu slot is honest.

Rename is inline, in the row. Enter commits, Escape cancels, blur commits.
The list stops redrawing while a rename runs, or a keystroke in the editor
would delete the input box.

- Scratch buffer: writes `title` (section 7). Empty clears it, and the first
  line takes over again. `titleOf()` prefers `title` over everything.
- File buffer: renames the file on disk with `FileSystemFileHandle.move()`,
  Chromium only. Elsewhere the item is absent, never disabled: a rename that
  cannot touch the disk would leave the sidebar and the file disagreeing.
  The record follows the file (`file.name`, `file.path`, the handle record),
  the language is re-detected from the new extension as "auto", and every
  open folder section re-lists.
- Touch: "⋯" never hides where there is no hover, and the row's "×" hides
  instead. The menu carries Close, and two small targets side by side on a
  phone are two chances to close the wrong buffer.

### Language auto-detection (agreed 2026-09-01)

Paste JSON, see JSON colors; paste markdown, see markdown. Rules:

- File-backed buffers: the file extension decides (md, js/ts, html, css, json,
  cs).
- Scratch buffers: content sniffing, conservative on purpose. Trimmed text
  starting with `{` or `[` that JSON.parse accepts is JSON. Text starting
  with `<!doctype` or `<html` is HTML. C# (added 2026-09-25) is the one
  language found by its words: two of a short list of spellings only C# uses
  (`using System...;`, `foreach (x in y)`, `Task Name(`, `{ get; set; }`,
  `Console.WriteLine`, ...) and, as the guard, most lines must end the way
  code lines end (`;`, a brace, a comma, `=>`). A note *about* C# fails the
  guard and stays Markdown; a note with a fence or a heading is Markdown by
  definition. Everything else stays Markdown, which already colors fenced
  code blocks (` ```csharp ` included; C# runs on the CodeMirror legacy
  stream mode, since it has no Lezer grammar).
- Detection runs when a buffer opens and after a paste. Never per keystroke.
- The result is stored on the record as `lang`, so it sticks across restarts.
  A "set syntax" command can override it by hand later.
- The editor holds the language in a CodeMirror Compartment, so the mode
  switches live without rebuilding the state. `@codemirror/lang-json` joins
  the vendored set.

### Settings panel (agreed 2026-09-01)

The UI stays minimal on both PC and phone. One "settings" button sits pinned
at the bottom of the sidebar. It opens a plain DOM overlay that covers the
editor area (the whole app on narrow screens). Escape or a close button
dismisses it. No modal library, no routing.

- `ui/settings.js` renders the panel from a declarative list of setting items;
  mutations still go through commands, never directly from the panel.
- Planned sections: Editor (spellcheck, emoji), Storage (persistence state),
  Sync (server URL and token, when sync ships), Security (keys, lock),
  Update (build stamp and the update check; since 2026-11-20 the only
  place for them, as the status bar dropped both),
  About (vendored licenses, the Twemoji CC-BY attribution).
- Storage: localStorage per device for now. A `settings` IndexedDB store (and
  later sync for the sharable subset) arrives with the sync phase. The first
  synced settings are the spellcheck rules and "My words" (§29); they live in
  a hidden record, not in either of these stores.
- Buttons that need instant reach (new buffer, save indicator, update) stay
  outside the panel; the panel is for the rest, so chrome stays sparse.

Shape (redesigned 2026-09-25, after the full-width rows read as one wall on
a PC): the panel is the app in small. A sticky rail on the left lists the
sections, with one state word under the ones that have a state (`Section.status`:
storage persistence, the sync state, the lock state, the trash count), and a
click scrolls the document to that section; the current section takes the
sidebar's selection colour. The document column is capped at 600px, so a hint
never runs past about 70 characters and a control stays next to its label.
Headings carry a strong rule, rows a weak one. A key row (`Item.block`: the
device key, the pairing code, the recovery key) puts its value on its own
line in an inset block that one click selects. The rail folds away under a
container query on the panel's own width (a phone, a narrow editor pane), not
on the viewport. The caret orange marks an "on" toggle and focus, nothing else.

### Text size (agreed 2026-09-13, shipped)

Two independent sizes, both device-local, both in the Appearance section of
the settings panel. Browser zoom is the thing they replace, and it cannot do
this: it scales the document and the chrome together.

- **Editor text size**, 9-32 px. Writes `--editor-font-size` on `:root`. The
  CodeMirror theme reads that variable instead of a literal
  (`editor/editor.js`), so a change is one style write. CodeMirror is never
  reconfigured, and the text, the selection and the undo history survive it.
  Twemoji widgets are already sized in `em`, so they follow for free.
- **Interface text size**, 70-200 %. Writes `--ui-scale` on `:root`. Every
  size in `app.css` is `calc(Npx * var(--ui-scale))`, so one number turns the
  whole chrome. Boxes scale with the type they hold (row heights, the sidebar
  width fallback, the drawer, the menu, the tree indent), or a bigger label
  would clip inside a fixed row.
- `app.css` carries a named type scale for this: `--ui-xs/sm/md/base` for
  words, `--ui-icon/icon-lg/plus` for glyphs. px steps, not rem: the editor is
  exactly the thing that must not follow the root em.
- `ui/textsize.js` owns both keys in localStorage and registers
  `view.editorFontSize` and `view.uiScale`. An inline script in the head of
  `index.html` replays the stored values before the first paint, because a
  module script is deferred and the app would otherwise flash at the default
  size. That script is the only other reader of the two keys.
- The phone input floor stays: `max(16px, var(--ui-base))`, so a smaller
  interface scale can never drop a field under the size at which iOS Safari
  zooms the page in.
- No keyboard shortcut. Ctrl and Cmd belong to the browser, and Alt is spent
  on the chords that already exist.

**Note zoom** (agreed and shipped 2026-10-22). Ctrl+wheel over the editor
scales the open note alone, 50-300 % in steps of ten, on top of the editor
text size. `ui/zoom.js` writes `--note-zoom` on `#editor-host`, and the
theme's font size is `calc(var(--editor-font-size) * var(--note-zoom, 1))`,
so a bigger base keeps a zoomed note's ratio and CodeMirror is still never
reconfigured. The factor sits in a Map by note id, in memory only, the way
the editor keeps scroll snapshots: it follows the note across switches, goes
with the note on evict, and a reload starts every note at 100 %. It is not a
setting, so it is in neither localStorage nor the store, and it never syncs.
Commands `view.zoomIn`, `view.zoomOut` and `view.zoomReset`, without chords:
Ctrl+= and Ctrl+- are browser zoom in the PWA, and Ctrl+0 is the sidebar.
The status bar shows the percent while it is not 100, and a click resets it.
The wheel listener is not passive, because preventDefault is what stops the
page zoom, and it ignores a wheel over the settings overlay inside the host.

**Word wrap** (user request, shipped 2026-10-25). View > Word Wrap in the
desktop shell, a check item, on by default. The page has no control for it:
the switch is for a wide screen, and a phone keeps wrap. `ui/wordwrap.js`
owns the device-local key (`vrtti.wordWrap`) and the command `view.wordWrap`,
which takes the new state as its argument and toggles without one. The
editor keeps `EditorView.lineWrapping` in a compartment; the controller's
`setWordWrap` reconfigures the live state and every parked one, so a buffer
switched to later comes up right and the undo history survives, as on a
language change. The shell never owns the setting. A click flips the mark
(muda does that before the event) and sends the mark's state to every window
as the command; each page reports its value back through `set_word_wrap`,
which sets the mark. So the mark follows the page at boot and after each
click, and a disagreement heals on the next report. No chord: Alt+Z is the
convention, but a menu accelerator does not fire on Windows while the
webview has focus (§15), and the key is not worth a second delivery path.

**Edit menu** (user request, shipped 2026-10-25). The text transforms a
desktop wants on a menu, in the shell only: Edit > Line (Move Line Up,
Move Line Down, Duplicate Line, Delete Line, Join Lines), Edit > Convert
Case (Upper, Lower, Title, Swap) and Edit > Sort Lines. On macOS the
predefined Undo to Select All items stay above them. Each item's id is a
page command (`edit.*`, `editor/transform.js`) and goes to the focused
window the way the File chords do; the page runs it on the live view and
focuses the editor. The line moves are CodeMirror's own commands given an
id; join and sort and the case conversions are ours. A bare cursor converts
the word it is in, as in Sublime, and Sort Lines without a selection sorts
the whole note. The keys are in the editor's keymap alone (Sublime's Ctrl+K,
Ctrl+U and Ctrl+K, Ctrl+L, Ctrl+J, and CodeMirror's Alt+Up and the rest),
and the menu items carry no accelerator: a native accelerator fires with
the focus anywhere, so Alt+Up in the search field would move a line of the
note, and muda cannot show a two-stroke chord anyway. Ctrl+L also
deletes the line, on Windows and Linux (user habit from Visual Studio,
2026-10-25); Ctrl+Shift+K, CodeMirror's and Sublime's key, stays.

**Multiple cursors** (user request, shipped 2026-10-25). Sublime's set, in
the editor alone. Ctrl+D adds the next occurrence of the selection (a bare
cursor takes its word first), Alt+F3 selects every occurrence, Ctrl+Shift+L
splits a selection into one per line, Ctrl+Alt+Up and Ctrl+Alt+Down add a
caret on the line above or below, Escape goes back to one, Ctrl+U undoes a
selection step. On a Mac the keys are Sublime's Mac keys (Ctrl+Cmd+G,
Cmd+Shift+L, Ctrl+Shift+Up and Down). Ctrl+click (Cmd on a Mac) adds a
caret and Ctrl+drag adds a range; a column is a drag with the middle button
(Sublime on Windows and Linux) or with Alt held (Sublime on a Mac, and
CodeMirror's own default), and Alt turns the pointer into a crosshair.
`editor/cursors.js` turns the `allowMultipleSelections` facet on and holds
the column filter and the two commands CodeMirror lacks: select all
occurrences (whole words from a bare cursor, the main range's text when
there are several) and split into lines (a selection that ends at the
start of a line leaves that line out, as the line commands do). The keys
sit in editor.js with the other chords. The rest was already there, held
back by the one facet: the view's mouse handler adds a range on Ctrl+click
once it is on, `drawSelection()` paints every caret, Escape's
`simplifySelection` and Ctrl+U's `undoSelection` are in CodeMirror's
keymaps, and the Edit menu's transforms run per range (`changeByRange`).
CodeMirror's Ctrl+Shift+L (select all matches) is filtered out of the
search keymap: Sublime gives the key to the split, and a one-line
selection, which the split leaves alone, would otherwise fall through to
it. Ctrl+K, Ctrl+D stays the reindent and does not become Sublime's "skip
this occurrence". Shift+right drag, Sublime's third column gesture, is out:
the right button opens the context menu on its way down. Two checks wait on
a real device: on Linux the webview may paste the primary selection on a
middle-button release, and on Windows a bare Alt moves focus to the shell's
menu bar, which the click during the hold should cancel. If the middle
button pastes, it leaves the filter and Alt+drag stays.

### New buffer on a phone (user report, 2026-10-09, shipped)

On a phone the sidebar "+" sits behind the drawer, so a new buffer was two
taps. From real-device use: a round "+" floats over the bottom-right corner of
the editor instead, and the sidebar "+" becomes optional.

- `#new-fab` lives inside `#editor-host`, so it clears the status bar on its
  own and the drawer, the scrim and the settings panel all cover it. Shown by
  app.css under the 700px breakpoint only. Grey, not the caret orange.
- It hides while the on-screen keyboard is up. The signal is the visual
  viewport: `innerHeight - visualViewport.height * scale` over 150px means a
  keyboard, and the scale factor keeps a pinch zoom from counting as one. The
  reason is iOS: an absolute element keeps its place in the layout viewport,
  which the keyboard does not shrink, so without this the button would sit
  under the keys or float over the text once the page scrolls to the caret.
  The dismissal is "back", not a timer or a focus check.
- "New-buffer button in the sidebar" (Appearance): a device-local toggle in
  localStorage (`vrtti.sidebarNewButton`), default on, on every platform. Off
  hides `#new-buffer`; Alt+N and the floating button still work.
- `ui/newbutton.js` owns the setting, the command `view.sidebarNewButton`
  and the keyboard rule. No `sidebar.autoclose` on the floating tap: the
  scrim covers the button whenever the drawer is open.

### Markdown marks and tables (user request, 2026-10-09, shipped)

A note is read far more often than it is written, and Markdown read as a
wall of one colour. From real use: lists needed their marks coloured, and a
table did not look like a table. Both fixes live in `editor/markdown.js`
and both are view-only: the bytes of the note never change.

- GitHub flavour. The mode was CommonMark, so tables, task lists and `~~`
  were plain paragraph text. The base is now `markdownLanguage`.
- Marks get a look of their own. The grammar gives every mark the one tag
  `processingInstruction`, so a theme could only paint them all alike.
  `editor.js` colours them the way Sublime's Markdown scopes do
  (sublime-defaults.md 2.6): bullets, quotes, rules and task boxes yellow,
  numbers green, heading hashes orange with level one red, emphasis
  punctuation purple. Heading text stays bold and uncoloured, as in
  Sublime. Tables have no Sublime scope; pipes and the delimiter row take
  the gutter grey.
- Two mechanisms for those marks, and the grammar is the reason. A mark
  whose kind is its own node (`QuoteMark`, `EmphasisMark`, `TableDelimiter`,
  `TaskMarker`) takes a new tag through a `styleTags` prop: a context-free
  rule added later replaces the grammar's. A mark whose kind is its parent
  (`ListMark` under `BulletList` or `OrderedList`, `HeaderMark` under a
  level-one heading) cannot: the rule merge in `@lezer/highlight` 1.2.3
  puts the grammar's context-free rule before any deeper rule, and the
  lookup takes the first match (found 2026-10-09 in the browser check).
  Those get a mark decoration with a class from the same tree walk that
  aligns the tables, and the theme colours the class.
- Tables line up. The font is monospace, so a table is a grid once every
  pipe of a column sits on the same character column. A view plugin walks
  each `Table` node that touches the viewport, measures every cell in
  character cells (code points, a pictograph counts as two for the Twemoji
  square), and places a filler widget before each short cell's closing
  pipe: spaces in a cell, dashes in the delimiter row, and before a trailing
  `:` there so `:---:` keeps its shape. Widgets are text and not CSS width,
  because a dash filler must read as more of the rule. A copy takes the
  document, so the filler never leaves the screen. Rows without outer pipes
  align too; text after a row's last pipe has nothing to align against.
- Not done, on purpose: a rendered grid that replaces the source (the
  Obsidian way). It fights the plain-text idea and is where editors get
  buggy. If a wrapped row on a phone turns out to hurt, the fix is to
  scroll the table rows sideways, not to render them.

### Phone mode (2026-11-19, shipped)

The user holds a phone in one hand, and the thumb reaches neither the
hamburger at the top left nor a 13px row in a 280px drawer. Phone mode
puts every control at the bottom right and makes the list full screen.

- **The mode is the class `phone` on `<html>`.** An inline script in the
  head of `index.html` sets it when `window.vrttiDesktop` is absent and
  `(max-width: 700px) and (pointer: coarse)` matches, and follows the
  query. Nothing else writes it. Every rule of the layout in `app.css`
  starts with `html.phone`, so a PC, a narrow window on a PC and the
  desktop shell are untouched. There is no module and no event for the
  mode: CSS draws it, and code that must behave differently reads the class
  at the moment of use (`phoneMode()` in `ui/shell.js`). Two things CSS
  cannot redraw watch the class for a change (`onPhoneModeChange`, same
  file): `ui/thumb.js` renames the thumb button and puts the round buttons
  away, and `ui/newbutton.js` places the button against the keyboard again.
- **The note list is `#sidebar`.** The same element, the same rows, the
  same commands: rename, the row menu, folders, search, Recent and From
  server are not implemented twice. `#app` is its containing block, so it
  covers the editor pane. Closed, it is `display:
  none`, because the lists redraw on every keystroke and nobody sees them.
- **A row is two lines.** `makeRow` adds a preview and a time to every row
  in every layout; `app.css` shows them in phone mode only, so a turn of
  the phone redraws nothing. The preview comes from `store.loadedText`,
  which never reads a file and never decrypts. Because every note is
  encrypted, the store decodes the notes of Open and Recent in the
  background (`warmPreviews` in `model/docs.js`): at load, after an unlock
  and after each change, one note at a time, and only what is missing.
  Then it sends one "change" and the list draws the previews. A locked
  keyring, a note behind the PIN, an unread file and a From server stub
  show the title alone. The store event
  `lock` removes the previews at once. `model/preview.js` holds the two
  pure functions, with Node tests.
- **The thumb button is `#new-fab`.** In phone mode a tap runs
  `thumb.toggle` instead of `buffer.new` (one click handler, in
  `ui/newbutton.js`). `ui/thumb.js` shows three round buttons on a quarter
  circle: New above, Settings at the left, and between them the button
  that changes between the note and the list. That one reads the class
  `sidebar-open` on `#app`, as its icon in CSS does.
- **The thumb button stays above the keyboard** (user decision,
  2026-11-19). Outside phone mode the round "+" hides while the keyboard is
  up. Here it is the only way to the list, so `ui/newbutton.js` measures
  how much of the editor pane the visual viewport hides and hands it to
  CSS as `--keyboard-inset`. A tap takes the focus off the text, which
  closes the keyboard.
- **The bottom bar has no element.** CSS moves `#search-open` to the
  bottom left of the list, next to the thumb button, and `#search-close`
  to the same place while the search view is open.
- **Sizes.** Touch targets are 44px or more. They follow `--ui-scale` up
  and never down (`--thumb-scale`).
- **Remembered location on cold start.** In phone mode, `ui/shell.js`
  stores whether the note list is open in `vrtti.phoneListOpen`
  (`localStorage`, device-local; defaults to the editor when unset).
  `workspaces.activeId` stays set behind the list so the active row stays
  highlighted and the thumb menu's back arrow still returns to it. A tiny
  inline script right after `<div id="app">` in `index.html` adds
  `sidebar-open` to `#app` before the first paint when `html.phone` and
  `vrtti.phoneListOpen === "1"`, avoiding any flash of the editor. While
  the phone note list covers the editor (`phoneListOpen()` in
  `ui/shell.js`), `editor/editor.js` skips `view.focus()`, `askPin()`, and
  `askUnlock()` (leaving locked placeholders quiet underneath), and
  `main.js` runs `sidebar.focus` after `store.start()` when booting onto
  the list. Row taps, New, and Search hits run `sidebar.autoclose` before
  activating the note so tapping an already-active locked row closes the
  list first and triggers the PIN or unlock prompt.
- **Stacking**, low to high: note list 20, settings panel 25, scrim of the
  round buttons 29, thumb button and round buttons 30, row menu 40. The
  thumb button hides while the settings panel is open. Because the settings
  panel sits above the note list in phone mode, `ui/thumb.js` leaves the
  list open behind it, so closing Settings returns to whichever screen the
  user came from (note or note list) and preserves `vrtti.phoneListOpen`.
- **The date.** Each row shows the time of the last change at the right
  end of its first line (user decision, 2026-11-19): the clock for today,
  the weekday for the six days before, the day and month for older notes
  (`shortTime` in `model/preview.js`). For a row of Recent it is the time
  of the close, because `close` in `model/docs.js` writes `updatedAt`.
- **The order of Open.** Sorted by the time of the last change, oldest
  at the top and newest at the bottom, as in a chat with yourself (user
  decision, 2026-11-19). An edit, a sync that brings a change and a
  reopen from Recent move a note to the bottom. Phone mode only
  (`openOrder` in `ui/sidebar.js`): the tab order in the workspace stays
  as it is, and a PC shows it and changes it by drag. Recent keeps its
  own order, newest at the top.
- **Setting**: "Longer rows in the note list" (`vrtti.listRows` in
  `localStorage`, device-local) adds a second preview line.
- **Swipe to close.** A swipe to the left on a row of Open closes the note
  (`ui/sidebar.js`, next to the drag code; touch only). The rows have
  `touch-action: pan-y`, so the browser keeps the scroll and gives a
  sideways move to the page. The content of the row follows the finger by
  one custom property, and the word "close" shows behind it. The close
  point is a third of the row width (user decision, 2026-11-19); only the
  distance counts. When the finger lifts past it, the content slides off
  and the row folds away (0.2 s each, user report from a real phone: the
  close with no animation was too fast to follow), then `buffer.close`
  runs. A timer of the same two durations starts the close, not the end
  event of an animation, so a dropped animation cannot keep a note open.
  With reduced motion the close runs at once. Rows of Recent and From
  server do not swipe.
- **Back closes a layer or undoes one screen switch.** On Android, Back
  closes the newest of: a row menu, the round buttons, the settings panel,
  or one switch between a note and the note list. Each layer calls
  `watchBack` (`ui/shell.js`) when it opens, which makes a `CloseWatcher`,
  and stops it when it closes in another way. `ui/shell.js` never arms
  `watchBack` at cold start (so Back immediately after launching onto the
  list or onto a note exits the app) and never arms it when Back itself
  made the switch (so `List -> Note -> Back` returns to the list,
  `Note -> List -> Back` returns to the note, and a second Back exits). No
  history entry: with `pushState`, every path that closes a layer must
  remove its entry, and a forgotten one is a Back that does nothing. Phone
  mode only, because a watcher also takes Escape. A browser with no
  `CloseWatcher` (Safari) gets nothing; an iPhone has no Back.
- **No status bar.** Phone mode hides `#statusbar` (user decision,
  2026-11-19): its buttons are too small for a thumb. The Update section of
  the settings panel has the build stamp and the update check, and Sync and
  Editor have the sync and spellcheck states. Editor also has the two
  spellcheck languages of the open note, in phone mode only. The notices of the save slot
  ("copied", "encrypt failed") show in `#notice`, a small box above the
  thumb button: `ui/statusbar.js` writes each notice to both places, and
  `app.css` shows the box in phone mode only.
- **Known limit.** On Android a swipe that starts at the screen edge is the
  system's Back, and the page cannot change that. Such a swipe on a row
  closes the note list, not the note.

## 10. Twemoji plan (agreed 2026-09-01)

Goal: render color emoji (Twemoji SVGs) in the editor instead of platform
glyphs, fully offline, no CDN.

- Assets: the full SVG set from the maintained jdecked/twemoji fork, pinned
  version, vendored under `vendor/twemoji/svg/`. CC-BY 4.0; attribution goes
  in VENDOR.md. Fetched via registry.npmjs.org or GitHub tarball, whichever
  the sandbox network allows.
- Rendering: a CodeMirror ViewPlugin with MatchDecorator. Emoji sequences
  become replace decorations with an `<img>` widget pointing at the vendored
  SVG. Own matcher built on Unicode property escapes (Extended_Pictographic,
  ZWJ sequences, skin tones, flags, keycaps). Filename mapping follows the
  twemoji rule: hyphen-joined lowercase hex codepoints, `fe0f` stripped when
  the sequence has no ZWJ.
- Fallback: on img error (missing or not-yet-cached asset), the widget swaps
  to the plain text glyph. The document text itself is never modified.
- Service worker: the ~3,700 SVGs are NOT precached. `sw.js` gains a
  cache-on-first-use path for `vendor/twemoji/`; seen emojis work offline.
- Always on for now; a toggle command can come later.

## 11. Harper spellcheck plan (agreed 2026-09-01)

Goal: offline English spelling and grammar checking with quick fixes,
better than Sublime's. Czech comes later via Hunspell (section 8 item 4).

- Engine: Harper via its WASM build, vendored from npm (`harper.js`, or the
  lower-level `harper-wasm` if the wrapper assumes a bundler). WASM loads
  from an explicit vendored URL, native ESM only. The WASM binary IS
  precached, spellcheck must work offline.
- Editor integration: vendor `@codemirror/lint`, pinned compatible with the
  in-tree CodeMirror versions. A `linter()` source maps Harper lints to
  diagnostics: spelling as "warning" with a dotted underline, style hints as
  "info". Harper suggestions become diagnostic actions (one-click fixes).
- Offsets: verify Harper span semantics against CodeMirror UTF-16 offsets
  with an astral-plane test (emoji before a misspelling). Convert if needed.
- Lazy: the engine loads on first lint (dynamic import), not at startup.
- Toggle: command `spell.toggle`, persisted per device, default on, plus a
  small statusbar indicator button. Runs on the main thread with a lint
  debounce; a worker only if typing measurably lags.
- Custom dictionary ("add word"): shipped 2026-11-24 as "My words", with the
  rule switches and their sync. See §29.

### Czech via Hunspell, per paragraph (agreed 2026-09-08, shipped)

- Engine: Hunspell compiled to wasm (`hunspell-wasm`, vendored, main
  thread) with the `dictionary-cs` word list. Lazy: the dictionary loads on
  the first Czech paragraph, so an English-only user never fetches it.
- Language detection is natural-language detection, separate from the
  syntax detection of §9 and living in `editor/textlang.js`. Unit: the
  paragraph (a blank-line separated block), because notes mix languages. The
  signals, strongest first: letters that exist in Czech and not in English
  (count double), function words of either language (words common to both,
  like "a", "to", "on", "my", count for nobody), and word-initial consonant
  clusters English never uses ("ml-", "zv-", "kt-") for Czech typed without
  diacritics. A paragraph with no signal inherits the document's verdict; a
  document with none is English. Nothing is stored: detection runs inside
  the lint pass, which is already debounced.
- Routing: Harper lints the document with the Czech paragraphs blanked to
  spaces (same length, same line breaks, so offsets need no mapping and
  Harper keeps its context). Hunspell gets the Czech paragraphs tokenized in
  the app, with inline code, URLs, emails, link targets, HTML tags, acronyms
  and digit-glued tokens skipped. Fenced code blocks reach neither engine.
- Suggestions are the expensive call (up to 55 ms a word), so they are cached
  per word and computed under a 60 ms budget per pass; the rest fill in idle
  time and the pass re-runs. A pasted page of Czech never freezes the editor.
- One toggle for both languages (`spell.toggle`, the settings row), per
  device. The routing and the one statusbar label of this section were
  replaced on 2026-11-20; see the next section. A custom dictionary is later
  work.

### Czech and English in one note (2026-11-20, shipped)

Plan, review and measurements: `.work/mixed-spellcheck/` (not in Git).

- The rule (`editor/mixed.js`): a word gets a mark only when each active
  language rejects it. The cost, accepted: a typo that is a word of the other
  language passes (measured: 0.6 % of Czech one-letter typos are English
  words, 1.2 % the other way).
- Active languages are per note: `spellOff` in the record, a list of the
  languages that are off. It travels in the sync meta and is the one meta
  field that is not "absent means absent": every build that knows it always
  sends it, and `applyMeta` keeps the local value when a push has none, so
  an older build can not switch a note's languages back on. The editor reads
  it through the `noteSpellOff` facet, by the id captured for each state. A
  change emits the store event `spell`, which re-runs the lint.
- Routing stays per paragraph, for speed: the detection's English
  paragraphs go to Harper as text (grammar hints included); every other
  paragraph is tokenized, and each word is asked of Hunspell and of Harper's
  `isLikelyEnglish` (0.04 ms a word, cached). Harper never lints a Czech
  paragraph as text: on 2,000 Czech words it built 1,450 spelling lints with
  suggestions in 1.7 s, in one block of the main thread.
- Czech without diacritics (`editor/diacritics.js`): a word both reject and
  that has twins (the same letters plus Czech diacritics) gets a blue mark
  whose fixes are the twins. The twin search tries the diacritic variants
  with Hunspell, without the ones Czech never writes (ď ť ň before e/i, ě
  after other letters than b p v f m d t n, ů first), and gives up past
  1,024 variants: 98 % of words found, the slowest word 20 ms, 0.75 s for a
  fresh note of 2,000 words in idle slices. The twins share the Hunspell
  cache (20,000 entries) and its budget. A worker for Hunspell is the next
  step if a phone stutters.
- A checker that is still loading means no marks yet; one that failed counts
  as off.
- Phone: a tap on a marked word shows its fixes in a box below it (a
  CodeMirror tooltip that never takes the focus, so the keyboard stays). All
  tooltips get their space from `visualViewport`.
- Commands (`editor/adddiacritics.js`): "Add diacritics (local)" changes
  each word with a blue mark and exactly one twin; "Add diacritics (vllm)"
  also asks the user's model through the sync server, one paragraph per
  request, 16 at a time. The client keeps a model change only when the
  answer (NFC) has the same length, each changed character only gains a
  diacritic, the word is Czech, and, outside a Czech paragraph, the word
  had a blue mark. In a Czech paragraph a word Harper takes as English
  ("az", "tim") is protected only when the device setting "Model may fix
  English-looking words in Czech paragraphs" is off (default on). Both
  work on the selection or the whole note, end in one undo step, and change
  nothing when the note changed while the model worked.

## 12. Decision log

Decided (2026-09-01):

- IndexedDB is the working store everywhere; disk and server are mirrors.
- One shared sync namespace, no per-device buckets. LWW plus append-only history.
- Real age format via typage. Per-device X25519 identities, passphrase-protected.
- Master recovery identity, offline, default recipient on everything.
- Recipient presets first ("all devices", "this device only"); per-device later.
- Plaintext labels on encrypted docs: accepted metadata leak.
- Manual lock only, no auto-lock timeout.
- Crypto codec ships before sync goes live.
- Primary phone is iPhone; Android must work too. iOS Safari sets the PWA baseline.
- Server auth: single static bearer token over HTTPS.
- Sync is optional; the app is fully functional with no server configured.
- Sync is per document, as a server target (decided 2026-09-02, replaces
  "scratch-only sync first"). Default off on desktop, on for phones.
  Folder and device switches set the flag in bulk; folder sync is a later phase.
- Sidebar collapse: one state, two layouts (docked and drawer), 700px
  breakpoint. The stored preference is a wide-screen one; a phone always
  starts on the editor (decided 2026-09-02).
- Row menu on every buffer row. Sync and encryption appear there disabled
  until their engines ship, rather than as flags nothing acts on
  (decided 2026-09-02).
- Rename writes `title` for a scratch buffer and moves the real file for a
  file-backed one. Where the browser cannot move a file, the app offers no
  rename at all (decided 2026-09-02).
- Tombstones have two kinds, delete and detach.
- JSDoc types with `// @ts-check`, no TypeScript files, no build step.
- Sidebar future (section 9): section-based sidebar, fractional `order` rank,
  `starred` flag, age grouping derived at render time, never stored.
- Twemoji per section 10: vendored SVGs, CM widget decorations,
  runtime-cached (not precached), text fallback on missing asset.
- Harper per section 11: vendored WASM (precached), @codemirror/lint
  integration with quick fixes, lazy load, default on with toggle.
- Settings: one bottom-of-sidebar button opens an overlay panel over the
  editor (section 9). Declarative items, commands do the mutations.

- Step 3 build plan (2026-09-02, section 13): the age vendor tree uses
  rewritten relative imports, no import map, because workers ignore import
  maps and unlock must run in a worker. The device list is a hidden synced
  record of kind `keyring`, merged by union, never forked. Conflict copies
  never sync by themselves. `.age` files from disk are read in both age
  encodings and written back armored. Encrypting a file-backed doc, folder
  sync, and device removal are later phases.
- Shipped 2026-09-02: units 1 to 4 of section 13 are on main. Review
  decisions on the way: the plaintext label of an encrypted doc is asked for
  at encrypt time (prefilled with the first line, may be empty), never
  derived, because it is stored unencrypted on the server; a LockedError
  while the keyring is unlocked is the courier case and never re-prompts;
  a remote tombstone never removes a record without a sync target; a freshly
  attached record (rev 0) ignores tombstones; one device id for keyring and
  sync (model/device.js).

- Text size (2026-09-13, §9): two device-local settings, one for the editor
  document and one for the interface, rather than one number or browser zoom.
  Both are CSS custom properties on `:root`; the chrome multiplies a single
  `--ui-scale` and the editor theme reads `--editor-font-size`. Never synced:
  a phone and a desktop monitor want different numbers.

- Czech spellcheck (2026-09-08, §11): Hunspell in wasm next to Harper,
  language decided per paragraph by `editor/textlang.js`, never stored;
  Harper sees the document with Czech paragraphs blanked, so offsets are
  shared; one toggle for both languages; the Czech dictionary loads lazily.

- Workspaces (2026-09-21, §14): every window is a workspace with its own
  ordered tabs, active buffer, and folders. One buffer and one folder live
  in exactly one workspace; opening a doc elsewhere focuses the owning
  window. Closing a secondary window dissolves its workspace to Recent;
  quitting keeps all workspaces, and the wrapper restores them. The
  workspace store never syncs. Window identity is the URL (`?ws=`).
  Membership in `tabs` replaces the `closed` flag (v4 migration).
  Prerequisite fixes ship with it: sync leader via `navigator.locks`,
  `BroadcastChannel` updates, `versionchange` handling.

- Desktop shell, unit 1 (2026-09-21, §15): the Tauri scaffold with the three
  chords as native menu accelerators, forwarded to the page as DOM events.
  Ctrl+S saves to file: flush both debounces, or open the picker for a
  buffer that has no file. The page never imports Tauri. Bundle identifier
  `io.github.urza.vrtti`, fixed. Builds come from CI, unsigned, at the
  `desktop-latest` prerelease.

Open: none.
- Encrypting a file-backed doc renames it on disk, `.age` appended and
  never substituted, rename before write on the way in and write before
  rename on the way out, so the disk never holds age bytes under a plain
  name (2026-09-24, §19). Both directions need a handle that can rename.

- One body per note (2026-09-25, §23): a record with `file` keeps its body
  in the file and nowhere else; every other record keeps it in `content`.
  The IndexedDB row is the index on every device. One persist stage writes
  the body to its storage; every file write checks the file's `mtime`
  first; a failed write holds the text in the row as `file.unwritten`; a
  read failure is a placeholder, never an empty document. "Unlink file" is
  the inverse of "Save to disk". IndexedDB v5 strips the old copies.

- Open with vrtti (2026-09-26, §24): a drop on a window, a second launch
  with arguments, a cold start with arguments and macOS's `Opened` all
  reach one `open_paths`; Rust registers the root, the page opens it as a
  picker result. The Open With menus on all three platforms now, the
  default associations later, on the user's word.

- Main never holds a folder (2026-09-29, §14.5): in the shell a folder
  asked for in main opens a window of its own, main sheds any folder it
  lists at launch, and a secondary window's title ends in "vrtti session".
  From the user's report of a relaunch that brought back the wrong
  windows: the folder sat in main and the notes in a secondary, and
  nothing showed which was which.

- New buffer on a phone (2026-10-09, §9): a floating "+" over the editor
  under the drawer breakpoint, hidden while the keyboard is up (visual
  viewport rule), and the sidebar "+" behind a device-local toggle. From
  real-device use: two taps for the app's main action was one too many.

- Markdown marks and tables (2026-10-09, §9): GitHub flavour on, every
  mark its own tag with Sublime's colours, and tables aligned on screen by
  filler widgets before short cells' pipes. View-only, the note's bytes
  never change. No rendered grid, on purpose.
- Spaces (2026-10-10, §25): a synced note lives in one named space, a
  column on the server and `sync.space` on the record; one token stays,
  and each device subscribes per space with one of three modes (Not
  here, From server, Open as tab), one cursor per space. From server
  lists titles as stubs in a sidebar block and fetches on click. From
  the user's dev VM, which showed every phone note; multiple tokens
  refused, encryption plus "never pair the VM" is the trust boundary.

- Copy in the user's words (2026-10-22, §9 settings panel): the panel,
  the dialogs, the row menu, History and the editor placeholders say
  note, sync / stop syncing, your devices, space, and never doc, buffer,
  attach, keyring, bearer, flag, CryptoKey or a section number. One
  table (`SYNC_LABEL`) gives the sync state its words in Settings. (Since
  2026-11-20 the status bar shows one sign for save and sync of the open
  note instead: ✓, … or the problem in words; `ui/statustext.js`.) The row menu names the direction ("Sync to
  personal", "Stop syncing", "Decrypt") instead of a checked item, and
  the mode names are Open as tabs, Titles only, Nothing. From the user's
  review: the hints described the implementation, not what to expect.
  Three gaps closed on the way: a refused space name says why under the
  row, Encrypt, Decrypt, a failed unlock or approval and a lost From
  server fetch report in the status bar, and a device that joins an
  existing set of devices gets a dialog that says so and names the next
  step. Decrypting a synced note asks once, because the readable text
  goes to the server.
- Cursors belong to a server (2026-10-22, §13.6): `sync.cursorsUrl`
  records the URL the cursors were advanced against. On another URL a
  pull starts at 0 and forgets the old positions only after that server
  answered, so a mistyped URL put back never rewinds. Before, a changed
  server kept the old positions and could miss notes already on it.
- A push round goes on past one refused note (2026-10-22, §13.6): a
  note the server refuses (too large, a server bug on one row) is logged
  and the round continues; the first error is rethrown at the end for the
  status. A wrong token or no network stops the round at once, since
  every record would fail alike.
- The device list is claims, and trust needs a pin or a signature
  (2026-11-11, §26): a review found that §21 trusted a root by its device
  id alone, so the server, or anyone with the token, could put its own
  recipient under this device's id or a confirmed device's id and every
  "all devices" note was re-wrapped to it. Trust is now per entry; this
  device's own entry comes from its stored keys; a confirmed device is
  pinned with both keys; the merge is a union of whole entries; the
  pairing code and the fingerprint cover the recipient too, and the
  fingerprint is sixteen characters.
- Phone mode (2026-11-19, §9): on a narrow touch screen the drawer is a
  full-screen note list with a preview per row, and the round "+" is a
  thumb button that opens New, List and Settings. The user's request: the
  app must work with one thumb. This reverses "New buffer on a phone"
  (2026-10-09) on purpose: a new note is two taps again, and the user
  chose that for a list within reach.
- Phone mode, stage 2 (2026-11-19, §9): a swipe to the left closes a note
  from the list, and Back on Android closes the top layer through
  `CloseWatcher`. The first plan used a history entry for Back; a review
  showed that each close path must then clean it up, and the browser has
  an interface for the job.


## 13. Step 3 build plan: crypto and sync (2026-09-02)

This section turns sections 3, 5, and 7 into build units. Each unit is one
agent brief, one review, one Playwright gate, one push. Units 1 and 3 have no
shared files and run in parallel. Units 2 and 4 wait for the sidebar work
(collapse and row menu) because they touch the same files.

### 13.1 Vendoring typage (unit 1)

Import maps apply to the window only. A dedicated worker ignores them, and
the unlock step must run in a worker (section 5, prototype findings). So the
age family is vendored with its bare specifiers rewritten to relative paths
at vendor time, and the import map gets no entries for it.

- New script `app/tools/vendor_age.py`, a port of `crypto-proto/vendor.sh`
  with the same pins (age-encryption 0.3.1, @noble/hashes 2.0.1,
  @noble/curves 2.0.1, @noble/ciphers 2.4.0, @noble/post-quantum 0.5.4,
  @scure/base 2.4.0) and the same flat-tree reason in a comment.
- Output under `app/vendor/<package>/`, same layout as the other vendored
  packages: `app/vendor/@noble/hashes/sha2.js`, `app/vendor/@scure/base/index.js`,
  `app/vendor/age-encryption/index.js` (typage's `dist/` flattened).
- Rewrite rule, applied to every `import`/`export ... from` in the tree:
  `@noble/hashes/sha2.js` becomes the relative path from the importing file
  to `app/vendor/@noble/hashes/sha2.js`. An extensionless subpath such as
  `@noble/hashes/sha2` gets `.js`. A package root (`@scure/base`,
  `age-encryption`) maps to that package's `index.js`. After the rewrite no
  bare specifier may remain in the tree; the script asserts it.
- `app/tools/check_imports.py` already resolves relative imports and must
  pass. `gen_sw.py` precaches everything under `app/vendor/` by default, so
  all 67 files land in the precache with no edit.
- Pins go into `versions.json` (merged, not overwritten) and `VENDOR.md`
  (BSD-3-Clause for typage, MIT for noble and scure).

### 13.2 Crypto modules (unit 1)

Ports of `crypto-proto/js/age.js`, `codec.js`, `keyring.js` with these changes:

- `app/js/crypto/age.js` imports `../../vendor/age-encryption/index.js` by
  relative path. It is the only file that names typage.
- `app/js/crypto/unlock.worker.js`, a module worker with two jobs:
  `wrap { identity, passphrase, workFactor }` returns armored ciphertext, and
  `unwrap { wrapped, passphrase }` returns the identity string. The caller
  creates a fresh worker per job and terminates it when the job ends, so the
  passphrase and the identity string die with the worker. If `Worker` is
  missing or fails, the same functions run on the main thread.
- `app/js/crypto/keyring.js` stores `StoredKeyring` in the IndexedDB
  `settings` store under key `keyring`. Peer devices come from the keyring
  record (13.3), not from localStorage. `recipientsFor(preset)` resolves
  `this-device` to own + recovery and `all-devices` to every device in the
  keyring record + recovery. Unlock imports the identity as a non-extractable
  CryptoKey where WebCrypto has X25519 (Chrome and Safari 17+ do), else keeps
  the string.
- `app/js/model/codec.js`: `encode(text, enc, keyring)` and
  `decode(content, enc, keyring)`. `enc` carries the preset only; the codec
  resolves recipients through the keyring at encrypt time. `LockedError` is
  the one signal for "locked" and for "this device is not a recipient".
- IndexedDB v3 migration: new store `settings` (`keyPath: "key"`, records
  `{ key, value }`) with `getSetting`, `putSetting`, `deleteSetting`. Typedefs
  gain `enc`, `sync`, `title`, and the `keyring` kind (section 7).
- Commands: `crypto.setup`, `crypto.unlock`, `crypto.lock`. Settings panel
  gains the Security section: state row, device name, device key, recovery
  key, setup/unlock/lock actions. `ui/dialog.js` provides the passphrase
  prompt, the one-time recovery key display with a copy button and an
  "I wrote it down" confirmation, and a preset chooser. Native `<dialog>`,
  no library.
- Setup on a device that already sees a keyring record (pulled by sync) reuses
  its recovery recipients and adds itself. Setup with no keyring record
  generates the recovery identity. Two devices set up before sync therefore
  hold two recovery recipients; the merge keeps both, and every recipient
  set includes all of them. Either paper key restores everything.

### 13.3 Keyring record

The device list is one hidden buffer record, `id: "keyring"`,
`kind: "keyring"`, JSON content:

```
{ v: 1, devices: [{ id, name, recipient, addedAt }], recovery: [recipient] }
```

It syncs like any other record once sync is configured and the keyring is set
up. It is the only record with a merge rule: on a pull conflict the store
unions devices and recovery recipients instead of forking, and re-pushes when
the union differs from the incoming version. Without sync the record is local
and holds one device. The sidebar, Recent, and search filter it out by kind.

### 13.4 Codec in the store (unit 2)

- The record keeps ciphertext. The store holds decoded text for unlocked
  encrypted docs in an in-memory map, cleared on lock. `updateContent`
  compares against that map for encrypted docs.
- Encoding happens in the persist step (the 300 ms debounce), not per
  keystroke. `sync.dirty` is set in the same step, after the codec, never in
  `updateContent`, so a push always reads the ciphertext that matches.
- `store.textOf(id)` returns a string for plaintext docs and a Promise for
  encrypted ones. The editor shows a locked placeholder state while decoding
  and dispatches `crypto.unlock` on `LockedError`. After unlock the store
  emits `unlock`; the editor re-activates the current doc.
- `crypto.lock` clears the plaintext map and emits `lock`; the editor drops
  the cached states of encrypted docs and shows the placeholder for the
  active one.
- Commands `doc.encrypt` (preset chooser, requires unlock, asks for the
  plaintext label prefilled with the first line, sets `enc`, re-encodes, sets
  `sync.purge` when synced) and `doc.decrypt` (keeps the label). This round they apply to scratch docs only.
  Encrypting a file-backed doc (rename to `.age` on disk) is a later unit
  (done: §19, 2026-09-24).
- `.age` files opened from disk: `readFile` gains a bytes path. Armored text
  stays as is; binary age gets armored into the record. The doc gets
  `enc: { v: 1, preset: "all-devices" }` and decodes on open. Writes go back
  armored. The age CLI reads both encodings, so nothing is lost.
- Sidebar rows of encrypted docs show a lock mark and the `title`.

### 13.5 Server (unit 3)

`server/Vrtti.Server`, ASP.NET Core minimal API on .NET 10, raw
`Microsoft.Data.Sqlite`, no EF. `server/Vrtti.Server.Tests` with xunit and
`WebApplicationFactory`. `server/Dockerfile`, `server/README.md`.

Config by environment: `VRTTI_TOKEN` (required), `VRTTI_DB` (default
`./data/vrtti.db`), `VRTTI_ORIGINS` (comma list, default
`https://urza.github.io`). HTTPS is the reverse proxy's job.

Schema, WAL mode:

```
revisions(seq INTEGER PRIMARY KEY AUTOINCREMENT, doc_id TEXT NOT NULL,
          rev INTEGER NOT NULL, kind TEXT NOT NULL, content TEXT, meta TEXT,
          device_id TEXT NOT NULL, client_time INTEGER NOT NULL,
          server_time INTEGER NOT NULL, UNIQUE(doc_id, rev))
index revisions_doc(doc_id, seq)
```

Endpoints under `/api`, bearer token on all but health and version, constant-time compare,
CORS allows the configured origins with the Authorization header:

- `GET /health` -> `{ ok: true }`.
- `GET /version` -> `{ build }`, the UTC minute of the build as `yyyyMMddHHmm`,
  stamped by the project file. It tells whether the running server is the one
  just built. Git is not available in the Docker build, so no commit hash.
- `GET /changes?since=<seq>&limit=<n, max 500>` -> `{ changes, next, more }`.
  Returns the newest revision per doc among rows with `seq > since`, ordered
  by seq. `next` is the largest seq returned. Paging by `next` is correct
  because a doc whose newest row is beyond the page is still beyond `next`.
- `POST /docs/{id}/revisions` body
  `{ baseRev, kind, content, meta, deviceId, clientTime }` -> 201
  `{ rev, seq }`. When `baseRev` is a number and differs from the current rev,
  409 with `{ current }`. `baseRev: null` means "attach without a claim" and
  always appends. One `BEGIN IMMEDIATE` transaction per push.
- `GET /docs/{id}` -> current revision, 404 when unknown.
- `GET /docs/{id}/revisions` -> metadata list, newest first, no content.
- `GET /docs/{id}/revisions/{rev}` -> one full revision.
- `DELETE /docs/{id}/revisions?below=<rev>` -> `{ purged }`.

Purge only removes rows with lower seq than the newest, so no cursor moves
backward. Body limit 10 MB. `meta` is stored as JSON text and returned as a
JSON object.

### 13.6 Sync client (unit 4)

`app/js/sync/client.js`, inert until `sync.config` `{ url, token }` exists in
the settings store. `sync.deviceId` is minted once. `sync.cursor` is the seq.

- `syncNow()` is single-flight: pull, then push. A request during a run
  queues one more run.
- Triggers: after `store.start()`, `visibilitychange` to visible, `online`,
  a 60 s timer, and a 2 s debounce after any store `change` that leaves a
  dirty synced record.
- Pull applies each change through `store.applyRemote(change)`:
  - `rev <= sync.rev`: skip (own echo).
  - local dirty: `forkConflict` first, then adopt. Conflict copies never get
    a sync target by themselves.
  - local record without `sync` (detached earlier): re-attach; fork the local
    copy when its content differs from the incoming one.
  - no local record: create a scratch record from the change, open, synced.
  - `deleted`: fork when dirty, then delete locally. `detached`: drop `sync`.
  - kind `keyring`: union merge (13.3).
  - Adopting sets content, meta, `sync = { rev, dirty: false }`, `updatedAt`,
    emits `replace` when the doc is live and `change` always, and triggers the
    disk write-behind for file-backed docs.
- Push walks records with `sync.dirty`. Body `baseRev: sync.rev` (null on
  first attach). 201 sets `rev` and clears `dirty`; a tombstone push then
  drops `sync`. 409 feeds `current` into `applyRemote`. After a push of a
  record with `purge`, call the purge endpoint with `below: rev` and clear it.
- age wraps a fresh file key per save, so ciphertext differs on every push
  even when the text did not change. No "skip if unchanged" by bytes, ever.
- Status events `{ state: 'off' | 'idle' | 'syncing' | 'error' | 'offline',
  message, lastSyncAt }` drive the statusbar state sign, together with the
  open note's own `sync.dirty` and `rev`; click runs `sync.now`.
- Commands: `doc.sync.on` (`doc.sync.off`, which pushed a `detached`
  tombstone, is removed since 2026-11-27),
  `sync.now`, `sync.all` (attach every open doc), `doc.history`.
- Settings Sync section: server URL and token as text rows (the panel gains a
  `text` item kind, password style for the token), status row, "Test
  connection", "New docs sync by default" (unset means the platform default:
  on when `(pointer: coarse)` matches and the File System Access API is
  absent), "Sync all current docs", "Sync now".
- New docs get `sync` at creation when the default is on.
- History: `doc.history` opens a dialog listing revisions (time, device, size,
  kind); "open as copy" creates a scratch buffer from that revision, decoded
  through the codec when encrypted.
- The service worker must not touch cross-origin requests; verify in unit 4.

## 14. Workspaces: the multi-window model (agreed 2026-09-21)

The desktop wrapper (desktop-wrapper.md) brings real multi-window. Each
window must carry its own context, like a Sublime Text window: its own tabs,
its own active buffer, its own opened folders, and later its own
search-in-files scope. The context object is called a **workspace**. The
model lives in the app, not in the wrapper, because every window shares one
IndexedDB origin.

Workspace record, in a new object store:

```
{ id, tabs: [bufferId...], activeId, folderIds: [...], createdAt }
```

The record buys three things beyond multi-window:

- `tabs` is a real ordered list. Today "open" order is `createdAt` and
  cannot change.
- `activeId` replaces the global localStorage key `vrtti.activeBuffer`,
  which today is one pointer for the whole origin.
- Folders become workspace property. Search in files then has a natural
  scope: the workspace tabs plus its folders.

### Rules

- **One buffer lives in exactly one workspace.** Opening a doc that is open
  in another workspace focuses that window instead. This keeps the write
  pipeline single-writer: only the owning window runs the IndexedDB and
  disk debounces for a buffer. Most of the multi-instance danger (section
  "Coordination" below) disappears with this one rule.
- A folder also lives in exactly one workspace. In the shell, never in
  main: a folder asked for in main opens a window of its own (§14.5).
- The buffer pool stays global. Recent shows the closed buffers of all
  workspaces. Membership in a workspace `tabs` list is the single truth for
  "open"; the `closed` flag on the buffer record is dropped.
- Closing a secondary window dissolves its workspace: the tabs go to
  Recent, the record is deleted. Nothing is lost and nothing prompts.
  Quitting the app is different: all workspace records stay, and the
  wrapper reopens one window per workspace at the next launch.
- The main workspace is never dissolved. It is the window the taskbar icon
  opens, and it holds the scratch buffers, as the single window does today.
- Workspace records never sync. This follows the existing per-device rule
  by omission (`closed`, `file`, `sync.*`), and folder paths are
  machine-specific anyway.
- A doc that arrives from sync opens in the main workspace, as today.

### Window identity

The page reads `?ws=<id>` at boot. No parameter means the main workspace.
The wrapper opens each window at its workspace URL. This is the goose
pattern (desktop-wrapper-goose-patterns.md, sections 2 and 10): window
identity is the URL, and per-window state needs no IPC round-trip.

A plain browser tab with `?ws=` is a window too. The whole model builds and
tests in the browser, with Playwright driving two tabs, before any Tauri
work. Without the wrapper, only the main workspace opens by itself; the
others wait for their windows.

### Coordination (prerequisite, absent today)

Two views on the origin corrupt each other today: whole-record puts from
stale in-memory Maps, a conflict-copy storm from doubled disk debounces,
and two sync clients clobbering one cursor. The workspace unit must ship
these fixes with the model:

- The ownership rule above gives every buffer one writer.
- Exactly one window runs the sync client, elected with `navigator.locks`.
  When that window closes, another takes the lock and continues.
- Windows announce record and workspace changes on a `BroadcastChannel`.
  Each window patches its in-memory Map from the message instead of
  re-reading the store. Keyring, settings, and Recent changes travel the
  same channel.
- `openDb` gets `versionchange` and `onblocked` handlers, so a schema
  upgrade survives open windows (today the connection is cached forever).

### Migration (IndexedDB v4)

- Create the `workspaces` store and one main workspace.
- Buffers with `closed: false` become the main workspace `tabs`, ordered by
  `createdAt`. The `closed` field is removed from buffer records.
- `vrtti.activeBuffer` from localStorage seeds the main `activeId`, then
  the key is deleted.
- Existing directory handles attach to the main workspace `folderIds`.

### Naming

The model and the command ids say workspace: `workspace.new`,
`workspace.close`. The native menu says "New Window", because the OS object
is a window. The label is cheap to change; the command ids are not.

### The workflow this serves (user, 2026-09-22)

The main window is the notes scratchpad: buffers that rarely touch disk
and must come back after every restart, which the store gives them. A
second window is a work session on one folder (a documentation tree, for
example): opened with the folder button, files edited and added and saved
to disk there, searched there, and closed with Ctrl+Shift+W when the work
is done. Closing dissolves the workspace: its tabs go to Recent, and a
folder no other workspace lists loses its handle, so folder windows can
come and go without piling up handles. Search in files, below, is the one
piece of that workflow still missing.

### Search in files (planned in §16)

Scope: the workspace tabs plus its folders. On Chromium the folder files
are readable through the stored FSA handles. On macOS and Linux it waits
for the wrapper's native disk backend (desktop-wrapper-goose-patterns.md,
section 4). It is not part of the workspace build unit.

### 14.1 Schema and store (unit 1: one window, new model)

Ships alone and changes nothing visible. Every later unit builds on it.
Shipped 2026-09-21; the gate ran 47 checks across migration, fresh install,
single-window regressions, a second `?ws=` tab, sync arrivals and folders.
One rule was added on the way: a window that writes another workspace's
record (a synced doc landing in main from a `?ws=` window) re-reads that
record from IndexedDB first, because its Map copy can be stale.

- **IndexedDB v4.** New store `workspaces`, keyPath `id`. The upgrade
  handler gets `oldVersion` branches for the first time: under 4, it reads
  every buffer on the upgrade transaction, builds the main workspace
  (`id: "main"`, `tabs` = buffers with `closed !== true` and a document
  kind, ordered by `createdAt`, `folderIds` = every directory handle,
  `activeId` = `localStorage["vrtti.activeBuffer"]` when it is in `tabs`),
  rewrites each buffer without `closed`, and deletes the localStorage key.
  `openDb` gets `db.onversionchange` (close, drop the cached promise, fire a
  `vrtti:db-versionchange` window event that main.js answers with a reload,
  because a newer build in another window owns the schema now) and
  `req.onblocked` (log and wait: the other windows close on versionchange).
- **`model/workspace.js`**, `createWorkspaces({ id })`. Reads `?ws=` at
  boot in main.js; no parameter means `"main"`. Holds every workspace
  record in a Map (all windows load all records; unit 14.2 keeps them
  patched). API: `id`, `current()`, `all()`, `ownerOf(bufferId)`,
  `setTabs(tabs)`, `setActive(id)`, `addFolder(id)`, `removeFolder(id)`,
  `create()`, `dissolve(id)`, `load()`, `events`. A missing record for a
  `?ws=` id is created empty, so a stale link still opens a window. Every
  write goes through one `save(record)` that puts and (14.2) posts.
- **docs.js.** `createDocStore` takes `workspaces`. `openBuffers()` is the
  current workspace's `tabs`, in tab order; `closedBuffers()` is every
  document in no workspace, newest `updatedAt` first. `create` appends to
  `tabs` and activates; `close` removes from `tabs` and activates the
  neighbour; `reopen` appends; `activate` writes `workspace.activeId`.
  `createFromFile` and `applyRemote` use the same three. `newBufferRecord`
  loses `closed`; the keyring record never enters `tabs`. `start()` takes
  the active buffer from the workspace record.
- **folders.js.** `createFolderStore({ workspaces })`. `openFolders()`
  filters the handle store by the workspace's `folderIds`; `openFolder`
  adds the id, `closeFolder` removes it and deletes the handle only when
  no other workspace lists it.
- **Gate.** A seeded v3 database (open, closed and keyring records, a
  directory handle, the localStorage key) migrates to the expected main
  record; the single-window suite stays green; a `?ws=<new>` tab boots
  with one fresh scratch buffer and a separate Open list.

### 14.2 Windows talk (unit 2: two tabs in a browser)

Shipped 2026-09-21; the gate drove two pages through 34 checks (live Recent,
reopen and focus, content and rename relay, folder handle relay, settings
relay, delete eviction, sync lock handover, close-versus-reload grace, the
new-window button and chord) plus the 47 of unit 14.1. The sync lock from
14.3 ships here already: only the lock holder runs the schedule.

- **`model/channel.js`.** One `BroadcastChannel("vrtti")`, a random
  `windowId`, `post(type, payload)` and `on(type, handler)`. Messages:
  `buffer` (a record after a local put), `buffer-deleted`, `workspace`,
  `workspace-deleted`, `handle` (added or removed), `setting` (key),
  `focus` (workspace id), `window-closed` (workspace id). Units 14.3 and
  14.4 add theirs. A window patches its Maps from the payload and emits
  `change`, so the UI re-renders without a store read.
- **Ownership at the edges.** A window writes only its own workspace
  record and the buffers in its `tabs`. Buffers in Recent belong to nobody
  and any window may write them. `buffer.activate`, `buffer.reopen` and
  the file dedupe in `createFromFile` ask `ownerOf`: another workspace
  means post `focus` (and, in the shell, unit 14.4 brings the window up);
  no owner means take it. If two windows take the same Recent buffer at
  once, main keeps it, and between two secondary workspaces the smaller id
  keeps it: both windows run the rule on the other's record and must reach
  the same answer, and a timestamp rule failed that (each window bumps its
  own record twice while the other's message is in flight).
- **Commands.** `workspace.new` creates a record and opens its window: in
  a browser `window.open(url + "?ws=" + id, "vrtti-ws-" + id)` from the
  user gesture, in the shell through the bridge (14.4). `workspace.close`
  closes this window. `workspace.dissolve(id)` moves the tabs to Recent and
  deletes the record; main is never dissolved. Browser chord
  `Alt+Shift+KeyN`, which needs `Shift` in the chord grammar of
  `ui/shortcuts.js`. The sidebar gets a "new window" button next to the
  file buttons, visible on every platform.
- **Browser close.** `pagehide` posts `window-closed`. The main window
  waits five seconds, then dissolves the workspace unless
  `navigator.locks.query()` shows its `ws:<id>` lock held again, which is
  a reload. Every window holds `ws:<id>` for its lifetime. The shell skips
  this path; there the shell decides (14.4).
- **Gate.** Two pages in one Playwright context: a buffer created in A is
  absent from B; closed in A, it appears in B's Recent; reopened in B, it
  leaves A's Recent; a rename in B of a Recent buffer shows in A without a
  reload; a folder opened in A is not in B; closing B's tab dissolves its
  workspace into Recent after the grace; a reload of B keeps it.

### 14.3 One sync client (unit 3)

Shipped 2026-09-21; the gate ran 32 checks against an in-memory mock of the
sync API: leader and mirror, a non-leader's edit pushed with the owner
keeping the books, a routed change landing in the owner's editor in under
ten milliseconds, fork on dirty in the owner, an unknown doc routed to
main and its delete, the two-second ack timeout fallback, unlock and lock
travelling to a third window, the duplicated-tab redirect, and the lock
handover when the leader closes.

- **Leader.** `navigator.locks.request("vrtti:sync", () => hold)`. The
  holder runs the client as today; the others only `load()` the config and
  show a relayed status. When the leader window closes, the next request
  in line gets the lock and starts. Non-leaders post `sync-request` for
  "sync now" and `setting` after configure; the leader reloads its config
  on `setting`.
- **Routing keeps one writer.** The leader pulls. A change for a buffer in
  its own `tabs` or in Recent applies locally through `applyRemote`, as
  today. A change for a buffer owned by another live window travels as
  `remote-change` to that window, which runs its own `applyRemote`
  (the fork-on-dirty rule then sees the real in-memory text). An unknown
  doc goes to main the same way; when main is not live, the leader creates
  it and edits main's record, which is allowed because no window holds it.
  Pushes read the leader's Map, which the owners keep current with their
  `buffer` messages. After a push of a buffer it does not own, the leader
  posts `pushed` `{ id, rev, sentUpdatedAt }` and the owner runs
  `afterPush`, whose `sentUpdatedAt` guard already protects a newer edit.
  The cursor stays one settings row, written by the leader only.
- **Two rules the build added.** The leader waits two seconds for the
  owner's `remote-applied`; a window that is frozen or gone answers nothing,
  and the leader then applies the change itself, which the owner takes as
  an external replace when it wakes (the 14.2 path stays as the fallback).
  And a duplicated tab would be a second window of one workspace, so a
  window that finds its `ws:<id>` lock already held at boot creates a fresh
  empty workspace and redirects itself to it before anything loads.
- **Unlock travels.** A window that unlocks the keyring posts `unlock`
  with the identity; a window that boots posts `who-is-unlocked` and takes
  the first answer. `CryptoKey` objects clone across same-origin contexts,
  so no secret is re-derived and no passphrase is asked twice.
- **Gate.** Two pages against the existing sync test surface: only one
  page's client runs; a dirty edit in the non-leader page reaches the
  server; a remote change for the non-leader's buffer lands in its editor;
  closing the leader page moves the lock and the schedule to the other.

### 14.4 The shell opens windows (unit 4)

Built 2026-09-21. The first Windows run froze both windows: a window
created inside a synchronous Tauri command deadlocks on Windows, which
tauri documents on its window builders. The two page commands are async
since 2026-09-22, and the real shell then passed the whole unit on Linux
under Xvfb (spike log in §15). Additions to the plan, the first from need
and the rest from the goose lifecycle patterns the first build had skipped
(desktop-wrapper-goose-patterns.md §1 and §2):

- A native "Close Window" item on `CmdOrCtrl+Shift+W`, because a page
  cannot close a window it did not open, and closing through the shell is
  what dissolves. It closes only a window that reports focus, never a
  guessed one. On Windows the accelerator never fires while the webview
  has focus (§15), which the user found: the chord did nothing and a
  leftover window could not be closed by keyboard. So the bridge's
  keydown fallback takes Ctrl+Shift+W too and asks the shell through a
  third command, `close_workspace`; the close still goes through the
  shell, so it still dissolves.
- Single instance on every platform through the plugin: a second launch
  hands off and exits; two processes on one WebView2 profile would not
  even open a webview.
- Window state by label through the plugin, so each workspace window
  remembers its bounds and the outer-versus-inner size trap stays with the
  plugin.
- The ready handshake: the shell queues a forwarded command per window
  until the page's bridge calls `page_ready`, and a page load starting
  again resets it. A chord during boot, or a dissolve sent to a main that
  is still loading, is no longer lost. An older page never calls it (the
  service worker or the CDN edge can serve one after a deploy), so eight
  seconds after a page load finishes the window counts as ready anyway;
  the harness found the shell deaf on the old page before that fallback.
- Window state is saved on every close request and on exit request, not
  only on the plugin's own exit event: closing the last window on Linux
  exited without that event and lost the bounds.
- macOS keeps running with no window and reopens main from the dock; the
  last window closing is not a quit there, Cmd+Q is.
- Windows other than in `setup` open from the async runtime, never from
  an event handler.
- A dissolved window writes nothing back. The dying window used to hear
  its own deletion, find itself with no tabs, create a scratch buffer by
  the "a window always has a buffer" rule, and write the record back with
  that tab, so the window returned at every launch (the user's report on
  2026-09-22). Now the workspace store refuses its own writes once
  dissolved, the doc store does no repair work in that state, and at
  launch main dissolves any leftover workspace that has no folders and
  nothing but blank scratch buffers.

- **Labels.** `main` for the main workspace, `ws-<id>` for the others. The
  window factory takes the workspace id and appends `?ws=`.
- **Page to shell.** The bridge (`ui/desktop.js`) calls two Tauri commands
  through `window.__TAURI__.core.invoke`, granted to the Pages origin in
  the capability: `open_workspace(id)` and `focus_workspace(id)`. That is
  the second and third IPC after the clipboard; the page still imports
  nothing from Tauri.
- **Launch.** The shell opens only main. Main's page, once loaded, moves
  any folder it lists into a workspace of its own (§14.5), then asks for
  a window for every workspace whose `ws:<id>` lock nobody holds. Quit
  therefore restores every window, and a plain browser does the same thing
  with nothing, which is the rule of section 14.
- **Close.** On `CloseRequested` of a non-main window while another window
  exists, the shell runs `workspace.dissolve` in a surviving window (main
  first). The last window closing is a quit: nothing dissolves. The menu
  gets "New Window" on `CmdOrCtrl+Shift+N`; the bridge's keydown fallback
  learns Shift.
- **Gate.** Rust compiles for Linux and Windows here; the user runs it on
  Windows: New Window opens a second workspace, a buffer closed in one
  appears in the other's Recent, closing the second window dissolves it,
  quitting and relaunching restores both.

### 14.5 Main never holds a folder (2026-09-29)

The user's report: a scratchpad window and a folder window, both closed,
a relaunch that brought back only the folder window with the notes in
Recent, and later relaunches that brought back two windows. Every run
matched one state: the folder was listed by the main workspace and the
notes lived in a secondary one. Nothing on screen told the two apart.
The rules above then did what they say. Closing the notes window
dissolved it, closing the folder window kept it (main is never
dissolved), and whichever window closed last survived as the quit's
leftover. From the user's side the outcome looked random.

The model stays. The trap is that main could become a folder window
without anyone noticing, and the fix closes it by construction, in the
shell only:

- **A folder never lives in main.** `folders.addFolder` in main, whether
  from the folder button, a dropped directory or a launch argument (§24),
  puts the handle in the store, creates a workspace that lists it, and
  asks the shell for its window. A folder that a secondary workspace
  already lists brings that window forward instead (`open_workspace`
  focuses an existing window). A secondary window takes a folder as
  before. A browser tab keeps folders in main: without the shell there
  is no window to open them in.
- **Main sheds its folders at launch.** Before main reopens the other
  workspaces (§14.4), `moveFoldersOut` moves any folder main lists into
  a new workspace, and the reopen loop opens its window like any other's.
  This is the migration for records from before the rule, and a standing
  invariant after it. The new record is saved before main is stripped: a
  crash between the two lists the folder twice, never nowhere.
- **A secondary window says so in its title.** "<buffer> - vrtti session"
  against main's "<buffer> - vrtti", in the shell and in a browser tab
  alike. A folder window is already told by its file paths; a "New
  Window" holding notes was not, and closing it sends those notes to
  Recent.

The user's state after the report: the notes sit in a secondary window
and main lists the folder. The first launch moves the folder to a window
of its own. The notes come home by hand, once: close their window
(Ctrl+Shift+W), then open them from Recent in main.

Unchanged and deliberate: the last window closing is a quit, and a quit
keeps every workspace. Close main first, work on in the folder window,
close it last, and both come back at the next launch. Sublime and VS
Code restore the windows open at quit the same way, and it only affects
a window the user kept open on purpose.

Gate: Playwright against a fake shell (`window.vrttiDesktop` set, a
stubbed `__TAURI__.core.invoke`): a folder picked in main creates a
workspace listing it and asks for its window, and main lists nothing; a
folder picked in a `?ws=` tab lists there as before; a main record
seeded with a folder sheds it at launch and the reopen asks for that
window; the secondary title carries the marker. Real shell: the user's
Windows run.

## 15. Desktop shell, unit 1: the scaffold and the three chords (2026-09-21)

The Tauri shell from desktop-wrapper-tauri-vs-wails.md §11 exists in
`src-tauri/`. It is the spike vehicle of §8 there, built so the user can run
the spike on a real desktop. Nothing of the editor moved into it.

What the unit contains:

- **The shell.** One window factory (`open_main_window`), one app menu with
  File > New, Save, Close on `CmdOrCtrl+N/S/W`, and one forwarder: a menu id
  becomes `webview.eval` of a `vrtti:command` DOM event. The window loads
  `https://urza.github.io/editor/`, so push-to-main still updates the desktop
  app. The web inspector stays enabled for the spike. On macOS the menu also
  carries the application and Edit submenus, because WKWebView has no
  Cmd+C/V/X/A without them.
- **The Debug menu** (`src-tauri/src/debug.rs`): Reload, Force update,
  Diagnostics, Open inspector. Added after the first run on Windows, where
  the shell showed the build from before the deploy and the update check
  said "up to date": the GitHub Pages edge caches every file for ten
  minutes, and a page served from the service worker cannot tell. Force
  update drops the service worker and its caches and reloads with a query
  string. Diagnostics shows page build, server build with the edge age,
  service worker state, cache names and the persistence answer. "Copy
  spike report to clipboard" adds the chord delivery log that a recorder,
  injected with the marker, keeps since launch: each menu event and each
  Ctrl+N/S/W keydown with whether the page handled it. That log answers
  spike steps 2 and 3 without the inspector. The clipboard write is the
  first Tauri IPC granted to the Pages origin (`remote.urls` in the
  capability); the page code itself still never imports Tauri.
- **The marker.** An initialization script sets `window.vrttiDesktop`
  before any page script. `model/capabilities.js` reads it into `isDesktop`.
- **The page bridge**, `ui/desktop.js`. It listens for `vrtti:command` and,
  as a fallback, for the same three chords on keydown. The first delivery
  runs the command; a repeat within 50 ms is dropped, because a platform may
  deliver a chord both ways. Every delivery logs its path to the console,
  which is spike steps 2 and 3 in one build.
- **`buffer.save`** and `store.saveNow(id)`. Ctrl+S flushes both debounces.
  A buffer without a disk file opens the picker where the platform has one,
  and elsewhere lands in IndexedDB and reports "saved".
- **CI.** `.github/workflows/desktop.yml` builds Windows, Linux and a
  universal macOS bundle on every push that touches `src-tauri/`, and
  uploads them to the `desktop-latest` prerelease under fixed file names.

Decided with this unit:

- The page never imports Tauri. The shell talks to the page through DOM
  events, and the page has no way to call the shell yet. The Tauri IPC comes
  with the disk backend, when the page needs to call native code, and it will
  be granted to the Pages origin through a capability with `remote.urls`.
- The bundle identifier is `io.github.urza.vrtti`. It names the app's data
  directory on every OS and never changes.
- The Edit submenu exists on macOS only. On Windows and Linux the webview
  owns the edit chords, and a menu copy would take them from CodeMirror.
- Tauri does not expose the WebView2 switch for browser accelerator keys, so
  on Windows they stay on. The page cancels Ctrl+S on keydown, which is what
  stops WebView2's own "save page" dialog. F5 and Ctrl+P remain the webview's.

The spike protocol, per OS (the order of §8 in the comparison doc):

1. Launch the binary. Open the inspector (Ctrl+Shift+I, on macOS
   Cmd+Option+I) and keep the console visible.
2. Press Ctrl+N, Ctrl+S, Ctrl+W. Each press must do the Sublime thing and
   log one `[vrtti desktop]` line. The line says `via menu` or `via keydown`;
   a second line marked `duplicate, dropped` is fine and is the answer to
   "does this platform deliver both".
3. Quit, disconnect the network, relaunch. The page must come up from the
   service worker cache.
4. In the console: `navigator.storage.persist()` must resolve to `true`.
5. Open a real file through the sidebar. Windows should work. macOS and
   Linux should fail, and that failure sizes the disk backend.
6. Type for ten minutes on Linux and watch for lost focus or a frozen caret.

Spike log:

- **Windows, 2026-09-21** (WebView2, Edge 153). All three chords work and
  arrive as keydown only: the native menu accelerator does not fire while
  the webview has focus, so the bridge's keydown fallback is the real path
  on Windows and its `preventDefault` holds (our save dialog opened, not
  WebView2's "save page"). Menu items work by mouse. `storage.persist()`
  is true. The File System Access API exists in WebView2, so real files
  work without a native backend. The offline start works: the page comes up
  from the service worker cache. A stored file handle survives a restart,
  but its permission does not: the row shows the reconnect marker and one
  click restores it. Chrome keeps that permission, WebView2 does not. That
  gap belongs to the disk backend unit, either through the native backend
  shared with macOS and Linux or through WebView2's
  `CreateWebFileSystemDirectoryHandle` (desktop-wrapper.md). The Windows
  spike is complete and passed.

- **Linux, 2026-09-22** (WebKitGTK 2.52, run in the sandbox under Xvfb
  through tauri-driver and WebKitWebDriver, real X key events via xdotool).
  The mirror image of Windows: every chord arrives as a `menu event` from
  the GTK accelerator and never reaches the page as a keydown, so the
  bridge's fallback is dead code there. Ctrl+S flushes and the status bar
  says "saved"; WebKitGTK has no save picker, as expected, and no File
  System Access API at all. New Window, the live Recent between windows,
  Close Window dissolving into Recent, and the restore of both windows
  after a quit all passed on the real process. The harness is repeatable
  (see the shell test notes in the session scratchpad; packages xvfb,
  webkitgtk-webdriver, dbus-x11, xdotool, plus `cargo install
  tauri-driver`). Still open on Linux: the ten-minute typing check for
  focus and caret faults, which needs a human.

After the spike: workspaces (§14) as the next unit, then the disk backend
(desktop-wrapper-goose-patterns.md §4).

## 16. Search in files (agreed 2026-09-22)

The one piece of the folder workflow (§14, "The workflow this serves")
still missing. Sublime's Ctrl+Shift+F, reduced to what a notes and
documentation tool needs: plain text, one workspace, results in the
sidebar, a click lands on the line.

Shipped 2026-09-22. The gate ran 17 checks on Chromium with the stub handle
layer (chord, Escape, grouping and counts over tabs and a seeded tree, the
skips, the reconnect note, the case toggle, tab and folder hits with the
selection set, the `?ws=` scope, the 390px drawer, the 1000-hit cap, a
cancelled scan) plus 10 harness self-checks. Three rules came out of the
review: `open()` runs a new `sidebar.show` command first, because a collapsed
sidebar or a closed drawer is inert and focus() into it does nothing; a tab
hit goes through `buffer.reopen`, never `buffer.activate`, because the rows
are a snapshot and the tab may be closed by the time it is clicked; a file
that fails to read (deleted since the listing) is skipped alone, not with its
whole folder.

### Rules

- **Scope is the workspace**: its tabs, then every file under its folders,
  in that order. Another workspace's tabs and folders are invisible, which
  §14 promised when folders became workspace property.
- **Plain text, case-insensitive by default.** Text in quotes matches
  case (changed 2026-11-20; it was an "Aa" toggle). The closing quote is
  optional, so a search as you type matches case from the first letter.
  No
  regular expressions and no replace in this unit; both are cheap to add
  later and expensive to get wrong now.
- **The search runs as the user types**, 250 ms after the last keystroke
  (changed 2026-11-20; it was Enter only). Enter runs it at once. The
  folders are disk reads through the File System Access API, so the pause
  lets a word finish before a scan starts, and every new run cancels the
  running scan. An emptied field clears the list.
- **Locked documents stay out** (§5: search and spellcheck only see
  unlocked docs). An encrypted buffer is searched only while the store is
  unlocked. A LockedError on the way is the courier case: skip the
  document silently, never prompt.
- **A file that is an open tab is searched as the tab**, never twice: the
  tab holds the unsaved text, the disk holds the old one. The match key is
  the `file.path` string the sidebar builds, `<folder name>/<path>`.
- **Folder files are read on demand and filtered by content, not by
  name**: skip dot-directories (`.git`, `.obsidian`), skip `*.age` by name
  (§5, never attempt a decode), skip a file over 2 MB by `file.size`
  before reading, skip a file with a NUL byte in its first kilobyte (a
  binary). An extension list would be wrong for someone's notes; the NUL
  test is what grep does.
- **The folder listing cache is the truth**: `folders.entries()` without
  `force`, so search sees the tree the sidebar shows and never rebuilds
  it. A folder that needs the reconnect click lists nothing; the results
  say so per folder and offer the click. They never report zero hits for
  it.
- **Results are a snapshot.** Edits after the search do not move the rows;
  a stale line number lands nearby. The list is capped at 1000 hits and
  the summary says when the cap cut it.
- **Open at line goes through the commands** (`buffer.activate`,
  `folder.openFile`), never the store, so the one-workspace rule of §14
  holds: a hit whose buffer another window owns focuses that window.

### Where it lives

- The sidebar switches to a search view; the lists come back on Escape or
  the close button. The sidebar is the app's list column and is resizable,
  and under 700px it is the drawer, so a phone gets the same view and the
  drawer closes when a hit opens (`sidebar.autoclose`), as the rows do
  today.
- `ui/search.js`, `mountSearch({ store, folders, workspaces, editor })`
  returns `{ open, close, isOpen }`. It owns `#search-view` inside
  `#sidebar-scroll` and toggles the class `searching` on `#sidebar`;
  `app.css` hides the list sections under that class. `ui/sidebar.js`
  does not know the view exists.
- Command `search.inFiles`, chord `Ctrl+Shift+KeyF`. Open is idempotent:
  open and focus the field, never toggle. In the shell the chord can
  arrive twice, as a menu event on Linux and macOS and as a keydown on
  Windows (§15), and a toggle would open and close.
- `ui/shortcuts.js` learns `Ctrl+` chords. Today it returns on every
  Ctrl/Meta keydown, because the browser owns most of them. A chord
  declared with `Ctrl+` is matched; every other Ctrl chord still passes
  through. Ctrl+Shift+F is unbound in Chrome, Edge and Firefox. Meta
  stands in for Ctrl on macOS.
- The shell gets "Find in Files…" on `CmdOrCtrl+Shift+F`: one tuple in
  the `CHORDS` table of `src-tauri/src/lib.rs`, forwarded like the rest.
  The bridge's keydown fallback in `ui/desktop.js` stays out of it. It
  ignores codes outside its tables, and the page's own chord does the
  work on Windows.
- A "search" button in `#open-actions`, visible everywhere, for touch.
- The editor grows `reveal(id, { line, col, len })` on the controller
  that `mountEditor` returns; main.js finally keeps that return value. It
  selects the match and scrolls it to the centre once the view holds the
  state of that buffer. An encrypted buffer's state arrives after the
  decode, so the reveal waits for it instead of selecting inside the
  locked placeholder.

### View

Query field with the × that closes the view inside it (on a phone, the ×
is a bar at the bottom of the list), a status line, then the list: one
heading per file (the buffer title or the folder path), one row per
matching line with the line number and the trimmed line, the first match
wrapped in `<mark>`. The heading and the field stay at the top while the
list scrolls (not on a phone). A click on a file heading opens the file. A
file shows its first 20 hits, then a "… N more" row that shows the rest.
Groups append as each file finishes, so a slow folder shows its first hits
early. The status line ends with "N hits in M files", plus "match case"
for a quoted query, "K locked documents skipped", and one "needs
reconnect" line per such folder. Escape in the field closes
the view and returns focus to the editor.

### Gate

Playwright on Chromium with the stand-in handle layer (§14.1 gate notes).
The chord opens the view with focus in the field; Escape closes it and
the editor has focus. Two buffers with hits group and count correctly;
the case toggle changes the count. A hit click activates the buffer and
the editor's active line is the hit. A seeded folder tree with a nested
directory, a dot-directory, an `.age` file, a NUL-byte file and a 3 MB
file yields only the text hits, with folder paths; a click opens the file
as a tab at the line; a file already open as a tab is listed once, as the
tab. A locked encrypted buffer is skipped with the note. A folder without
permission shows the reconnect note. A `?ws=` tab sees only its own tabs
and folders. Under 700px the button opens the view in the drawer and a
hit closes the drawer. No console errors.

## 17. Native disk backend (agreed 2026-09-22)

Files and folders in the desktop shell go through Rust instead of the
browser's File System Access API. WebKit on macOS and Linux has no such
API at all (§15 spike log), and WebView2 on Windows forgets a stored
handle's permission at every restart, so every folder window opens with a
reconnect click. The research this unit applies: desktop-wrapper.md
("Disk files are the real work item"), desktop-wrapper-tauri-vs-wails.md
§4.4, and desktop-wrapper-goose-patterns.md §3 (the contract), §4 (the
three file implementations), §6 (config dir, env override, temp plus
rename), §8 (check the webview label on every command) and §9 (Windows
path traps).

Units 17.1 and 17.2 built 2026-09-22. The Rust side has ten cargo tests
(the path table, a symlink out of the root, the atomic write keeping
content and mode and leaving no temp file, a taken name on rename, the
roots round trip, a stale root, prune). The page gate ran 19 checks in
Chromium against a faked shell (pick, tree, open, the debounce reaching
`disk_write`, clean and dirty external changes, rename surviving a
reload, no reconnect row after a reload, prune with the live ids, a
cancelled picker, a file root, search over a native folder, `.age`
bytes, save-as through `disk_pick_save`, the plain browser build, two
tabs) plus the search-in-files gate. Two things came out of the review:
in the shell a reconnect is always a fresh pick, because the reconnect
row has exactly two causes there (a WebView2 handle from before the
backend, or a native root whose folder or file moved), and a native
handle whose command answers `notFound` gets that row, since its
permission always reads granted. The picker wait uses the plugin's
callback API with a one-slot channel, not `blocking_*`: the plugin runs
the dialog through `run_on_main_thread` and drops a refused dispatch
silently, which would leave a blocking call waiting forever; "no answer"
is folded into the cancel case instead.

Unit 17.3 ran 2026-09-22 on the real shell on Linux (WebKitGTK under
Xvfb, tauri-driver, the deployed page at cb9a257, hermetic XDG dirs,
`VRTTI_TEST_PICK` and `VRTTI_CONFIG_DIR` set): the folder button lists
the tree with the real path in the heading, a file opens, the debounce
puts the edit on disk with no temp file left, Ctrl+S is harmless, an
external overwrite reloads the clean buffer without a conflict copy,
search in files finds the hit and skips `.git` and `.age`, a quit and a
relaunch bring the folder back with no reconnect click, and a rename
moves the file. Ten of ten, no Rust or page fault in the log. Left: the
user's Windows run, and macOS when a Mac is at hand.

### Decisions

- **One backend for all three systems in the shell.** Windows takes the
  native path too, not `CreateWebFileSystemDirectoryHandle`: one code path
  to test, real paths on every platform, and no permission clicks anywhere.
  The browser PWA keeps the File System Access API unchanged.
- **The page keeps talking to handles.** Every store and UI module calls
  twelve methods on handle objects (`values`, `getDirectoryHandle`,
  `getFile` with `text`/`arrayBuffer`/`size`/`lastModified`,
  `createWritable` with `write`/`close`, `queryPermission`,
  `requestPermission`, `isSameEntry`, `move`, plus `name` and `kind`), all
  behind `storage/fsa.js`. The native backend is a class per handle kind
  with exactly that surface over Tauri IPC, in `storage/native.js`.
  `folders.js`, `docs.js`, `sidebar.js` and `search.js` do not change
  their handle code. This was the gate's stub handle layer (§16), made
  production.
- **A native handle is plain data with methods on the prototype:**
  `{ native: true, kind, name, root, rootPath, path }`. IndexedDB and the
  BroadcastChannel structured-clone it into that descriptor by themselves;
  the two read boundaries (`idb.js` handle reads, the `handle` channel
  message in `folders.js`) pass values through one `reviveHandle()` that
  turns a descriptor back into a live adapter. In a browser a real FSA
  handle passes through untouched; in the shell it leaves as a stand-in
  (see "Mixed handles" below).
- **Roots live on the Rust side.** The page never sends a path it did not
  get from Rust: a root is a folder or file the user picked, registered
  under an id in `roots.json` in the app config dir, written with the
  temp-plus-rename pattern and a pid suffix (goose §6). Every command
  names a root id and a relative path. Restart needs no click because
  the grant is the root record itself. The page prunes roots it no
  longer references once at boot (`disk_prune`), and Rust keeps any root
  younger than a minute, so a pick in flight in another window survives.
- **Paths are confined, medium weight** (goose §4: the openat walk is
  for attacker-picked paths; ours are user-picked). A relative path is
  validated without touching the disk (segments split on `/`; `.`, `..`,
  empty, NUL, and a backslash inside a segment are rejected), joined under
  the root, then the target's parent is canonicalized and must start with
  the root's canonical path, which catches a symlink pointing out.
  Canonical is compared to canonical, so Windows `\\?\` prefixes match.
- **Writes are atomic** (goose §4): a temp file `.<name>.tmp-<pid>-<n>`
  in the destination directory, write, `sync_all`, rename over the
  canonical target. An existing file keeps its permissions on Unix. A
  symlinked target is replaced through its one-hop resolution, so the
  user's symlink survives.
- **Errors are data** (goose §3): a command fails with
  `{ code, message, path }`, codes `unknownRoot`, `outsideRoot`,
  `notFound`, `permission`, `exists`, `io`. The adapter maps `notFound`
  to a `NotFoundError` DOMException and `permission` to
  `NotAllowedError`, because `folders.js` and `search.js` branch on those
  names today. A cancelled picker throws `AbortError`, which `main.js`
  reads as "user cancelled".
- **Every command checks provenance** (goose §8): the webview label is
  `main` or `ws-*`, on top of the capability's origin rule.
- **Mixed handles are allowed in the Windows shell.** Records made before
  this unit hold real WebView2 handles and keep working with the click.
  Their reconnect row in the shell runs the native picker instead of
  `requestPermission`, and the picked root replaces the handle under the
  same record id, so the workspace and the buffers that point at it stay
  intact. `isSameEntry` across the two families is `false` without a
  call, through one `sameEntry(a, b)` helper in `fsa.js`.
- **The shell never calls a real WebView2 handle.** `reviveHandle()` hands
  out a stand-in for it (`OldBrowserHandle` in `native.js`): permission
  `"prompt"`, and `NotAllowedError` for every disk call, which is what a
  restored handle should answer. The row gets its reconnect marker, and
  the click above replaces the record. The reason is an incident of
  2026-11-25 (shell 26.11.3, WebView2 158): `queryPermission()` and
  `getFile()` on one such handle never settled, both stores await
  `queryPermission()` in `load()`, and the app started with no list, no
  editor and no error while every note was intact in IndexedDB. A stored
  record keeps its real handle until the reconnect writes the picked one.
- **No file watching.** The mtime poll on focus and every 30 s stays
  (§2); `getFile()` on a native handle is one stat, so the poll is cheap.
  Directory trees still refresh on focus through the listing cache.
- **Test hooks from day one** (goose §6): `VRTTI_CONFIG_DIR` relocates
  `roots.json`, and `VRTTI_TEST_PICK=<path>` makes every picker return
  that path without a dialog. Both are read once at startup and are
  documented as test-only.
- **The page still imports nothing from Tauri.** `native.js` reads
  `window.__TAURI__.core.invoke` the way `ui/desktop.js` does. The
  dialog plugin is used from Rust only, so the capability grants the
  page nothing but our own `disk_*` commands.

### The contract

Rust commands, all `async`, camelCase payloads by `serde(rename_all)`:

```
disk_pick_folder()                 -> Root | null
disk_pick_file()                   -> Root | null
disk_pick_save(suggestedName)      -> Root | null       (file may not exist yet)
disk_list(root, path)              -> [{ name, kind }]  (kind: "file" | "directory"; other types skipped)
disk_stat(root, path)              -> { size, mtime }   (mtime in ms)
disk_read(root, path)              -> { text }          (UTF-8, lossy like File.text())
disk_read_bytes(root, path)        -> raw bytes         (tauri::ipc::Response)
disk_write(root, path, text)       -> { mtime }         (atomic, creates the file)
disk_rename(root, path, newName)   -> { path, name }    (same directory; `exists` when taken)
disk_reveal(root, path)            -> nothing           (the file manager shows the file; 2026-11-27)
disk_prune(keep: [rootId])         -> dropped count

Root = { id, kind: "file" | "directory", name, path }   (path absolute, for display)
```

A file root (from `disk_pick_file` or `disk_pick_save`) allows only
`path: ""` operations on itself. A folder picked twice returns the same
root id, so `isSameEntry` on two picks is a field comparison.

JS: `storage/native.js` exports `pickFolder()`, `pickFile()`,
`pickSave(suggestedName)`, `reviveHandle(value)`, `isNativeHandle(value)`,
`pruneRoots(keepIds)`. The adapters: `NativeDirectoryHandle` (`values()`
lists through `disk_list` and yields child adapters; `getDirectoryHandle`
is pure, no IPC, existence is checked at listing time) and
`NativeFileHandle` (`getFile()` is one `disk_stat` and returns an object
whose `text()` and `arrayBuffer()` read on demand, so search's 2 MB
guard still runs before a read; `createWritable()` collects the string
and commits on `close()` through `disk_write`; `move(newName)` renames
and updates `name` and `path` in place, and the caller re-puts the handle
record). `capabilities.js` gains `hasDisk = isDesktop ||
hasFileSystemAccess`; every gate that today reads `hasFileSystemAccess`
for "can this device see disk" reads `hasDisk`. `fsa.js` picker wrappers
branch on `isDesktop` first, because WebView2 has both. A folder heading
and the "On disk" hover show the real path for a native handle.

### 17.1 Rust (unit 1)

`src-tauri/src/disk.rs`: the roots store (load at setup, `Mutex` in
managed state, `roots.json` with `{ version: 1, roots: [...] }`), path
validation and confinement, the atomic write, the ten commands, the
provenance check, `tauri-plugin-dialog` for the three pickers (Rust API
only), `fs-err` so every error names its path. `build.rs` lists the
commands, `capabilities/default.json` allows them. Before the first
build, grep the vendored plugin for its documented traps (a blocking
picker on the main thread, the `FilePath` type) and apply them. Cargo
tests: path validation table, symlink escape in a temp dir, atomic write
keeps content and permissions and leaves no temp file, rename refuses a
taken name, roots round-trip through `VRTTI_CONFIG_DIR`.

### 17.2 Page (unit 2)

`storage/native.js`, the two revive boundaries, the `fsa.js` picker
branch and `sameEntry`, `hasDisk`, the reconnect-to-native migration in
both stores, the prune call at boot in the shell, the real path in the
sidebar heading. Gate: Playwright in Chromium with a faked shell
(`window.vrttiDesktop` plus a mock `__TAURI__.core.invoke` that serves
the contract from an in-memory tree with mtimes), which also proves the
Windows precedence since headless Chromium has the browser API too. The
run: pick a folder, the tree lists, open a file, edit, the debounce
reaches `disk_write` with the text, an mtime bump on disk reloads a clean
buffer on focus and forks a dirty one, rename through the row menu,
search in files over the native folder, close the folder, reload the
page and the folder is back with no reconnect row, prune runs with the
right ids, `.age` bytes read through `disk_read_bytes`, a cancelled
picker logs nothing, and the plain browser suite of §14 stays green with
the shell absent.

### 17.3 Real shell

Linux under Xvfb through tauri-driver (§15 spike log recipe) with
`VRTTI_TEST_PICK` and `VRTTI_CONFIG_DIR` set: folder button, tree,
edit, the text on disk after the debounce, rename, quit and relaunch
with the folder back and no click. The user's Windows run passed on
2026-09-22 ("all looks good"). macOS when a Mac is at hand.

## 18. Shell auto-update (agreed 2026-09-22)

A push to main builds the shell for the three systems and replaces the
files on the `desktop-latest` release (desktop.yml), but nothing told an
installed shell about it; the user was running a hand-copied exe. The
updater plugin closes that loop. The research this applies:
desktop-wrapper-tauri-vs-wails.md §4.6 (the updater plugin wants a
signing key pair and a manifest, GitHub Releases hosts both) and
desktop-wrapper-goose-patterns.md §7 (one feature flag, an env kill
switch, quiet failures).

### Decisions

- **Signed by us, not by the platform.** The updater verifies every
  download against a minisign key built into the app. The pair was
  generated 2026-09-22: the private half is `src-tauri/updater.key`,
  gitignored, and the user keeps it (losing it strands every installed
  shell on its version); the public half is `plugins.updater.pubkey` in
  tauri.conf.json. CI signs when the `TAURI_SIGNING_PRIVATE_KEY` secret is
  present and otherwise builds as before without updater artifacts, so a
  missing secret degrades to today's release instead of a red build.
  Authenticode and notarization stay out; the first-launch warning stays.
- **Version = `YY.M.N`** (since 2026-10-25; before that `0.1.<run
  number>`, which reached 0.1.15): the month of publication and the count
  of builds published that month, from zero, so 26.10.0 is October 2026's
  first build and 26.10.1 its second. The `version` job in desktop.yml
  reads the count from the manifests already on the release and passes
  the result to `cargo tauri build --config '{"version": …}'`. Semver
  throughout, because the updater compares versions as semver and Cargo
  wants three numbers without a leading zero (January is `27.1.N`). The
  user sees the first build of a month without its `.0`, Ubuntu style:
  Help > About, the update prompts and `vrttiDesktop.version` go through
  `update::display_version`, which turns 26.10.0 into "26.10" and leaves
  26.10.2 alone; the installers and package lists carry the full semver.
  A local build stays `0.1.0`, so it never outranks an installed CI
  build. Every place that shows a version reads
  `app.package_info().version`, so nothing says `CARGO_PKG_VERSION`.
- **One manifest per platform key on the release**:
  `latest-windows-x86_64.json`, `latest-linux-x86_64.json`,
  `latest-darwin-aarch64.json` and `latest-darwin-x86_64.json` (the
  universal app serves both), each in the plugin's single-platform format
  (`version`, `pub_date`, `url`, `signature`, `notes`). The endpoint is
  `.../desktop-latest/latest-{{target}}-{{arch}}.json`, which the plugin
  fills in. Each build job writes its own manifest, so a platform whose
  build failed keeps its previous file and its previous manifest, and
  nothing merges. The first plan said one merged `latest.json`; the plugin
  reads one `version` per manifest, so a merged file would send a shell
  whose platform failed to build after its own old file at every check
  and ask again every six hours. The script is
  `src-tauri/tools/latest-json.sh` (jq), testable with a fake `.sig`.
- **The updater artifacts** are the NSIS installer (`vrtti-setup.exe`),
  the AppImage (`vrtti-linux-x86_64.AppImage`) and the app archive
  (`vrtti-macos-universal.app.tar.gz`), each with its `.sig` next to it,
  all under the fixed names the release already uses. The bare exe, the
  deb and the dmg stay for hand installs. On Windows the updater replaces
  an installed app, so the user installs once through `vrtti-setup.exe`
  and runs it from the Start menu; a bare exe in a folder never updates
  itself. `installMode: passive`.
- **A copy that cannot replace itself makes no automatic check.** On
  Windows that is a bare exe (no `uninstall.exe` beside it, which only the
  NSIS install writes); on Linux the deb or the bare binary (no
  `APPIMAGE` in the environment). The updater would otherwise install a
  second copy elsewhere, or write the AppImage over the binary, and ask
  again at every check. Help > Check for updates… explains instead.
- **Check at launch and every six hours**, ten seconds after launch so
  boot is not slowed, on a plain thread in `src-tauri/src/update.rs`.
  A newer version is downloaded in the background first; only then a
  native dialog asks "vrtti <version> is ready. Restart now?" with
  "Restart now" and "Later". Later keeps the download in memory and asks
  again at the next check (a newer release drops it). Restart saves the
  window bounds, installs and relaunches; on Windows the plugin hands over
  to the installer and exits the process itself. Every failure (offline,
  a bad signature, a missing platform key) is one log line and no dialog,
  because an editor must never nag about the network. One check runs at a
  time: a click during the automatic check is logged and dropped.
- **A Help menu** with "About vrtti" (the shell version, OS and
  architecture, and the page build) and "Check for updates…", which runs
  the same check by hand and, when there is nothing or the check fails,
  says so in a dialog. This is the one place a check may speak when it
  finds nothing. The same item also sends `app.update` to the focused
  window first, so the page checks its own build too (the service worker,
  as Settings > Update does). The page reports that result in its status
  bar and reloads into a newer build; the dialog speaks for the shell
  only (user decision, 2026-11-20).
- **Env hooks, read once at startup** (goose §6): `VRTTI_NO_UPDATE=1`
  disables the automatic check (the menu item still works),
  `VRTTI_UPDATE_URL` replaces the endpoint and `VRTTI_UPDATE_PUBKEY` the
  key, which is what lets a real-shell test serve its own signed
  manifest.
- **The page stays out of it.** No capability change: the plugin is used
  from Rust only, like the dialog plugin. The one page change is that
  `page_ready` now carries the page's commit id (`version.js`), so About
  can name the page build; an older page sends none and About omits it.
- **Local bundling** (`cargo tauri build`) now needs either the key in
  `TAURI_SIGNING_PRIVATE_KEY` or
  `--config '{"bundle":{"createUpdaterArtifacts":false}}'`; `cargo
  build`, `check` and `test` are unaffected.

### 18.1 Shell and CI (unit 1, built 2026-09-22)

`tauri-plugin-updater` registered; `update.rs` with the check loop, the
dialog, the install, the three hooks, and the Help menu items wired in
lib.rs; `createUpdaterArtifacts: true` and the updater config in
tauri.conf.json; desktop.yml signs when the secret exists, passes the
version as `--config '{"version": …}'`, collects the installer, the
AppImage and the app archive with their signatures, writes one manifest
per platform key in the build job, and uploads the files before the
manifests so a shell checking in between never sees a manifest for a
file not there yet. Verified with cargo check, clippy, `cargo test`
(four tests on the hooks and the installed-copy check), the Windows
target, a shell run of `latest-json.sh` (a good manifest, four refused
inputs), and a Playwright smoke of `page_ready` carrying the build. The
user set the repository secret the same day.

### 18.2 Real shell (unit 2)

**Passed on Windows 2026-09-22**, on the user's machine, with the real
release: the shell installed from `vrtti-setup.exe` reported 0.1.11 and
the page build in Help > About, a manual workflow run published 0.1.12
from the same commit, the shell offered it, "Restart now" ran the
passive install, and the relaunched shell reported 0.1.12 ("works").
The Linux run below is optional now; the user's platform is Windows.

On Linux under Xvfb: build two AppImages on local disk, `0.1.0` and
`0.1.999`, sign the second with a throwaway key, serve a
`latest-linux-x86_64.json` for it from a local HTTP server, run the
first with the three hooks set, and expect the dialog, the replaced
AppImage after "Restart now", and the relaunched shell reporting
`0.1.999`. A release build refuses an `http://` endpoint
(`InsecureTransportProtocol`) unless the test builds carry
`--config '{"plugins":{"updater":{"dangerousInsecureTransportProtocol":true}}}'`;
a debug build only warns. Then the next push publishes a signed release
with the manifests, and the user installs `vrtti-setup.exe` once.

## 19. Encrypting file-backed documents (agreed 2026-09-24)

§5 says a file-backed secret doc is a standard `.age` file, and §13.4 built
the read side: a `.age` file from disk opens as an encrypted doc and is
written back armored. The write side stayed open, and the row menu said
"Files: later". This closes it: `doc.encrypt` and `doc.decrypt` work on a
file-backed doc, and the file on disk follows.

### Decisions

- **`.age` is appended, never substituted.** `notes.md` becomes
  `notes.md.age` and back. The inner extension keeps saying what is in the
  file, for the user and for the age CLI, and `lang.js` already strips the
  envelope when it looks for the language, so the syntax survives both
  ways. Decrypt strips one trailing `.age`; a file called `.age` alone keeps
  its name, because an empty name is no name.
- **The disk never holds age bytes under a plain name.** `readFileForRecord`
  reads a plain name as text, so a plaintext-named file full of armor would
  flip the record into a page of base64 at the next poll. The order of the
  two disk steps follows from that: encrypt renames first and writes the
  ciphertext second; decrypt writes the plaintext first and drops the
  suffix second. When the second step fails, encrypt renames back (best
  effort) and throws with the record untouched; decrypt leaves plaintext
  under an `.age` name, which the reader takes for what it is, and the
  record is plaintext all the same.
- **Both directions need a handle that can rename** (`canRenameFile`: a
  native handle always can, a Chromium FSA handle has `move()`). Where it
  is missing, the row menu disables the item with "This browser cannot
  rename files". One rule for both directions on purpose: a doc that could
  be encrypted but never decrypted back in place would be a trap.
- **A taken name is a refusal, not an overwrite.** Rust answers `exists`
  for a target that is there; for an FSA handle the browser's `move()`
  decides. The command logs the error and returns false, and nothing
  changed.
- **Pending debounces are dropped first.** The record already holds the
  latest text (`updateContent`), so a timer firing between the two disk
  steps could only put the old text back on disk.
- **The label is asked as for a scratch doc**, prefilled with the file
  name instead of the first line: the name is plaintext on disk already,
  and the label is what the other devices see, because a file-backed doc
  syncs as a scratch doc (§13.5).
- **Save to disk of an encrypted scratch buffer** proposes
  `<label>.md.age`; a picked name without `.age` gets the suffix appended
  after the write, where the handle can rename, so the file opens as what
  it is next time.
- **Unchanged:** `sync.purge` on conversion (§5), the courier case, the
  lock placeholder, the external change poll (a changed `.age` file takes
  the replace path and the record follows the file in both directions,
  §13.4), and interop: `age -d -i wrapped.age notes.md.age` reads the file.
  Open folder trees re-list after the rename, as after "Rename file…".

### 19.1 Store, menu, commands (unit 1, built 2026-09-24)

`model/docs.js`: `canEncryptFile`, `encryptedName`, `decryptedName`,
`moveFile` (the disk half of `renameFile`, now shared), `dropTimers`
(shared with `saveNow`), the file branches in `encrypt` and `decrypt`,
`suggestedName` and `saveAs`. `ui/sidebar.js`: the Encrypt item follows
`canEncryptFile`. `main.js`: the two commands catch a disk refusal and
re-list open folders through one `refreshFolders`, shared with the rename
command. Gate: 13 Playwright checks against a fake shell (an in-memory
`disk_*` tree behind `__TAURI__.core.invoke`, the §17 pattern): encrypt
and decrypt through the row menu and the dialogs, the label prefill, the
tree re-list, autosave into the `.age` file, a taken name refused with
nothing changed, a failed write rolled back, a refused rename on the way
back leaving plaintext under the `.age` name, a real `.age` file opened
and decrypted in place, Save to disk proposing `.md.age` and appending
`.age` to a plain picked name, the plain rename, scratch encryption in a
browser context, the disabled item without `move()`, and lock/unlock on
the file doc. The user's run on the real shell is open.

## 20. A device joins: re-encrypt and the join order (agreed 2026-09-24)

A document encrypted to "all my devices" is wrapped for the devices the
keyring listed at save time (§5, the preset resolves at encrypt time). A
device that joins later cannot read a document saved before it joined: it
is a courier for that document and shows a locked row, until a device that
can read it saves it again. Two small rules close that gap.

### Decisions

- **Re-wrap on a keyring write and on unlock** (`reencryptStale` in
  model/docs.js). The trigger is the store's own keyring write
  (`putSystemRecord`, which setup and a pull merge both use) and the
  `buffer` message that carries another window's keyring write; a change
  that arrives while locked waits for the next unlock. No new event, no new
  state.
- **Stale means fewer recipients than the preset resolves to now.** The
  count is read off the age header, one `->` stanza per recipient
  (`countRecipients` in crypto/age.js), so nothing is stored per document
  and the header still says nothing about who the recipients are. A
  document with *more* stanzas than this window knows is left alone: that
  is a newer keyring this window has not pulled, and re-wrapping it here
  would take a device away and start a ping-pong with the device that
  added it. Nothing in this rule ever removes a recipient; device removal
  stays a later phase.
- **Only what this window may write**: its own tabs and Recent, never a
  tab of another live window (the single-writer rule, §14). Two windows
  may both re-wrap a Recent document; both results are valid ciphertext
  and the second write wins, so that is noise and not a fault. A courier
  document (the decode throws) and a document with a save pending are
  skipped; the pending save re-wraps with the current keyring anyway. A
  `.age` file is rewritten on disk through the usual disk debounce (§19).
- **Join order.** A device that sets up encryption before it has pulled
  the keyring mints a second recovery key, and the union merge keeps both
  for ever (§13.3). So `crypto.setup`, with a server configured and no
  keyring record here, runs one sync first and waits for it (`syncOnce`:
  the leader's own run, or the relayed status in a mirror window). The
  record then arrives and setup joins that keyring, or the server has none
  and this is the first device. Only an unreachable server leaves it open:
  a chooser offers "Set up later" and "Set up anyway", and says what the
  second one costs. The settings hint for "Set up encryption" says to set
  the server first on a second device.
- **Sync of the re-wrapped documents** is a normal dirty push per
  document. The keyring goes first in every push (§13.3), and a pull
  applies changes in seq order, so a device that receives the re-wrapped
  revision has the new keyring by then.

### 20.1 Store and setup (unit 1, built 2026-09-24)

`crypto/age.js`: `countRecipients`. `model/docs.js`:
`needsMoreRecipients`, `reencryptStale`, the three call sites. `main.js`:
`syncOnce` and the guard at the top of `crypto.setup`. `ui/settings.js`:
the hint. Gate: 14 Playwright checks. A device added by a keyring change
re-wraps the "all-devices" documents (two to three stanzas, readable by the
new device's identity) and leaves a "this-device" document alone; a second
identical change re-wraps nothing; a document with more stanzas than the
keyring resolves to stays as it is; a courier document stays as it is; a
change that arrives while locked waits for the unlock; a `.age` file on a
fake shell is rewritten on disk; and, over a mock server with two contexts
as two devices, the second device's setup pulls first and joins with one
recovery recipient, the first device re-wraps the shared document at its
next sync and pushes it, the second device then reads it, an unreachable
server shows the chooser with both outcomes, and an empty server takes the
first-device path with no chooser. Note from the gate: the sidebar's 🔒
mark says "encrypted" on every row with `enc`, so a courier row looks the
same as a readable one; the difference shows only when the row is opened.

## 21. Signed keyring: who may be a reader (agreed 2026-09-24)

**Replaced by §27 (2026-11-20).** The approvals, the pairing code, the
confirmation and the trust computation are gone. Who reads a note follows
from the signed log of its space. This section stays as the record of the
design before.

§26 (2026-11-11) changes four things here: trust is per entry and not per
device id, a confirmed device is stored with its keys, the merge is a
plain union, and the code and the fingerprint cover the recipient (the
fingerprint has sixteen characters). Read this section for the flow and
§26 for those rules.

Today the keyring record is plaintext JSON merged by union, and the only
gate in front of it is the server's bearer token. Anyone with the token, or
anyone who controls the server, can append a device entry, and every
device then encrypts to it (§20 even re-wraps at once). The proposal page
(claude.ai artifact "Signed Keyring Proposal", 2026-09-24) has the
diagrams; this section is the binding record.

### Decisions

- **Two keys per device.** Next to the X25519 identity each device holds
  an Ed25519 signing key (`crypto/sign.js` over the vendored noble
  `ed25519`). The secret half is wrapped with the same passphrase in its
  own age blob (`wrappedSigning`), unwrapped at unlock into memory as hex,
  and shared over the channel with the identity. The public half
  (`signKey`, hex) is in the device's keyring entry. A device set up
  before this unit gets its signing key at its next unlock (the passphrase
  is at hand then), writes `signKey` into its own entry, and self-approves
  the recovery recipients it stored at setup.
- **The record grows, v1 readers keep working.** Device entries gain
  `signKey` and `approvals: [{ by, sig }]`; recovery approvals live in a
  separate `recoveryApprovals: { [recipient]: [{ by, sig }] }` so
  `recovery` stays a list of strings. A signature covers
  `vrtti-device\n<id>\n<name>\n<recipient>\n<signKey>\n<addedAt>` or
  `vrtti-recovery\n<recipient>`. The merge stays a union: devices by id,
  approvals by signer, recovery by recipient. The server can add entries
  and approvals; it cannot make a valid signature.
- **Trust is computed, per device, from the record.** The trusted set
  starts with this device and the device ids the user confirmed by hand on
  this device (`trusted` in the stored keyring). It grows by every device
  whose entry carries an approval signed by a device already in the set,
  verified against that signer's `signKey`, until nothing changes. A
  recovery recipient is trusted when it is in this device's own stored
  list (the first device generated it; older devices adopted it before
  this unit) or carries an approval by a trusted device. `recipientsFor`
  resolves "all-devices" to the trusted devices and "this-device" to this
  one, plus the trusted recovery recipients. Everything else is inert.
- **The join.** A new device sets up as today, but a joining device (a
  keyring record exists) adopts no recovery recipients into its own
  stored list; they become trusted through approvals after step 6. Its
  entry lands with no approvals. Settings shows its pairing code, six
  digits from SHA-256 of its `signKey`. An unlocked old device that has
  focus shows "<name> wants to join. Type the code shown on it."; the
  typed code is compared with the code of the entry's key, and only a
  match signs the entry (`crypto.approve`). The new device, on seeing an
  approval on its own entry by a device it does not trust, shows
  "Approved by <name>, fingerprint <8 hex>. Is this your device?"
  (`crypto.confirm`); the same fingerprint stands in Settings on the old
  device. Yes adds that device to the local `trusted` list, and the chain
  follows from there. A cancelled dialog is not asked again in that
  session; the Settings device list keeps an "approve" or "confirm"
  button for it. Dialogs run only in the window that has focus, one at a
  time, never over another dialog. A device is only ever asked to approve
  entries younger than its own: the device being vetted must not be asked
  to vet its elders, those reach it through "Approved by …". Two keyrings
  that never met resolve the same way, the older device approves and the
  younger confirms. An approval this device made with a key it no longer
  has (it re-keyed at unlock) counts as none, and the merge lets a
  re-signed approval replace a stale server copy with the same signer.
- **Documents follow.** §20's re-wrap now runs on every keyring
  "change" (a record write or pull, a confirmed device) and after an
  unlock, so a confirmation re-wraps at once without a record write. A document saved on a
  device before it was approved is wrapped for that device alone until
  then. Nothing removes a recipient (still §20).
- **Settings.** The Security section lists every device in the record:
  name, fingerprint, added date, and its state on this device: this
  device, trusted, waiting for approval (button "approve", younger
  entries), not confirmed (an elder that has to approve this device
  first), approved you (button "confirm"), or "needs its update" for an
  entry with no `signKey`. Plus a "Pairing code" row for this device.
- **Later, not here:** device removal as a signed statement, signed
  revisions, per-device server tokens, the local trash.

### 21.1 Keys, record, trust, dialogs (unit 1)

`crypto/sign.js`; `crypto/keyring.js` (stored v2, `setContent`,
`trustedIds`, `recipientsFor`, `approve`, `confirm`, `pendingJoins`,
`pendingApprovers`, `deviceRows`, `pairingCode`, `fingerprint`, unlock
migration); `crypto/unlock.worker.js` unchanged (it wraps any string);
`model/docs.js` merge of approvals; `main.js` (`ensureOwnEntry` after
unlock, `offerApprovals` on the keyring record events, commands
`crypto.approve` and `crypto.confirm`); `ui/settings.js` (a `list` row
type and the device list). Built 2026-09-24. Gate: 11 Playwright checks,
two and three contexts as devices over a stateful mock server: the first
device's self-approved recovery key, the join with the pull-first path
and no recovery dialog, a joining device trusting only itself, the
"wants to join" dialog with a wrong code refused and the right code
signing, the "Approved by" dialog with "No" then "Yes" through the
Settings button, the re-wrap of both devices' documents, an unsigned
injected device staying inert, forged approvals (random bytes, and a
self-signature) staying inert on both devices, a fabricated keyring
served to a joining device leaving it trusting itself alone and its
"No" to a fake approver, the re-key migration replacing the stale
self-approval and re-offering the younger device, the signing secret
travelling to a second window and clearing on lock, and the scratch
round trip unchanged. Two findings fixed on the way: a confirm did not
re-wrap (no record write), and a re-keyed device could not replace its
stale recovery self-approval.

## 22. Local trash (agreed 2026-09-24)

**Extended and moved to the sidebar by §28 (2026-11-22).** Trash now also
catches explicit user deletes (`Move to trash`) and 30-day expired local
`Recent` notes, supports `Restore to <space>` with a fresh `docId` (or offline
in-place undo), and moved out of Settings › Storage into the sidebar bottom
icon bar.

A `deleted` tombstone from the server removed the record on every device
at once. A forged tombstone (a server in the wrong hands, §21's threat
list) or a mistaken one therefore wiped a note everywhere, with the disk
file as the only survivor. The trash keeps the record for 30 days.

### Decisions

- **A record is trashed, not removed.** The `deleted` branch of
  `applyRemote` sets `trashedAt` on the record, drops `sync` (the server
  is done with it, and a restored note must be a local note the same
  tombstone cannot reach again), clears its plaintext cache, removes it
  from this window's tabs and moves the editor on, exactly as the removal
  did. Dirty local text still forks first. A record that is empty by
  §9's rule (an empty document discarded elsewhere) is removed outright:
  there is nothing to restore.
- **Trashed means nowhere.** `closedBuffers` (Recent), the re-wrap of §20
  and the empty sweep of §9 skip trashed records. Search in files never
  saw Recent. A trashed file-backed record is revived by opening its
  file again (`createFromFile` restores it before it reopens), because
  the file on disk never left.
- **Restore** clears `trashedAt`, stamps `updatedAt` and persists: the
  note is in Recent again, local, with no sync target. The user turns
  sync back on by hand if wanted.
- **Thirty days**, checked once at start: older trash is removed for
  good. No manual "empty trash" in this unit.
- **Settings › Trash** lists the trashed notes (title, deleted when) with
  a "restore" button each, through the `list` row of §21; the section
  hides while the trash is empty. **Since 2026-11-21** the list is the last
  row of Settings › Storage, and only the row hides; the Storage status
  adds the count ("persistent · 2 deleted"). The row count follows the store's
  "change" event while the panel is open.
- **Other windows** learn of a trash or a restore through the ordinary
  `buffer` message: the record travels with its `trashedAt`.

### 22.1 Store and settings (unit 1)

`storage/idb.js` (`trashedAt` on the record), `model/docs.js` (`trash`,
`restore`, `trashed`, `emptyOldTrash` at start, the `deleted` branch,
the three skips, `createFromFile`), `ui/settings.js` (a `store`
dependency and the Trash section; a settings section whose rows are all
hidden now hides with its heading), `main.js` (the dependency and the
test hooks). Built 2026-09-24. Gate: 9 Playwright checks over the
stateful mock server: a tombstone on the active tab trashes the record,
drops `sync`, closes the tab and moves the editor; Settings lists it and
restore puts it back into Recent with its text; a second tombstone leaves
the restored local note alone; dirty text forks a conflict copy before
the trash; an empty document is removed outright; a 31-day-old trash
entry is gone at start and a 1-day-old one stays; a second window sees
the trash and the restore at once; a trashed file-backed record is
restored by a click on its file, with no duplicate; the §9 empty close
still removes outright.

## 23. One body per note (agreed 2026-09-25)

§1 gave a file-backed note two bodies: the file, and a copy in IndexedDB
that §1 called a journal and a cache. The copy was refreshed only by the
focus poll, and only for this window's tabs. A note in Recent kept a
stale copy: opening it showed the old text, the next poll forked a
conflict copy nobody asked for, and a keystroke before that poll wrote
the old text over the external edit. A pull wrote the file with no look
at it, and a disk edit the poll did take never reached the server. These
are one bug: two bodies and no rule for which one to read.

The rule now: **a note has one body, and the record says where it is.**
A record with `file` keeps its body in the file and nowhere else; every
other record keeps it in `content` in IndexedDB. The record itself (id,
title, language, `enc`, `sync`, `file`, timestamps) stays in IndexedDB on
every device, as the index. Phones and browsers without disk access never
see a `file` and change nothing: a synced note is file-backed here and
internal there, because `file` was never part of the synced metadata.

### Decisions

- **`content` is not persisted for a file-backed record.** In memory it
  is the working copy of a body this window holds: every scratch record,
  and this window's open file-backed tabs once they were read. `persist`
  strips it for a file-backed record (unless `unwritten`, below), so
  neither IndexedDB nor the `buffer` message to other windows carries it.
  Closing a tab flushes the pending write, then drops it. A record in
  Recent has no body in memory in any window.
- **One accessor reads the body.** `body(id)` resolves to the encoded
  body (ciphertext for an encrypted doc): `record.content` when it is
  loaded or held, else the file through `readFileForRecord`, which also
  stamps `file.mtime`. A read for one of this window's tabs stays in
  `record.content`; a read for a Recent record does not. `textOf` sits on
  top of `body` and returns a Promise for a file-backed doc, as it already
  does for an encrypted one; the editor's placeholder path serves both,
  blank while a file read is pending. Every reader of a body goes through
  these two: push, fork, re-wrap, encrypt, decrypt, search, unlink. A
  `record.content` read outside the store is a bug.
- **One write stage.** The 300 ms persist step writes the body to its
  storage: the IndexedDB row for a scratch record; for a file-backed one
  the file, then the index row without `content`. The second disk
  debounce (`diskSoon`, `diskTimers`) and `file.lastSyncAt` go. The
  crash window is 300 ms for both kinds, as it was for IndexedDB. The
  save indicator reports the file write for a file-backed doc, which is
  the write that matters.
- **`file.mtime` replaces `file.lastSyncAt`.** It is the file's
  modification time as the platform reported it at this device's last
  successful read or write (`readFileForRecord` returns it; a write stats
  once after it lands). "Changed under us" is `stat !== file.mtime`, an
  inequality, so a restored backup with an older stamp counts too.
  Wall-clock `updatedAt` feeds no disk decision any more; it keeps
  ordering Recent and guarding the push. Unknown (`undefined`: after the
  migration, before the first read) means no fork, because there is
  nothing to compare against.
- **Dirty against disk is a fact, not a stamp.** A file-backed tab is
  dirty when a persist is pending or `file.unwritten` is set. Close and
  reopen bump `updatedAt` as before and no longer look like edits.
- **Every writer checks first.** Before any write to a file, stat it. A
  stamp equal to `file.mtime` (or an unknown `file.mtime`) means write. A
  different stamp means the file holds text this device never saw, and
  the writer's own rule decides, the same two rules as today:
  - the keystroke write and the encrypt/decrypt commands: the file wins.
    The local text forks into a conflict copy, the buffer takes the file
    (`replaceFromDisk`), and nothing is written this round (§2).
  - a pull: the incoming version wins. The disk text forks into a
    conflict copy, then the write goes ahead (§3). A dirty tab forks its
    own text as well, as today.
  - the re-wrap of §20 rewrites what it just read: a stamp that moved
    between its read and its write skips the record this round.
  The window between the stat and the write is milliseconds and is
  accepted, as the poll's own window was.
- **A failed write holds the body.** When a file write fails (a denied
  permission, a vanished file, a full disk), the record keeps `content`,
  is persisted with it, and gets `file.unwritten: true`. Readers take
  `content` over the file while the flag is set; the next write attempt
  (the next persist, the focus poll, the reconnect click) runs the check
  above, writes, and clears the flag. Until then the row shows the
  reconnect marker. This is the one moment a record carries a body next
  to a file, and the flag says so.
- **A failed read is a placeholder.** `body` rejects with
  `UnavailableError` (`reason`: `permission`, `missing` or `error`) when
  the file cannot be read. The editor shows it in the placeholder frame
  ("File not available: <name>" plus the reason), the row gets its
  marker, and nothing else happens: no empty document, no conflict copy.
  A reconnect click (permission), or the file coming back (the next poll
  or activation reads again), resolves it.
- **Reconnect never overwrites.** After a granted permission or a fresh
  pick (§17), the file is the body: the record reads it. Only an
  `unwritten` record writes its held text into the file, through the
  check above. On the native backend the marker click retries the write
  first and offers the re-pick only for a missing file.
- **Unlink file.** The inverse of Save to disk, in the row menu: the body
  is read (or the held text taken), the record becomes a scratch record
  with `content`, and the handle row goes. The file stays on disk,
  untouched. It is also the way out of a lost file. `forget` deletes the
  handle row too, which it never did.
- **An external edit is an edit.** When the poll, an activation, or a
  pre-write check takes the file's text, the record is marked dirty for
  sync when it has a server target, so the change reaches the other
  devices. Before, `replaceFromDisk` never did.
- **Recent notes with a server target are watched too**, by the sync
  leader, one stat each before a push round: a changed stamp updates
  `file.mtime` and marks the record dirty; the push then reads the file.
  A touch causes one harmless push. Notes without a server target are
  read when opened and never before: still no watcher (§17).
- **A push reads the file.** `pushPayload` awaits `body`; a record whose
  file cannot be read this round is skipped and stays dirty. The payload
  carries the `mtime` it read, and `afterPush` keeps the record dirty
  when `file.mtime` has moved since: the leader reads files, not the
  owner's memory, so it can push a file that is one debounce behind, and
  this guard sends the rest with the next round.
- **A pull writes the file at once**, not through a debounce: the pull
  has landed when the file holds it. A failed write leaves the record
  `unwritten` with the pulled text, so nothing is lost. Another window's
  `buffer` message with a moved `file.mtime` makes the owner re-read a
  loaded tab (the §14.3 fallback, where the leader applied the change).
- **Migration to IndexedDB v5** deletes `content` and `file.lastSyncAt`
  from every record with `file`. §1 already said the disk wins for these
  records, and the poll would have replaced the copy at the next focus.
  The one copy this can drop is a failed disk write never retried, which
  the status bar showed as "disk write failed" until now.
- **Trash is unchanged in shape** (§22): a trashed file-backed record is
  an index row; its body is its file, which never left. Restore reads it.
- **What stays.** The focus poll over this window's loaded tabs, with the
  same two outcomes (clean: silent reload; dirty: fork, then reload).
  `.age` files: `body` decodes after the read, and a `.age` file replaced
  by plain text on disk still flips the record (§13.4). The §14 rule that
  one window owns a buffer's writes. The 30-second interval and the focus
  trigger.

Build notes (2026-09-25, unit 23.1), where the code refines the above:

- **The file says "encrypted", never the preset.** A read applies the
  file's `enc` only when the record has none, and drops `enc` when the
  file is plain. Reads happen on every open now, and a `.age` file cannot
  say "this-device", so taking its preset would reset one on every open.
- **Where the pull forks.** `applyRemote` counts a pending persist and
  `file.unwritten` as dirty, forks there, and hands the forked text to
  `adoptRemote`, so the same text never forks twice. A dirty Recent file
  record forks its disk text, because after the leader's stamp pass the
  disk check in `adoptRemote` cannot see that edit any more.
- **A re-read after the leader's own write is no edit.** When another
  window's `buffer` message moves the stamp of this window's loaded tab,
  `replaceFromDisk` runs without marking the record dirty: the leader
  already told the server.
- **An unknown stamp takes the push's read.** After the migration a Recent
  file has no `file.mtime`; `afterPush` stores the stamp the push read, or
  the new guard would keep the record dirty for ever.
- **Migration order.** A v3 database runs the v5 step from inside the v4
  callback; issued side by side, the v5 put would bring `closed` back.
- **Bodies dropped on a workspace change.** A tab another window took (a
  dissolve, a lost double take) loses its in-memory body here as well.

### 23.1 Store, editor, menu (unit 1)

`storage/idb.js` (v5 migration, `content` optional, `FileLink` gets
`mtime` and `unwritten`, `lastSyncAt` gone), `model/docs.js` (`body`,
`textOf` over it, the merged persist stage, the pre-write check, the
`unwritten` state, `UnavailableError`, `unlinkFile`, `reconnect`, the
dirty-for-sync marking, the Recent stat pass for the leader, `forget`
deleting the handle, `adoptFromWindow` on a moved `mtime`),
`sync/client.js` (await the payload, skip an unavailable file, the stat
pass before a push round, the `mtime` guard in `afterPush`),
`editor/editor.js` (the unavailable placeholder, blank while a file read
is pending), `ui/search.js` (await `textOf` for every tab),
`ui/sidebar.js` (Unlink file in the row menu), `main.js` (the command,
the test hooks). Gate: Playwright against the fake shell of §19 and the
mock sync server: the IndexedDB row of a file record holds no `content`
and the v4 to v5 migration strips it; a Recent note edited on disk opens
with the new text and no conflict copy; typing right after that reopen
keeps the disk edit; an external edit on a clean tab reloads silently
and marks the record dirty for sync; an external edit on a dirty tab
forks; a pull over an externally edited file forks the disk text and
writes the incoming; a failed write sets `unwritten` and the retry
clears it; a missing file shows the placeholder and Unlink file makes a
scratch note of it; the leader pushes a file note it does not own; save
to disk strips `content` from the row; encrypt and decrypt of a file doc
still work; `.age` on disk still opens and decodes.

## 24. Open with vrtti: drops, arguments, the Open With menus (agreed 2026-09-26)

A file reaches the shell from outside in four ways, and one function
takes all four (desktop-wrapper-goose-patterns.md §7: three delivery
paths, one handler; §2: one window factory, per-window queues). The
research this unit applies: goose §7 (unify the paths, queue per window
until ready, a flag or queue instead of a second window at startup, stat
then record then open), §2 (one factory, never a guessed window), §3
(the page depends on a contract, not on Tauri), §8 (a fixed list of
event names, the label checked on every command), and §17 above (the
page never sends a path it did not get from Rust).

- **A drop on a window.** Tauri's native drag-drop handler is on (the
  default) and reports `WindowEvent::DragDrop(Drop { paths })` to the
  shell. The target is the window that received the drop. On Windows the
  native handler is what makes HTML5 drop events in the page dead, and
  the page has none, so nothing is lost.
- **A second launch with arguments** (Windows, Linux: "Open with",
  Explorer's Shift+drop on the taskbar button, `vrtti file.md` in a
  terminal). The single-instance plugin hands `argv` and `cwd` to the
  running process. The target is the window the user used last, else
  main; it is unminimized and focused.
- **A cold start with arguments** (Windows, Linux). `std::env::args_os()`
  after main opens; the ready queue holds the command until main's page
  says `page_ready`.
- **macOS** delivers both a cold start and a running app the same way,
  `RunEvent::Opened { urls }` (Finder's Open With, a Dock drop, `open -a`),
  and never through argv. The target is the last used window, else main,
  and when no window exists the command is queued under main's label and
  main is opened through the async runtime (the Windows deadlock rule of
  §14.4 holds for every event handler).

### Decisions

- **Rust registers, the page opens.** For each path the shell stats it,
  registers a root of the matching kind through the same `register` the
  pickers use (same root id for the same file, so a second drop reopens
  the buffer), and hands the page the `Root` as the command
  `disk.open`. Anything that is not a file or a directory, or does not
  exist (a `-flag`, macOS's `-psn_` argument, a typo), is skipped with
  one log line. The page turns the root into a native handle and runs
  the exact code a picker result runs: `createFromFile` for a file,
  `folders.addFolder` (the body of `openFolder` without the picker) for
  a directory. Several paths open in order, the last one active. A
  directory root in main opens a window of its own (§14.5).
- **The command channel carries JSON now.** `vrtti:command`'s `arg` was a
  validated workspace id inside a hand-built JS literal; a path cannot be
  validated that way, so `arg` is serialized with serde_json, which is a
  JS literal on every engine since ES2019. `workspace.dissolve` keeps its
  id check at the call site. The queue stores the same value, so a drop
  during boot survives like a chord does.
- **The shell remembers the last focused window** (`WindowEvent::Focused`),
  because an external open arrives while Explorer or Finder has focus and
  every vrtti window reports unfocused; "the focused window, else main"
  would send every Open With to main. The list forgets a window on
  `Destroyed`.
- **No dedup timer.** goose absorbs a doubled URL with two seconds of
  memory; here `createFromFile` finds the buffer that already holds the
  root and reopens it, so a doubled delivery costs nothing.
- **In the Open With menus, never the default.** The user asked for the
  menus now and the associations later. Three platforms, three
  mechanisms, one set of extensions (the editor's `BY_EXTENSION` table in
  `editor/lang.js` plus the plain-text family):
  - Windows: `bundle.fileAssociations` is deliberately absent, because
    Tauri's NSIS macro writes the extension's default ProgID. An NSIS
    hook (`src-tauri/windows/open-with.nsh`, `NSIS_HOOK_POSTINSTALL` and
    `NSIS_HOOK_POSTUNINSTALL`) writes `Software\Classes\Applications\
    vrtti.exe\shell\open\command`, which puts vrtti in "Choose another
    app" for every type and makes Shift+drop on the taskbar button work,
    plus `Software\Classes\.<ext>\OpenWithList\vrtti.exe` per extension,
    which puts vrtti in the short Open with submenu for those types. The
    default value of `.<ext>` is never written. The uninstaller removes
    exactly these keys. The updater reinstalls through NSIS, so the hook
    runs again after every update.
  - Linux: `bundle.fileAssociations` with MIME types becomes `MimeType=`
    in the `.desktop` file, which is what file managers read for their
    Open With list; a default comes only from `mimeapps.list`, which we
    never touch. The default `.desktop` template has no field code in
    `Exec`, so a file manager could list vrtti but launch it without the
    file; `linux/vrtti.desktop` is the stock template plus `%F`. The
    AppImage is built from the deb data dir, so it gets the same file.
  - macOS: `bundle.fileAssociations` with `rank: "Alternate"` becomes
    `CFBundleDocumentTypes` with `LSHandlerRank` Alternate: listed in
    Open With and accepted by the Dock, not preferred over the current
    handler.
  - The platform config files (`tauri.windows.conf.json`,
    `tauri.linux.conf.json`, `tauri.macos.conf.json`) carry these; the
    CLI merges the one for the build platform over `tauri.conf.json`.
    Later, associating extensions is one `fileAssociations` block in the
    Windows file and the same block on the other two with a stronger
    rank.
- **Windows taskbar drops.** Windows has no "drop a file on a taskbar
  button to open it": a plain drop pins the file to the Jump List. Two
  things do work: hovering the button while dragging raises the window
  and the drop lands inside it, and Shift+drop opens the file with the
  app once `Applications\vrtti.exe` exists (the hook above).

### 24.1 Shell, page, bundle (unit 1)

`src-tauri/src/lib.rs` (`open_paths`, `paths_from_args`, the JSON `arg`,
the last-focused label, the drop, single-instance, argv and `Opened`
hooks), `src-tauri/src/disk.rs` (`register` visible to the crate),
`src-tauri/tauri.*.conf.json`, `src-tauri/windows/open-with.nsh`,
`src-tauri/linux/vrtti.desktop`, `app/js/storage/native.js`
(`handleFromRoot`), `app/js/model/folders.js` (`addFolder`),
`app/js/main.js` (`disk.open`). Cargo tests: `paths_from_args` (relative
to cwd, a flag and a missing path skipped), the JS literal for a path
with quotes, backslashes and a newline, and the three platform configs
parsing with the expected associations and hook. Gate: Playwright
against the fake shell: a `disk.open` with a file root opens the file as
a tab with its language from the name, the same root again reopens the
same tab, a directory root adds a folder to the sidebar, and a root the
mock does not know logs and opens nothing. Real shell: the user's
Windows run (drop, Open with, a second drop of the same file, a folder
drop, Shift+drop on the taskbar).

## 25. Spaces: where a synced note lives, and what a device receives (agreed 2026-10-10)

**Partly replaced by §27 (2026-11-20).** A space is now a group of devices,
and the server gives a space only to its members. These parts of this
section no longer hold: the mode "Not here" (a device leaves the space
instead), the one token for every device (each device has its own), and
the detach of a note that moved away (the device puts its copy into its
local trash). The cursors, the stubs of "Titles only" and the routing stay.

Sync was one flat namespace with one token (§3): every device pulled every
synced note, and a note nobody held opened as a tab in main (§14.3). The
user writes notes on the phone and the home desktop, and every one of them
turned up in the dev VM, which also runs vrtti. The VM is a less trusted
place than the home desktop, so the notes should not land on its disk at
all, not only stay out of its tabs. Multiple tokens were considered and
refused: one token stays. The boundary against a stolen token is
encryption, and the VM is simply never paired into the keyring.

### Decisions

- **A space is a named bucket on the server.** Every synced note is in
  exactly one space. Names are free strings of 1 to 32 characters from
  `A-Z a-z 0-9 - _`; a new name makes a new space. The default space is
  `personal`, and the migration puts every existing row there. The keyring
  record lives in the reserved space `keyring`, which every device always
  receives and no list ever shows.
- **The space is a column, not meta.** `revisions.space` on the server,
  `sync.space` on the record. A push carries it, a change returns it. The
  newest row's space is the document's space, so the table stays
  append-only and a move is just a text push with another space. The
  server validates the name and nothing else; it still never reads text.
- **One token, per-device subscriptions.** `GET /api/changes` takes
  `spaces=a,b` and returns only documents whose newest row is in those
  spaces. Omitted means all, which keeps an old client whole. The server
  cannot tell devices apart, so this is a subscription, not a grant:
  under normal use nothing from an unsubscribed space reaches the device,
  while a stolen token can still ask for everything. Accepted.
- **Each device gives each space one of three modes.** *Not here*: the
  space is ignored, nothing listed, nothing stored. *From server*: new
  notes of the space show as titles in a "From server" block of the
  sidebar, and the content stays on the server until a click fetches the
  note, opens it as a tab in the clicking window, and syncs it from then
  on like any note. *Open as tab*: the note arrives with its content and
  opens in main, as sync worked before. A device's `sync.spaces` is
  `{ name: 'tab' | 'list' }`; an absent name is Not here. A device with
  no setting yet gets `{ personal: 'tab' }`, so nothing changes until the
  user touches it. The `keyring` space is always `tab` and never in the
  map.
- **One cursor per space.** `sync.cursors` is `{ name: seq }`. The leader
  pulls once per received space and round, `since` from that cursor and
  `spaces=` that one name. A space the device starts to receive starts
  at 0 and arrives whole; a space that turns from From server to Open as
  tab also restarts at 0, so its listed notes arrive as tabs. The old
  single `sync.cursor` becomes the cursor of `personal` and of `keyring`
  on first load, because before spaces every row was one of the two. A
  cursor reset re-delivers rows a device applied already; `applyRemote`
  skips a revision the record agreed with, so that costs bandwidth and
  nothing else.
- **A From server entry is a stub, not a record.** The leader keeps
  stubs in a new IndexedDB store `remote`:
  `{ id, space, title, rev, enc?, updatedAt }`. A pulled change for an
  unknown id in a From server space upserts the stub and drops the
  content; a `deleted` or `detached` change removes it. The title is
  `meta.title`, or else the first line of the content by `firstLineTitle`,
  taken at stub time, because most notes carry no user title. A stub
  dies the moment a record with its id exists on the device. Stubs are
  not Recent, not searched by Find in files, never trashed: a server
  delete of a stub just drops the title.
- **A change from a space this device does not receive is a detach.**
  The device can meet one through a 409 after a note moved spaces, or
  after it turned a space to Not here. The record drops `sync` and the
  local copy stays, the same as a `detached` tombstone. Turning a space
  to Not here does the same for every record of the space at once, from
  the leader, and removes the space's stubs; other windows adopt the
  records through the ordinary `buffer` message, which does not touch
  the text.
- **The default space.** `sync.defaultSpace`, device-local, `personal`
  until set. A note gets its space when it starts to sync: the phone's
  "new docs sync by default" and the row menu's "Sync" use it, and
  "Sync all current docs" too. The default space is always received:
  setting it turns a Not here space to Open as tab, and the Spaces list
  does not offer Not here for it. Only one rule, so a note this device
  attaches can always come back to it.
- **Moving a note between spaces is not in this unit.** A device that
  receives only the old space never hears of the move, keeps a stale
  synced copy, and detaches it on its next push (the 409 rule above).
  The row menu therefore offers "Sync to" only to a note that does not
  sync yet; a synced note shows its space as the hint of the Sync item.
  Stop sync, then attach again elsewhere, is the manual move. A proper
  move needs the old space to learn that the note left, one more row
  kind: later, when missed.
- **Settings › Sync** gains a Spaces list and "New notes go to". The
  list is the union of the server's spaces (`GET /api/spaces`, names
  with a count of live documents each, fetched when the panel paints and
  cached ten seconds), the device's map and its default space, minus
  `keyring`. Each entry carries a select with the three modes, which is
  one addition to the `list` row of §21. "New notes go to" is a text
  row; a name typed there that the server has not seen is a new space.
  Both rows show only when a server is configured, like Test connection.
- **The sidebar block.** (Replaced by per-space bottom bar drawers and Space
  Windows in §28.) `#fromserver` sits between `#recent` and the
  settings button, the same shape and rules as Recent (§9): pinned,
  closed at start in every window, nothing persists the state, capped at
  half the sidebar with its own scroll, hidden while empty and under
  `#sidebar.searching`. A row is the ☁ mark, the title and 🔒 when the
  stub is encrypted; no "⋯" menu. Rows sort by `updatedAt`, newest
  first; when two or more spaces are in From server mode, a small
  heading row names each space. A click runs `remote.open`, which
  fetches `GET /api/docs/{id}` and creates the record as the unknown-id
  branch of `applyRemote` does, but opens the tab in this window and
  activates it; then the sidebar autocloses as for any row. The block
  renders from the store's stub map, which every window loads at start
  and keeps current through a `remote` channel message the leader posts
  with each stub write.
- **Compatibility.** An old client against the new server pushes without
  a space (the server fills `personal`) and pulls without a filter (all
  rows): the old behaviour. A new client against the old server gets
  changes without `space`; the client reads a missing space as
  `personal`, and the unknown `spaces=` filter returns everything for
  each subscribed space, which the cursors and the skip rule absorb.
  The order of the real deploy does not matter, but the user must pull
  the new server image before a second space can exist.

### 25.1 Server (unit 1)

`server/Vrtti.Server/Db.cs`: after the `CREATE TABLE IF NOT EXISTS`, the
first migration step of the server: when `PRAGMA table_info(revisions)`
lacks `space`, `ALTER TABLE revisions ADD COLUMN space TEXT NOT NULL
DEFAULT 'personal'`, then `UPDATE revisions SET space = 'keyring' WHERE
json_extract(meta, '$.kind') = 'keyring'`, then
`CREATE INDEX IF NOT EXISTS revisions_space ON revisions(space, seq)`.
`Dtos.cs`: `Space` on `Change` and `PushRequest`, a `SpaceInfo(Space,
Count)`. `Revisions.cs`: the column in `Columns`, `Insert` and
`ReadChange`; `Changes` takes an optional list of spaces and adds
`AND r.space IN (...)` on the outer row; a `Spaces` query groups the
newest `text` row of every document by space. `Program.cs`: the name
rule (400 "space must be 1-32 letters, digits, - or _", applied to the
push body and to every item of `spaces=`), a null push space is
`personal`, `GET /api/spaces`. `server/README.md`: the column, the
query, the endpoint, the migration note. Tests follow `SyncApiTests`:
a push without a space reads back as `personal`; a bad name is 400 on
push and on the filter; the filter returns only the newest rows of the
named spaces and omits a document that moved out; `/api/spaces` counts
live documents per space and leaves out one whose newest row is a
tombstone; the migration adds the column to a database created with
the old schema and sends a keyring row to `keyring`.

### 25.2 Client core (unit 2)

`storage/idb.js`: `DB_VERSION` 6, the `remote` store (keyPath `id`),
`space` on `SyncState`, and an upgrade step that gives every record
with `sync` and no `sync.space` the value `keyring` for the keyring
record and `personal` for the rest; `getRemotes`, `putRemote`,
`deleteRemote`. `sync/client.js`: `sync.spaces`, `sync.defaultSpace`,
`sync.cursors` in place of `sync.cursor` (migrated in `load`), the
pull per received space, `fetchDoc(id)`, `listSpaces()` with its
cache, `setSpaceMode(space, mode)` and `setDefaultSpace(name)` (both
write the setting and post `setting`; the leader's reload diffs the
modes and owns the cursor resets, the detach and the stub removal),
`receivedSpaces()`, `modeOf(space)`, `defaultSpace()`. The client
rejects a name the server would. `model/docs.js`: the `remotes` map
loaded at start and shared through the `remote` message; the stub
rules in `applyRemote` (unknown id in a `list` space, the unreceived
space as detach); `sync.space` set by `attachSync(id, space)`, by
`create` under the default and by `adoptRemote`; `space` in
`pushPayload`; `detachSpace(space)`; `createFromChange(change, ws)`
factored out of the unknown-id branch and reused by `remote.open`;
`remotes()` for the sidebar. The store takes a `spaces` dependency
`{ defaultSpace(), modeOf(space) }` from `main.js`, next to
`syncDefault`. `main.js`: `remote.open`, `sync.spaceMode`,
`sync.defaultSpace`; `doc.sync.on` accepts `id` or `{ id, space }`;
the `window.vrtti` hooks gain `remotes` and `sync` already exposes the
rest.

### 25.3 Sidebar, settings, menu (unit 3)

`index.html` and `app.css`: the `#fromserver` block and its rows,
copied from `#recent`, and the `#sidebar.searching` rule. `ui/sidebar.js`:
the block's render from `store.remotes()`, the space heading rows, the
click. `ui/settings.js`: the `select` option on a list entry, the
Spaces list, the "New notes go to" text row, both under
`visible: isConfigured`. `ui/sidebar.js` `rowMenu`: the Sync item's
hint shows the space of a synced note; an unsynced note gets one
"Sync to <name>" item per received space other than the default, flat,
since the menu has no submenus and two or three spaces need none.

### Gate

Playwright against a stateful mock of the server that knows `space`,
`spaces=`, `/api/spaces` and `/api/docs/{id}`, with the pattern of
§22's gate (route on an https origin, `sync.config` through the
settings hook, reload), plus `dotnet test` for 25.1: a device with
`{ personal: 'tab' }` behaves as before (a pushed note from a second
context opens as a tab in main); a work note pushed by another context
never reaches a device with no `work` entry and the device's pull
carries no `work` filter; with `work: 'list'` the note shows under From
server with its first line as the title and no record exists; a click
fetches it, opens it in this window, removes the stub, and a later edit
from the other context lands in the tab; a server delete of a listed
note drops the title with no trash entry; `work` to Open as tab
restarts the cursor and the listed notes become tabs; `work` to Not
here detaches its records (local copies stay, ☁ gone) and empties the
list; "New notes go to: work" turns `work` on and a new note on a
"sync by default" device pushes with `space: "work"`; a note attached
by "Sync to work" pushes with that space while "Sync" alone uses the
default; the old `sync.cursor` migrates to both cursors; a change with
no `space` from an old server reads as `personal`; a second window
shows the same From server list and loses the entry after the first
window's click.

## 26. Claims and pins: the device list after the review (2026-11-11)

**Replaced by §27 (2026-11-20)**, with §21: trust is per space now, and
the pins of a device are the creators of its spaces.

A review of the whole codebase (2026-11-11) reproduced a break of §21.
The trust computation started from device ids: this device's id and the
ids the user confirmed by hand. An entry under such an id was trusted
with no signature check, and the merge let the server's copy lead for
every field but `signKey`. So one written keyring revision was enough:
replace the `recipient` on this device's own entry, or add a second
entry under its id, or change the recipient of a confirmed device, and
`recipientsFor("all-devices")` returned the attacker's recipient. §20's
re-wrap then pushed every such note to it, with no question asked. The
token is enough for this, which broke the one boundary §25 relies on for
the dev VM (a token holder gets ciphertext only). A second way in:
`applyRemote` took any row with `meta.kind` "keyring" for the keyring
and merged it against the record of that row's own id, so a row under a
new id replaced the device list whole.

### Decisions

- **The record is a list of claims.** It travels through the server, so
  each entry is something somebody says. Two entries can carry one device
  id. An entry is identified by everything an approval signs (`entryKey`:
  id, name, recipient, signKey, addedAt), never by its id alone, and the
  approve and confirm commands take that key.
- **Trust is per entry** (`KeyRing.trust()`). The roots are keys this
  device holds itself. Its own entry is built from `stored` and never
  read from the record; rows in the record under its id are skipped
  whatever they carry. A device the user confirmed is a root through its
  pin. An entry joins when it matches a pin exactly or carries an
  approval that verifies against the signing key of an entry already in.
  `recipientsFor` walks the trusted entries, not the ids.
- **Pins.** `confirm()` stores `pins[id] = { signKey, recipient }` in the
  stored keyring. `trusted` stays as the list of ids, for a page from
  before this section that still runs in another window. Only an entry
  whose approval of this device verifies can be confirmed. An entry of a
  device that already has a trusted entry is never offered for
  confirmation: a copy of a trusted device's signing key beside another
  recipient would carry that device's name into the question. A second,
  younger entry under a trusted device's id can still be approved by
  code, which is how a device that set up encryption again comes back;
  that question is titled "wants to join again" and says the device is
  already trusted with other keys.
- **The merge is a set union** of whole entries, the server's copy first
  and the local additions after, approvals by `(by, sig)`. It never
  builds an entry from two copies and never picks between two entries
  under one id; that choice needs the pins and is made in `trust()`. A
  union cannot ping-pong. One rule removes a row: an entry without a
  `signKey` gives way to the same entry with one (a device from before
  §21 that unlocked since). `selfUpdate()` is the same union with this
  device's own content, so it only adds.
- **Checked on the way in.** `readKeyringContent` returns what the merge
  made of the parsed text: well-formed entries only, each claim once,
  `recoveryApprovals` on an object with no prototype. A malformed row
  drops out there and cannot throw in a pull.
- **One way in.** A pulled row is the keyring only under the id
  `keyring`. A row with `meta.kind` "keyring" under another id is
  dropped.
- **The short strings cover both keys.** The pairing code and the
  fingerprint hash `vrtti-identity`, the signing key and the recipient.
  Before, both hashed the signing key alone, so an entry with the right
  signing key and a swapped recipient showed the code the user expected.
  The fingerprint is sixteen hex characters in four groups; the server
  sees both keys and could try keys until eight characters repeated. The
  pairing code stays six digits, which a party that sees the entry can
  still match by trying keys (about a million tries). Closing that needs
  a secret that never reaches the server; later.
- **Upgrade.** No server change, no IndexedDB version, the record format
  is as it was, and old and new pages read each other's writes. At the
  first start `migratePins()` pins each id in `trusted` from this
  device's own copy of the record, before the first pull, and only when
  that device's approval of this one verifies with the signing key being
  pinned. The recipient beside it has no signature before this section
  and is taken as found. A device that only ever approved others has
  nothing to pin: its own signatures already cover the recipients.
  Pairing between an old and a new page fails on the code until both run
  the new one.
- **The device says what it refuses.** `audit()` counts rows under this
  device's id with other keys, devices that appear with more than one
  pair of keys, and confirmed devices the migration could not pin. A
  dialog ("Check your devices") shows the text once per finding, and
  Settings › Security keeps a "Device check" row while it is true. The
  dialog waits for any other dialog to close (the unlock prompt of a
  start with an encrypted note on screen) and then opens by itself. A
  device that set up encryption a second time leaves its old entry
  behind and sees the first line; the text says so. Not built: a list of
  notes that carry more recipients than the device trusts. Old notes
  keep the stanzas of dead devices by design (§20 only adds), so that
  list would raise false alarms.
- **What this does not undo.** A recipient added before the fix is in
  the ciphertext the server already holds. Nothing recalls it; a note
  saved again is wrapped for the trusted set only.

### 26.1 Keys, merge, commands (unit 1, built 2026-11-11)

`crypto/sign.js` (`fingerprint`, `pairingCode` over both keys);
`crypto/keyring.js` (`entryKey`, `trust`, `entry`, `pinsFromTrusted`,
`migratePins`, `savePins`, `audit`, the union merge, `cleanDevice`);
`model/docs.js` (`applyRemote`: the keyring by id only); `main.js`
(migration at boot, commands by entry key, `reportAudit`);
`ui/settings.js` (`describeAudit`, the Device check row, rows keyed by
entry). `tests/keyring.test.mjs` holds the rules as plain Node tests
(`node --test tests/*.test.mjs`), outside `app/` so they are not
deployed: the three reproduced variants, the forged approval, the
swapped joiner, the union and its dirty test, the migration, malformed
records.

### Gate

Playwright with a per-context file route (old tree or new tree under one
origin, so a device keeps its IndexedDB across the upgrade) and a
stateful mock server that can write keyring rows itself: the join on the
new page; the three hostile variants, the row under a foreign id and a
malformed revision; a joiner whose recipient the server swapped; no
growth of keyring revisions after it settles; the upgrade of a pair
joined on the old page, with the same recipient sets, no re-wrap and no
notice; one device on each version; the notice after an unlock prompt
at start; the "join again" wording. 24 checks plus the 17 Node tests,
all green on 2026-11-11. The harness lived in the session scratchpad
under gate26/ and dies with the sandbox.


## 27. Spaces as groups of devices (agreed 2026-11-20)

This section is the model, the shapes and the rules as built. The options
the brainstorm and two reviews rejected are in the pull request that brought
it ("Spaces as groups of devices").

### The model

The user's words: a space works like a group chat for devices.

1. A device has a key. No other kind of key exists.
2. A space is a list of devices. The device that makes a space is its first
   member.
3. A member adds and removes devices. The last member cannot remove itself.
   There are no admins.
4. A note is in one space. Only the members of that space get it and can
   read it.

It replaces §21 and §26 (trust for each device, approvals, pairing codes),
the presets of §5, and from §25 the one token, the mode "Not here" and the
detach of a note that moved away. "New notes" (below, 2026-11-21) replaces
the default space of §25 and the phone default "Sync new notes" of §13.6.

### Keys of a device (`crypto/keyring.js`, `crypto/sign.js`)

- X25519 (age) and Ed25519 (log signatures). With the switch "Ask for a
  passphrase at start" off, the default, both are non-extractable WebCrypto
  keys stored as CryptoKeys in the `keyring` settings row: no prompt, and no
  script can copy a key off the device. With the switch on, both secrets are
  age-wrapped with the passphrase, as before.
- A browser without WebCrypto X25519 or Ed25519 gets the switch forced on.
- A change of the switch makes a new device (new keys, new id, new device
  token, registered with `POST /api/devices/successor` under the old token).
  A non-extractable key cannot be wrapped later, and the server keys its
  member table by device id. While the device holds both keys it adds the
  new device to each of its spaces, takes the new keys, encrypts its notes
  and "Titles only" stubs again, then removes the old device.
- Each step of that change can stop (no network, a closed app). The new keys
  and token are stored before the server hears of them (`sync.successor`),
  and each step is safe to run twice: a stop before the new keys took over
  goes on at the next try of the switch (with the passphrase chosen at the
  first try); after it, each sync round goes on (`finishSuccessor`).
- The old keys and the ids of the notes still encrypted for them are stored
  too (`keyring.rekey`): an app closed half way still opens every note at
  the next start. A note leaves the list when it is encrypted again (in the
  window that owns its tab, for a `.age` file once it can be read), and the
  old keys go with the last one.
- The grid hides a device that a switch change replaced. The old key signs
  a `replaces` introduction for the new key (the device directory, below),
  so a device with no space in common shows one row too. A switch from
  before the directory has no such entry; there the log shape hides the old
  key (the old key adds the new one, the new one removes the old key). The
  grid never hides this device or a member of one of its spaces.
- A row from before (`v: 1`) asks its old passphrase once at start; where
  the browser can, the X25519 secret becomes a stored key, the Ed25519 key
  is made fresh (no log names the old one yet), and the device never asks
  again. Where it cannot, the device keeps the passphrase.
- A setting that holds a CryptoKey lives in the IndexedDB store `keys`,
  which has no key path (v8). WebKit refuses a CryptoKey in a store with a
  key path ("Evaluating the object store's key path did not yield a
  value", seen on an iPhone); `putSetting` picks the store.
- An iPhone stores a CryptoKey but gives it back unusable ("reading stored
  keys back" fails). There the switch offers readable keys, the user's
  choice: the same keys, unwrapped with the passphrase one last time and
  stored as strings (`readableIdentity`, `readableSigning`); the wrapped
  copies go. Same device, no successor, nothing encrypted again. Any code on
  the origin can read them, and a device backup holds them. The way back
  wraps the same keys with a new passphrase.
- "Where the browser can" is tested step by step with throwaway keys
  (`storedKeysProblem`): make, use, store in IndexedDB, read back, use
  again. The switch names the step that failed. No import is tested: an
  import is a step iOS Safari may refuse, and only the upgrade needs one,
  for the X25519 key (it falls back to the passphrase).
- The keyring record (§13.3) stays, as a list of device entries for names
  only. It decides nothing. Nothing signs it, so the device directory
  (below) and not this record decides which devices a grid shows.

### The space log (`crypto/spaces.js`)

An entry is JSON text, built once and stored and hashed as it is:

```
{seq, prev, op: create|add|remove|color, space, device, by, color?, sig}
```

`device` and `by` are entry keys (`vrtti-device`, id, name, recipient, sign
key, added time, one per line). `prev` is the lowercase hex SHA-256 of the
previous entry's text, null for seq 1. `sig` is the Ed25519 signature of
`by` over the label `vrtti-space-log` and every other field, one per line.

`replay(log, creator)` gives the members. An entry counts when its seq is
next, its prev matches, its author is a member at that point, its
signature verifies, and its op makes sense (no add of a member, no remove of
a non-member or of the last member). The first entry is a `create` of its
own author, and counts only for the creator this device pinned when it made
or joined the space. The replay stops at the first entry that does not
count. A removed device can still sign, but cannot place an entry before its
removal.

The server keeps the same member table from the same entries, in one SQLite
transaction with the entry (`server/Vrtti.Server/SpaceLog.cs`). It does not
check signatures; it checks seq, prev, membership and the last-member rule,
and refuses an entry whose `by` is not the caller.

### Server (`server/README.md`)

- Each device has its own token; the server stores its SHA-256. The server
  token (`VRTTI_TOKEN`) only registers a device (`POST /api/devices`).
- A device reads and writes only its own spaces and `keyring`: changes are
  403 for another space; a note, its history and a push are 404 when the
  note's current space is not the caller's.
- `keyring` holds one document, the keyring record, and the record lives
  nowhere else; it has no tombstone. Every device writes that space, a
  removed one too, and the plain-text check skips it. The client drops any
  other row there too.
- The server refuses plain text: content and `meta.sealed` must be armored
  age, and `meta` holds only `kind`, `enc`, `sealed` (`keyring` excepted).
- A row that moves a note stores `prev_space`; changes for the old space
  return the newest row of such a note, without content and sealed meta for
  a caller outside the new space. Its paging key is the seq of the move, not
  of its newest row: a later edit in the new space must not put it behind a
  page boundary that the next call starts after.
- The migration adds `prev_space`, removes `title`, `lang`, `langSource` and
  `spellOff` from the meta of old rows, and creates `devices`, `members`, `space_log`,
  `joins` and `introductions`.

### Join (`sync/client.js`)

A code is 10 characters of Crockford base32 (`K7MQ2-XWD4P`); the first 3
are the slot. The member sends the slot, `verifier = scrypt(code,
"vrtti-join-verify")` and the ticked spaces. The new device sends the slot,
the verifier, its entry, its token hash and `proof = HMAC(scrypt(code,
"vrtti-join-proof"), entry)`; five wrong verifiers end the join, and it
lives ten minutes. The member checks the proof at its next sync, adds the
device, and replies with its own entry, the creator of each space and the
recovery recipients, under `HMAC(scrypt(code, "vrtti-join-reply"), reply)`.
The new device checks the MAC with the typed code and only then pins the
creators. The member keeps the code in `sync.invites` until it answered.

**Invite (2026-11-20).** "Invite a device" wraps the code in one line to
paste: `vrtti-invite:` and base64url JSON `{v: 1, u: url, c: code, n: name,
s: {space: "tab" | "list"}}` (`encodeInvite`, `decodeInvite`). The protocol
above does not change; the invite only saves typing. The name pre-fills the
new device's setup, and it can still change it there, because a name cannot
change after setup (it is a line of the entry key). The modes default to
Titles only, and the new device can change them. They wait in `sync.joining`
and go into `sync.spaces` when the reply arrives, before the first pull, so a
Titles only space never opens its notes as tabs. While the invite dialog is
open, the member syncs every 3 seconds, so the join ends while the user
watches. The invite holds the code, so it is a secret for the code's ten
minutes. The URL and the code still work typed by hand.

**One story for a new device (2026-11-25).** The steps were spread over
five places in Settings and two different choosers. Now:

- *One way in.* "connect" (Settings › Sync) and "set up" (Settings ›
  Security) open one dialog (`askConnect`): one field for the invite or the
  code, a server field that shows only while the text is a code, and an
  option for the first device. A join that the server refuses comes back to
  this dialog with the reason and the typed values. `device.join` is gone.
- *The Join dialog* (`joinWith`) asks for the name, the modes and "New
  notes". "New notes" starts as Local only, also when the member uses a
  space: only the person points new notes at a space. The choice waits in
  `sync.joining` and `checkJoinReply` writes it, for a space the reply gave.
- *The wait is a dialog* (`waitForJoin`, `showProgress`) that reads
  `joinState()`. The join record has the time of the join, and while it
  waits the leader syncs every 3 seconds (`JOIN_POLL`) for 11 minutes, so
  both ends answer in seconds. The result goes to `sync.joined`. Closing
  the dialog does not end the wait.
- *The invite keeps its end.* A finished invite stays in `sync.invites`
  without its code, with the name the new device chose and the spaces it
  got (`inviteState()`), so the invite dialog can say "Phone joined" in
  any window. A locked member still asks `GET /api/joins` and marks the
  invite `used`: the dialog then asks for an unlock and does not say that
  the invite expired. The invite also carries `f`, the name of the member,
  for "Waiting for Desktop". An invite without it works.
- *Notices.* `announce()` raises a "notice" event in each window for what
  another device did: a device joined, this device's join ended, a member
  added this device to a space (`adopt`), this device lost a space
  (`lose`, not when the person left it here). `main.js` writes the
  sentence into the status bar. A tick in the grid shows a line below the
  grid, because the result is on the other device.
- *A typed code* gives each space the mode Titles only, as an invite and
  `adopt` do. Before, such a join had no modes, and the default of
  `modeOf()` opened every note as a tab.
- *Stop, and sync again.* "Stop syncing" deleted the server and the token,
  and its text said that the device joins again with a code. That join
  failed: the device id stays, and the server refuses an id that it knows
  (409). "Stop" never removed the device from the server or from a space,
  so the token is all that is missing. `disconnect()` now keeps the server
  and the token in `sync.stopped`, and the connect dialog offers "Sync
  again with <server>" (`resume()`). An invite for another server still
  works there, and `saveConfig` then drops the kept token. To take a device
  out of a space, untick it in the grid on another device.
- The user decided against a link and a QR code for the invite: an app on
  the Home Screen of an iPhone has its own storage, so a link from the
  camera would join Safari and not the app.

**No space, and a later add (2026-11-21).** An invite may tick no space:
the device joins the server only. Both ends vouch for the other in the
device directory (below): the member after the proof check, the new device
after the MAC check. Before this, a device learned a space only by making
it or from its join reply, so a grid add never reached the added device.
Now `pullLogs` looks at each space the server lists with no log here
(`adopt`): it pulls the log, replays it from the creator in its first
entry, and takes the space only when a known device signed the add of this
device. That signature covers the hash of the entry before it, so it fixes
the chain back to the creator; a log the server made up has no such
signature. An adopted space starts as Titles only. A device that knows no
one in the chain refuses the space, and the user adds it from a device it
knows.

### Device directory and New notes (2026-11-21)

The server holds one list of introductions, `{device, by, replaces, sig}`
(table `introductions`, `GET` and `POST /api/introductions`): device `by`
vouches for `device`. `sig` is the signature of `by` over `vrtti-vouch`,
`device`, `by` and `replaces` or "", one per line (`vouch`,
`checkIntroduction` in `crypto/spaces.js`). The list only grows. Every
device reads all of it; a device writes only as itself, and only for a
registered device. The server does not check signatures; each client drops
an entry that does not verify. The known devices of a device are itself,
every device its space logs name, and each device that an introduction
from a known device names, until nothing changes (`knownDevices`). The
grid rows are the known devices, and `adopt` trusts them. A device vouches
at a join (both ends), for each member of its space logs after a pull
(this also moves an older install onto the directory), and at a
passphrase switch (`replaces`, signed by the old key and sent while the
device still has the old token). It stores its introductions in
`sync.introductions` first and sends them later, so a join member stays
known while the send fails. A locked device writes none, and a join reply
waits in `sync.joining` until the unlock. After a switch, the new key
also vouches for the old key, so a device in no space still knows the
devices its old key knew. The order of a sync round is: the join reply,
the introductions, the logs (with `adopt`), the joins of this device's
invites, the end of a switch, then the send. An introduction gives no space: a
known device gets the notes of a space only when a member adds it there.
A stolen device stays in the directory; the user removes it from each
space. A server with no `/api/introductions` (an older build) works as
before, and Settings › Devices asks for an update of the server.

"New notes" (`sync.newNotes`, `{space: string | null}`) is one setting for
each device: Local only (`null`) or one of its spaces. With nothing stored,
new notes stay local, and `defaultSpace()` has no fallback. Only the user
changes it; a join, an adopted space and a new space do not, so a space
another device adds this one to never takes its new notes. When the device
leaves that space, the setting goes back to Local only. An install from
before keeps what it had: the space that "Sync new notes" sent new notes
to, else Local only. The "Sync to" items of a note's menu list the New
notes space first. "Sync every open note" with Local only asks for a space
in a dialog. On a device with no disk (a phone, a browser with no File
System Access API), Settings › Spaces explains under New notes, while it is
Local only, that a local note lives only in this browser. The first note
that the user makes there with `buffer.new` shows the same text once, in a
dialog with "Open Settings" and "OK".

### Notes (`model/docs.js`)

- `enc.preset` is `space` for every synced note, with `spaceSeq`, the log
  position its recipients came from; `this-device` for a `.age` file and a
  local note. IndexedDB v7 turned `all-devices` into one of the two.
- A note that starts to sync is encrypted at once, also when empty
  (`sealForSpace`). A note that leaves sync (a `detached` mark, a restore from the
  trash, a conflict copy) turns back into plain text (`toLocal`).
- Sealed meta: `meta.sealed` is one age blob for the same recipients, with
  `{line, origin, title?, lang?, langSource?, pin?, spellOff}`. `spellOff`
  is always sent; a missing one keeps the device's own. `line` is the first
  line, the row's title; `record.firstLine` keeps it on the device. A device
  that is locked keeps `record.sealed` and opens it at the next unlock.
- Re-encryption follows the log position: a note with a lower `spaceSeq`
  than the device applied is encrypted again; a higher one is left alone
  (the device is behind). A re-encryption push is marked `rewrap`, so a 409
  on it takes the other member's row without a conflict copy. Notes held as
  "Titles only" are fetched, encrypted again and pushed by the client.
- A device that loses a note (a move to a space it is not in, its removal,
  a space the server no longer gives it, a space from before the upgrade
  that it did not join and that has a member) puts its copy into the local trash
  (`store.trash`, the whole job: copy of unsent text, tab, active note).
- "Move to <space>" encrypts the note for the new members and pushes it with
  the new space.
- A device in no space makes local notes. A device whose New notes space is
  Local only, or a space it left, makes local notes too.

### Look, PIN, backup

- A synced row has a thin bar in its space's color (`::before`, because the
  drag marks use `box-shadow`); the hover says the space and the origin
  device. The cloud mark is gone; the lock mark means the PIN lock. The
  palette is Mariana; a space takes the first color not in use, and a
  `color` entry changes it.
- PIN (`ui/pin.js`): one PIN per device, a salted PBKDF2 hash in settings.
  `record.pin` marks a note (sealed for a synced one). A locked note shows
  its title or "Locked note", no preview, no search hit; "Copy text" and
  "History…" ask the PIN. The right PIN opens all locked notes in every
  window; they lock again at start and after five minutes with every window
  hidden, also when the timer slept (a phone in the background, a laptop
  lid): the wake checks the gap first. Five wrong PINs make the pad wait 30
  seconds, also across a reload. The mark syncs and the PIN does not: a
  device without a PIN chooses one before a locked note opens. "Lock with
  PIN" takes the text off the screen at once, also in other windows; a
  rename asks the PIN first. A guard for the screen, not encryption.
- Backup (`model/backup.js`): each note of a space, from the server or the
  device's newer text, and the notes the server has not got yet, into a picked folder as `.md` or armored `.md.age`
  (this device and the recovery key). Names are the title with the
  characters Windows forbids as `_`; a clash without case adds a part of the
  id. Desktop shell and Chromium only.

### Upgrade

Old and new clients do not work together. A device whose config holds the
server token of the time before asks at start whether it is the first device
or joins with a code. The first device registers with a new server token,
lists the spaces with rows and no member (`GET /api/spaces/unclaimed`, only
for a device registered with the server token) and claims them; it pulls
them whole, encrypts each plain note, pushes it and purges the readable old
versions (`store.sealSynced`). A synced file stops syncing instead of being
renamed to `.age` without a question. An encrypted note from before arrives
with `all-devices`; the pull makes it `space` with `spaceSeq` 0, and the next
pass encrypts it for the members, with a sealed meta of its first line.

A device that joins after the upgrade loses the old spaces it did not join
(its notes there go to its trash) once the join reply arrived and the space
has a member. An unclaimed space stays, so the first device can still take
it over.

### Limits that stay

- The server sees note ids, space names, sizes, times, the device of each
  change, and the keyring record (device names and member lists).
- A device that someone takes over can change its own spaces: add and
  remove devices there, and lock the user's other devices out of them. It
  cannot touch other spaces.
- A person who controls the server during a join can guess the 35 secret
  bits of a code offline from the verifier; each guess costs one scrypt run,
  and the code lives ten minutes.
- The server can hide the newest entries of a log, for example a removal.
  It cannot change or reorder entries.
- A removed device keeps the copies and old versions it got before.
- Whoever has the server token can register a device and make spaces; that
  device is a member of no other space.
- After a change to "Ask for a passphrase at start", the old keys stay on
  the device without a passphrase until the last note is encrypted again: a
  non-extractable key cannot be wrapped. A `.age` file that the browser may
  not read keeps them there until it can. An old key that the browser would
  not import as a CryptoKey is a string; a device without a passphrase
  stores that string too until then, so a restart cannot lose the notes it
  alone opens.
- The keyring record is written by every device, a removed one too. It
  gives names only: a device that no known device names shows the name the
  record says.
- A device that someone takes over can vouch for any key. That key shows
  in the grids of the user's devices, and it gets no space until a member
  adds it. The server can hide introductions; then a device does not show
  in a grid, and no device gets a space.

### Gate

`dotnet test` in `server/` (70 tests: tokens, access, the keyring rule, the
log rules, joins, successors, the move rule and its paging, the history
filter, the migration, the model routes). `node --test
tests/*.test.mjs` (the log replay, the join code, the re-encryption rule,
the keyring record, backup names). Playwright against `dotnet run`, two to
three browser contexts as devices, in three scripts: the join, the
dev device and `personal`, moves, a removal, restart without a prompt,
Stop syncing, the grid and the bars; Titles only and its re-encryption, the
PIN pad and its wait, the backup in OPFS, the passphrase switch and the
prompt after it, one row for the switched device, the old keys gone; a
device without a PIN; the upgrade from a v1 keyring and a server-token config
with plain rows, an encrypted row the device never held, and a dev machine
that joins only `dev-work`. 82 checks, all green on 2026-11-20. The scripts lived in
the session scratchpad and die with the sandbox.

## 28. Note lifecycle, sidebar redesign, and Space Windows (agreed 2026-11-22)

Closing a tab used to leave every note in `Recent` forever, mixed local and
synced notes together, offered no explicit delete action for non-empty notes,
and kept opened `Titles only` notes on disk permanently. Trash sat inside
Settings › Storage, and all `Titles only` spaces shared one `From server` list.

This change separates close from delete, splits `Recent` from per-space
drawers, adds zero-confirmation delete workflows on desktop, brings Trash into
the sidebar, adapts phone mode (Mode B), and adds dedicated desktop Space
Windows. No server (`server/`), Tauri shell (`src-tauri/`), or IndexedDB schema
version changes are required (IndexedDB remains v8 with optional record fields).

### Data model additions (`storage/idb.js`, `model/lifecycle.js`)

- `BufferRecord.closedAt?`: timestamp stamped in `close()` and on dissolve of
  local tabs; cleared in `reopen()`, `restore()`, and `clearClosedAt()`.
- `BufferRecord.originSpace?`: space name recorded whenever a synced note
  enters Trash (explicit `Move to trash`, remote `deleted`, or `loseSpace`).
- `SyncState.priorDirty?`: whether unsent local edits existed before an offline
  user trash queued `tombstone: "deleted"`.
- `SyncState.forget?`: internal marker on a `detached` tombstone produced by
  `Remove from list` on a synced file so `afterPush()` removes the hidden row.
- `RemoteStub.pin?`: PIN lock mark kept on stubs so stub rows render 🔒 and
  never leak a first line.
- `WorkspaceRecord.space?`: space name owned by a dedicated desktop Space
  Window.
- `WorkspaceRecord.initSpace?`: set on creation of a Space Window and cleared
  on its first boot once tabs and server stubs are claimed, so reloads keep the
  user's open tab set.
- `model/lifecycle.js` holds pure helpers (`RECENT_KEEP`, `TRASH_KEEP`,
  `spaceBadge`, `isRecentExpired`, `stubTitle`, `daysLeft`).

### Lifecycle rules (`model/docs.js`)

- **Close (`Ctrl+W` / `Alt+W`, `×`, phone swipe-left):** always local and
  instant. Empty scratch notes still discard immediately. Local scratch notes
  and local files stamp `closedAt` and enter `Recent` (`recentBuffers()`).
  Synced notes leave `Recent` and appear in their space drawer
  (`closedSpaceBuffers(space)`).
- **30-day `Recent` expiry (`stampMissingClosedAt`, `expireOldRecent`):** on
  first launch after upgrading, closed local records without `closedAt` receive
  `closedAt = now` so existing `Recent` archives start a fresh 30-day window
  instead of expiring from `updatedAt`; detaching a closed synced note also
  resets `closedAt = now`. `expireOldRecent()` runs before `emptyOldTrash()` so
  notes older than 30 days enter 30-day Trash rather than deleting outright.
  Clean closed local file links older than 30 days forget their IndexedDB record
  and handle without touching disk. Any record with `file.unwritten` is skipped.
- **`Titles only` body drop (`demoteToStub`):** closing or dissolving a clean
  non-file synced note in a `list` space writes its `RemoteStub` first and then
  forgets the local buffer record. Dirty notes stay cached until `afterPush()`
  lands, then demote automatically.
- **PIN stub privacy:** `stubTitle({ title, line, pin })` returns only an
  explicit user `title` (or `""`) when `pin` is true. `applyStub()`,
  `unsealPending()`, and `demoteToStub()` all call `stubTitle()` and preserve
  `stub.pin`, so a PIN-locked note never leaks its first line even when closed
  while the PIN is unlocked.
- **Explicit `Move to trash` / `Remove from list` (`trashBuffer`, `trashRemoteStub`):**
  no confirmation dialog; 30-day Trash is the safety net.
  - Local scratch notes set `trashedAt` and close their tab.
  - Synced notes set `trashedAt`, `originSpace`, `sync.priorDirty`, and
    `sync.tombstone = "deleted"`, keeping a 30-day Trash copy on the deleting
    device and on member devices holding a local record; `Titles only` devices
    holding only a stub drop the stub.
  - Unopened `Titles only` stubs fetch the document while online so the
    deleting device keeps a 30-day Trash copy before pushing `deleted`; offline
    refuses with a status notice.
  - File-backed notes never delete files on disk. `Remove from list` forgets
    the record and handle (pushing `detached` first if synced). Records with
    `file.unwritten` are blocked everywhere (`rowMenu`, Delete mode,
    `Shift+click ×`, `doc.trash`) with `"Unsaved text is not on disk; reconnect
    or Unlink file first"`. The `rowMenu` hint says it shorter (`"Text not on
    disk. Reconnect or unlink."`), because a menu hint has one line.
  - Trashing or permanently deleting a PIN-locked note asks the PIN first.

### Offline sync state machine and Restore (`model/docs.js`)

`docs.js` separates `emptyDiscard` (`tombstone === "deleted" && !trashedAt`)
from `userTrashed` (`tombstone === "deleted" && trashedAt`):

- `dirtyRecords()` includes `userTrashed` tombstones. When `afterPush()` lands
  a `deleted` tombstone, `userTrashed` strips `record.sync` and stays in 30-day
  Trash, while `emptyDiscard` (including offline `Delete permanently`) calls
  `forget()`.
- Concurrent remote `deleted` on a `userTrashed` record skips conflict forking
  and settles the record into local 30-day Trash.
- Concurrent newer remote `text` on a `userTrashed` record wins over the unsent
  offline delete: clears `trashedAt` and `originSpace`, adopts the remote
  revision, and routes the note back to its live Space Window, `Open` (`tab`),
  or space stub (`list`).
- Settled local Trash (`trashedAt && !sync`) ignores incoming remote changes.
- **`Restore to <space>` (`restore(id, { toSpace: true })`):** while offline
  (`userTrashed`), cancels the pending tombstone in place and restores
  `sync.dirty = priorDirty`. Once settled (`!record.sync`), decrypts the copy,
  mints a fresh UUID `docId`, calls `sealForSpace()`, opens it in `Open`, and
  forgets the old trashed id. Minting a fresh `docId` eliminates the 409 loop
  against the old server tombstone.
- **`Restore as local` / `Restore` (`toSpace: false`):** writes a fresh UUID
  local copy into `Recent` (so a later `Sync to <space>` pushes cleanly without
  409). If an offline `deleted` tombstone was still pending, the old record
  becomes a hidden empty tombstone so the delete still reaches the server.
- **`Delete permanently` (`deleteForever`):** removes settled Trash immediately
  or converts an offline pending delete into a hidden empty tombstone.

### Desktop sidebar redesign (`index.html`, `app.css`, `ui/menu.js`, `ui/sidebar.js`, `ui/settings.js`)

- **Top `#open-actions` (6 buttons):** `search`, `file`, `folder`, `window`,
  `view`, `delete` (trash-can icon). Labels collapse to icons via `@container`.
- **Zero-shift Delete mode:** clicking `#act-del` adds `#sidebar.delete-mode`
  (2px inset red edge), shows `#delete-pill` inside the fixed-height
  `.heading-row`, and swaps `Open` row `×` buttons for same-sized red trash
  icons (0px layout shift). Clicking a trash icon or pressing `Ctrl+W` /
  `Alt+W` moves the note to Trash. Exits on `Escape`, second toggle click, pill
  click, editor text edits (`editorEvents` `docChanged`), or reload.
- **`Shift+click ×`:** holding `Shift` tints `×` red on hover and moves the
  clicked row to Trash instead of closing.
- **Stay-open `View` space filter:** per-window in-memory filter over `Local &
  files` and spaces, with checkboxes, open counts, hover `only`, and header
  `Show all`. Highlights `#act-view` in caret orange and shows `(visible/total)`
  beside `Open`. Creating, reopening, moving, or restoring a note in a hidden
  space auto-unhides it. Closing or trashing the active tab prefers the next
  visible tab (`store.setVisibleFilter`).
- **Bottom icon bar and single shared drawer:** replaces stacked `#recent`,
  `#fromserver`, and `#sidebar-settings` with `#bottom-bar` (`Recent` |
  colored space initial badges from `spaceBadge()` | `Trash`, `Settings`) and
  one `#bottom-drawer` capped at 50% height with a 2px accent border. Empty
  `Recent`, empty spaces, and empty `Trash` hide from the bar. Drawer rows
  offer hover trash (in `Recent`/space drawers) or hover `↩` restore (in
  `Trash`), plus `⋯` menus on all rows including stubs and trashed notes.
  Trashed notes have no read-only editor preview. `Deleted notes` is removed
  from `Settings › Storage`.

### Phone Mode B (`app.css`, `ui/sidebar.js`)

- Swipe-left on `Open` remains Close only. Delete mode, `View`, `Settings` gear
  in the bottom bar, and Space Windows stay hidden on phone.
- `#bottom-bar` sits directly above `--list-bar` with 44px touch targets and
  count badges for non-empty `Recent`, space badges, and `Trash`.
- Tapping a bottom bar icon switches `#sidebar-scroll` full-screen into
  `#phone-view` with a `← Open` header button and arms `watchBack` so Android
  Back returns to `Open` before closing the note list. Unopened server stubs
  render as single-line rows tagged `server` and fetch on tap; tapping a Trash
  row opens its `⋯` restore/delete menu.

### Dedicated Space Windows (desktop only; `model/workspace.js`, `model/docs.js`, `main.js`, `ui/desktop.js`, `ui/title.js`, `ui/sidebar.js`)

- Clicking the space drawer's `Open in new window` icon runs
  `workspace.openSpace(space)`. If a live window already owns `space`
  (`workspaces.spaceOwner(space)`), it focuses that window instead of opening a
  second one.
- Otherwise `workspace.openSpace` creates a workspace record with
  `initSpace: true` and calls `openWorkspaceWindow` synchronously inside the
  click gesture so popup blockers never refuse it, rolling back immediately if
  the window fails to open without touching the caller's tabs.
- On its first boot (`initSpace: true`), the Space Window claims open tabs of
  `space` from surviving windows via `claimSpaceTabs()` (which flushes and
  releases them first so `resolveDoubleTake` sees no overlap), clears
  `initSpace`, runs `store.start()`, and fetches remaining server stubs in the
  background (`fetchSpaceStubs()`). Later reloads keep the user's open tabs
  without re-fetching stubs the user closed.
- Inside a Space Window: the sidebar shows `#space-banner` and hides `#act-view`;
  the window title reads `<buffer> (<space>) - vrtti`; `+` / `Ctrl+N` creates
  notes in `workspace.space` (overriding `New notes`); `Ctrl+Shift+F` searches
  every tab of the space; incoming remote changes for `space` route straight to
  the live Space Window even for `Titles only` spaces.
- Closing the Space Window dissolves the workspace (`finishDissolve`), returning
  notes to the space drawer and demoting clean `Titles only` notes back to
  stubs without cluttering Main. Quitting the desktop app keeps the workspace
  record; `ui/desktop.js` guards `reopenAtLaunch()` with `!record.space` so a
  Space Window is never dissolved for starting with blank tabs. Losing a space
  in `loseSpace()` dissolves and closes its Space Window.

## 29. Spellcheck settings: rule switches, My words, and their sync (agreed 2026-11-24)

Harper ran with no settings, so its 814 default rules were all on and a blue
mark such as "This sentence is 51 words long." could not be dismissed. A
correct word that no dictionary has ("vrtti") stayed red. This section adds a
switch for each Harper rule, a word list of the user ("My words"), quick
buttons on a mark, one device switch, and the sync of the first two to all
devices.

### What the user sees

- **Settings › Editor › Spellcheck rules and words** opens the Spellcheck
  page, a second view inside the Settings panel (`ui/settings.js` `openSub`,
  `ui/spellpage.js`). "← Settings", Escape and Back on a phone go back to the
  rows first. The strip of section buttons of a narrow panel is hidden while
  the page is open: it belongs to the rows.
- **The focus stays on the page.** A switch, a × or "Reset to defaults" can
  remove the control that has the focus. The page then gives the focus to
  the control that took its place, or to the section of that part
  (`holdFocus()`). From `<body>`, Tab would go to the editor behind the
  panel. The section and not its text field: a field that gets the focus
  after a tap opens the keyboard of a phone.
- **Rules**: a search over names and descriptions, Harper's 15 groups, a
  switch for each of the 823 rules, "823 rules · N changed" (a click shows
  only the changed rules) and "Reset to defaults" (the rules only). The
  groups, names, descriptions and defaults come from harper.js at run time
  (`ruleCatalog()` in `editor/spellcheck.js`, built by `editor/spellrules.js`
  in the worker, op `catalog`), so the app keeps no list of rules. A rule
  shows as its identifier with spaces (`displayName`).
- **My words**: one field filters and adds, the words stand in columns, a ×
  removes one, and "Edit as text" takes a paste of many words (split at
  spaces, commas and line ends). A word covers its forms with capital letters
  and no other ending.
- **Quick buttons** in the three places where a mark shows its fixes (hover
  tooltip, Ctrl+. menu, phone box): "Add to my words" on a red mark and on
  the blue "Czech without diacritics" mark, and `Turn off "<Rule>"` on a blue
  mark of a Harper rule. The status bar shows a notice; there is no Undo.
- **Settings › Editor › Mark Czech without diacritics**: a device switch
  (`vrtti.spellcheck.plain` in localStorage). Off, such a word is accepted and
  gets no mark; it does not turn red. It is the app's own mark, not a Harper
  rule, so it is not on the Spellcheck page and does not sync.

### The record

The rule switches and the words live in one hidden buffer record with the
fixed id `shared-settings` and the kind `shared-settings`, written through
`putSystemRecord()` like the keyring record and hidden by the same test
(`isSystemRecord()` in `model/lifecycle.js`). A record, not localStorage,
because it syncs on the existing path and reaches the other windows on the
existing `buffer` message. It is plain JSON on the device, like every setting.

```
{ v: 1,
  rules: { LongSentences: { on: false, at: 1795556131000 } },
  words: { vrtti: { word: "vrtti", at: 1795556131000 } } }
```

- Each entry carries the time of its last change (`at`).
- `on: null` means "Harper's default". A switch writes `null` when the new
  state equals the default, so "N changed" counts the entries that are not
  `null`.
- A word is keyed by its form in small letters (`wordKey`). A removed word
  keeps its entry with `gone: true`.
- Nothing is ever deleted. Without the entry of a removed word or a reset
  rule, the older copy of another device would bring it back in a merge. An
  entry is about 50 bytes.
- The two maps are plain objects with keys from outside (a typed word, a
  name in a revision of another device). The module reads and sets an entry
  through `entryOf()` and `setEntry()`, which see own properties only. A
  plain lookup found `Object.prototype` for the words "constructor" and
  "__proto__", and "My words" could not take them.
- **Two windows.** The record has no owner window: each window writes it,
  and the window that syncs writes it after a push and a pull. A copy from
  another window is not taken as it is (the rule for the keyring record):
  `adoptFromWindow()` merges it with the copy of this window
  (`joinCopies()`). The entries merge as between devices, the sync state
  comes from the copy with the newer revision, and the result is dirty when
  it holds an entry that this copy lacks. A replace took a switch back when
  the user made it in the moment when another window stored the answer of a
  push.

`model/spellsettings.js` holds all of this as pure functions, so
`tests/spellsettings.test.mjs` runs it in Node.

### How the settings reach the checkers

`main.js` hands the settings to `editor/spellcheck.js` (`setShared`) at the
start and on each `shared-settings` event of the store: a change in this
window, in another window, or from a pull.

The checkers run in `editor/spellcheck.worker.js`, and on the main thread
only where a browser has no workers. The main thread sends the settings to
the worker ahead of each request whose answer depends on them
(`sendWorkerConfig`, op `config`): the map of changed rules, the keys of the
words, and the device switch for Czech without diacritics. It sends them on
demand and awaits the answer, so the worker never lints a text with the
settings of a moment ago, and the worker thread does not start at each app
start. It notes what it sent before the answer comes: a second pass that
starts in between (a switch clicked twice) compares with what the worker is
about to have. The worker applies the rules to Harper, keeps the words and
the switch for `judge()`, and drops its cached paragraphs. When the rules
changed it also drops the cached fixes of single words, because they come
from a Harper lint and follow the rules. The fallback path on the main
thread does the same steps in place.

A pass of the worker cannot overlap a `config` message. Each wait of a pass
is a call into Harper, and Harper answers without leaving the task, so the
pass ends before the worker reads its next message. A pass that learns to
give way in the middle (to drop a stale request sooner) must then check the
settings again before it caches a paragraph.

- **Rules.** Harper's `setLintConfig` replaces its whole map on each call and
  runs a missing rule at its default. So the call always gets the complete
  map of changed rules (`lintConfig`), after the engine loads and after each
  change.
- **Words.** The app filters the marks itself. `judge()` (`editor/mixed.js`)
  answers "ok" first for a word of the list, and a red Harper mark on one
  word of the list is dropped. Harper's own dictionary (`importWords`) is not
  used: it covers the rule SpellCheck only, it does nothing in a note with
  English off, it has no removal of one word, and each window would have to
  load the list into its own engine. The price: a word of the list is never
  offered as a fix for a typo.
- **The rule of a mark.** A Harper lint does not name its rule. The pass
  calls `organizedLints()`, which returns the same lints by rule, and each
  mark that the worker returns carries `rule` for the "Turn off" button.
- **The quick button** is the last entry of `diagnostic.actions` with
  `quick: true`. The main thread adds it (`withQuick`), because an action is
  a function and reaches into the app. The three places read that list as
  before; the limit of five fixes and the text "No suggestions" count the
  fixes alone.

### Sync to all devices

The settings belong to the user, not to a space, and the app has no user
account. One thing already reaches every registered device, whatever its
spaces: the keyring space (§13.3, §27). The settings record is the second
document there.

- **Server.** `POST /api/docs/{id}/revisions` accepts two ids in the space
  `keyring`: `keyring` and `shared-settings` (`SpaceLog.SettingsDoc`). The
  keyring record still skips the plain-text check. The settings do not: they
  must be an armored age file, because the words come from the notes. No new
  table, endpoint or environment variable.
- **Readers.** `pushPayload()` encrypts the JSON with `codec.encode()` for
  the known devices (`knownRecipients()` in `sync/client.js`, the recipients
  of `knownSet()`): the devices of the grid in Settings › Devices. The
  recovery keys are in every recipient set of `keyring.recipientsFor()`, so
  they read the settings too.
- **Merge.** `applyRemoteSettings()` handles a pulled row and the `current`
  of a 409 alike: decrypt, `mergeSettings(local, remote)` (the newer entry
  wins for each rule and each word), store. The record is dirty when the
  merged text differs from the remote merged alone, as with the keyring
  union. There is never a conflict copy. The times are the clocks of the
  devices, so a device with a wrong clock can win by mistake (accepted).
- **A new device.** The list of readers travels inside the encrypted text
  (`readers`, the sorted recipients), because an age file hides who can open
  it. A device keeps the list of the server's current revision in
  `sync.readers`: the list of the revision it pulled last, or of its own last
  push. Before each push round `refreshSharedSettings()` marks the record
  dirty when a known device is missing from that list, so the next push
  encrypts for it too. Without this a new device could not read the settings
  until the user next changed a rule or a word. The test is "is a subset",
  not "is equal": a device that knows fewer devices than the sender must not
  push a copy that leaves the others out. A join costs one revision (measured
  in `tests/e2e/spellcheck-sync-e2e.test.mjs`).
- **A revision this device cannot read** (a locked device, or a device the
  sender did not know yet) is kept in `record.unread`, because the pull
  position moves past it. It merges after the unlock or at the next round.
  While the device is locked or in the middle of its join, it pushes nothing
  for this record (`pushable()` in `sync/client.js`): a push would go on top
  of a revision whose entries it does not have, and a new device in the
  middle of its join would push an empty copy that only it can read. Its own
  changes stay dirty and go out with the merge, as one revision.
- **A revision that no wait opens.** An unlocked device after its join can
  still hold a revision that none of its keys opens: the sender was lost
  before it knew this device, or a removed device encrypted for itself
  alone. Such a device pushes a change of the user on top of that revision,
  and the accepted push drops the kept revision (`sharedSettingsPushed()`).
  Held back, the settings of this device, and of each device that joins
  through it, would never sync again. A sender that is alive has the
  entries of its revision and merges them into the next one. The device
  pushes only a change of the user, never an answer to the revision alone:
  two devices that do not know each other would answer each other without
  end.
- **A change of the passphrase switch** (§27) opens a kept revision with
  the old key before the new key takes over (`changePassphraseSwitch()`).
  A revision that another device encrypts for the old key later waits for
  that device, which sends it again for the new key, as a note does.
- **An older client** drops the second document of the keyring space (its
  `applyRemote` accepts only the keyring id there). **An older server**
  answers 400 with the sentence "only the keyring document lives in keyring";
  the client then stops pushing the settings until the next start of the app
  (`settingsRefused`), and the Spellcheck page says that the settings stay on
  the device. Without the stop, every round would fail and the status bar
  would read "sync failed". Any other 400 is an error like every other.
- **Limits.** A device that was removed from every space still receives the
  settings and can still write them: the server cannot remove a device. It
  gets the rule switches and the words, and no note. Taken over, it can
  change the rules and the words of the other devices (an entry with a
  later time wins the merge), and it can stop their sync by a push of an
  unreadable revision after each push of theirs. The server keeps every
  revision of the settings; a revision is a few kB.

### Not built

A button that ignores one single mark (Harper's `ignoreLint`), a choice of
the English dialect (Harper stays American), the words of the list as fixes
for a typo, and the sync of any other setting.

## 30. No answer: time limits and the start watch (2026-11-25)

On 2026-11-25 the Windows shell showed an empty window after a restart. One
stored file handle was a real WebView2 handle from before §17, and
`queryPermission()` on it gave no answer and no error. `store.load()` awaited
that call, so `start()` never reached the mounts. No note was lost. §17 has
the repair for that handle (the shell gets a stand-in). This section is about
the class of the defect.

**The class.** A promise that never settles runs no `catch` and no `finally`.
The code has many guards of the form "one at a time": `running` in
`sync/client.js`, `watching` in `model/docs.js`, `refreshing` in
`model/folders.js`. Each clears its flag in a `finally`. So behind a call
with no answer the flag stays set, the function stops until a reload, and
nothing says so. The error paths were good already: a failed read shows
"File not available", a failed sync shows an error and the next poll asks
again. Only "no answer" went past them.

**The rule so far.** Two kinds of call that leave the page have a time
limit. `model/timelimit.js` holds the limits in `LIMITS` and two tools:
`withTimeLimit(promise, ms, what)` for a call that nothing can stop, and
`limitSignal(ms)` for `fetch`. Both end in a `TimeoutError`.

- **A request to the sync server:** `request()` in `sync/client.js`, 60 s,
  and 5 minutes for a paragraph to the model. The signal stops the request
  and also covers the read of the body. The round ends as "no answer from the
  server", its flag clears, and the next poll asks again. A connection that
  drops mid-request took the same path before.
- **`queryPermission()` on a browser handle:** `queryState()` in
  `storage/fsa.js`, 3 s. It is short because `store.load()` and
  `folders.load()` await their stored handles (in parallel per store) before
  the first mount. No answer counts as "prompt": the row gets the reconnect
  mark, as for a grant that the browser took back. `ensurePermission()` does
  not go on to `requestPermission()` for such a handle: a request waits for
  the user and can have no limit, and on a handle that does not answer it
  would hold the save that asked. `false` sends that save to `failWrite()`,
  which keeps the text in the row (`file.unwritten`, §23).
- **A read on a handle that gave no answer to its query** is refused with
  `NotAllowedError` (`refuseSilent()` in `storage/fsa.js`), the way a browser
  refuses a read on a handle with no grant. `getFile()` on such a handle
  gives no answer either: without the refusal the app started, the tab of
  that file stayed empty with no message, and the external-change pass
  waited behind the read for ever. The tab now says "File not available
  (permission needed)".
- **A handle that gave no answer is not asked again for 5 s**
  (`LIMITS.silentFor`), counted from the last refused read. This memo is
  what makes the refusal safe. `adoptRemote()` takes a stat that failed to
  mean "the write fails the same way" (see the next part). The memo holds
  that up: `ensurePermission()` in front of the write gets "silent" from the
  memo and sends no write. After the memo the handle is asked again, and a
  handle that answers is read as before.

The limits are an object, so an e2e test shortens `LIMITS.request` on the
page's own module instance, and no caller has a test hook.

**A disk read or write has no limit, on purpose.** The first draft of this
work gave `disk_stat`, `disk_read`, `disk_list` and the browser `getFile()`
a limit of 30 s, on the idea that a late answer to a read changes nothing. A
trace of the callers showed that the idea is wrong where a read guards a
write:

- `adoptRemote()` and `applyRemote()` take a stat that failed to mean "the
  write fails the same way", and then write with no check of the file time.
  A stat that only ran out of time breaks that: the write can land and
  replace an edit that another program made.
- The reconnect in the shell reads the picked file after it drops
  `file.mtime`. A read that runs out of time there leaves a record that
  writes over the picked file at the next keystroke.
- A browser handle stats the file after each write. When that stat runs out
  of time, the write counts as failed, and the next save takes the app's own
  write for a change from another program and makes a conflict copy.
  `encrypt()` and `decrypt()` have the same stat after their write.

A write has the mirror problem: it can land after its limit, and the retry
then finds a newer file time than the record holds. So the guards behind a
disk call (`watching`, `refreshing`, a sync round with a pull that writes a
file) still stay set when the disk gives no answer. The status bar says so
for a save (below). A limit for disk calls needs a rule at each of those
callers first; "Not built" has it.

**The start watch.** An inline script at the top of `index.html` starts a
timer of 10 s. `main.js` calls `vrttiBoot.done()` after `store.start()`, and
`vrttiBoot.failed()` when `start()` rejects. When neither comes in time, the
page shows "vrtti did not start", says that the notes are on this device and
that an uninstall is the wrong step, and offers "Load the newest build". The
button does what Debug > "Force update" does in the shell (§15): it
unregisters the service worker, deletes the caches, and loads the page again
with `?fresh=`. It keeps the other parameters, so a Space Window stays that
window. The message goes away by itself when a slow start completes.

- The script is inline, first in the head, and imports nothing. A missing
  file in a deploy stops `main.js` before its first line, and a watch inside
  the module graph would stop with it. It uses system colors for the same
  reason: no rule of `app.css` may be needed.
- It covers every cause, also one that nobody knows yet. Two known ones have
  no limit of their own and rely on it: an `openDb()` that an old window
  blocks (§14.1), and `navigator.locks.query()` in `redirectIfDuplicate()`.
- The phone has no Debug menu. The button is its only repair path.

**The save sign.** The status bar showed "…" for a save that never ended,
the same as for a save in progress. Now `stateSign()` turns it into "not
saved yet", as a problem, when the status stays "…" for 5 s after the last
keystroke. The count starts again at every keystroke: the debounce saves
nothing until a pause, so a count from the first "…" would warn a fast
typist in the middle of a sentence. `persistNow()` counts its open saves in
`saving`, and `activate()` reads the count, so a switch to another tab and
back does not turn the sign into "✓" while the save is still out. The sign
is in the status bar only, and phone mode hides that bar.

**Database deletes.** `deleteBuffer`, `deleteWorkspace` and `deleteHandle`
had no `onabort`. A transaction that aborts with no request error fired
neither of their handlers. Every put had the line already.

### Not built

- **Time limits for disk calls.** The callers above must first tell "no
  answer" from "failed". A stat with no answer before a write means "do not
  write". A stat with no answer after a write means "the write may be on
  disk". After that, reads can get a limit. A native read with a limit must
  also not go out again while the old call is out: each disk command holds
  one thread of the shell's blocking pool until its system call returns, and
  the callers retry on a timer.
- **A safety copy for a write that waits.** The text of a file note is in
  memory only while its file write is out (§23 keeps one body). The likely
  design: after some seconds with no answer, keep the text in the row as
  `file.unwritten` does, and clear it when the write lands.
- **A flush before a close.** No `pagehide` or `beforeunload` handler
  flushes, and the shell does not ask the page to flush before a close, a
  reload, "Force update" or the exit for an update. The last 300 ms of typing
  and every save in flight are cut.
- **A new pick for a browser handle that gives no answer.** The reconnect
  click asks the stored handle again and does nothing when no answer comes.
  The shell picks the file again in that case (§17); the browser needs the
  same step.
- **The other guards.** The busy dialog (`showBusy`) has no way out, the key
  check of the keyring stays a cached promise, and `open_paths` in the shell
  makes disk calls on the event thread.
- **The window lock.** A window takes `ws:<id>` late in the start (§14.2). A
  start slower than the 5 s grace may lose its workspace record. No test
  shows that yet.

## 31. Desktop space folders, Keep in drawer, and unified Trash (2026-12-14)

Spaces gained per-device desktop folder storage, `Titles only` became full-body
`Keep in drawer`, and `Move to trash` unified file and in-app deletion across
all four note states (local in app, local file, space in app, and space file).
The sync server, SQLite tables, HTTP endpoints, and wire format stay unchanged.

### Keep in drawer (`model/docs.js`, `sync/client.js`, `ui/sidebar.js`, `ui/settings.js`)

- `Titles only` (`mode = "list"`) is renamed to **Keep in drawer**. New notes
  in a `list` space no longer fetch `&content=0` metadata stubs: every device
  pulls and stores the full encrypted body in IndexedDB (`buffers` store) so
  every note in the drawer opens offline and closes without losing its local
  copy.
- `RemoteStub` storage and all stub helpers (`remotes`, `putStub`, `dropRemote`,
  `forgetRemotes`, `demoteToStub`, `trashRemoteStub`, `fetchSpaceStubs`,
  `rewrapStubs`) are removed. `DB_VERSION` stays at 8 and the legacy `remote`
  object store is cleared by a one-time leader migration (`sync.fullBodies`) in
  `sync.start()` that resets cursors for `list` spaces so existing devices
  backfill full bodies once.

### Desktop space storage and file naming (`model/spacefiles.js`, `model/docs.js`, `sync/client.js`, `ui/settings.js`)

- On desktop (`isDesktop`), each space in Settings › Spaces has two selects:
  **On this device** (`Open as tabs` or `Keep in drawer`) and **Storage**
  (`In the app`, `Folder, plain files`, or `Folder, encrypted files`), stored
  locally in `settings` under `sync.spaceStorage`. Space folder directory
  handles are stored in `handles` with `space: <name>` so `pruneRoots()` keeps
  their Rust roots alive while `model/folders.js` excludes them from `Open
  folder`.
- Switching storage mode flushes sibling windows (`"flush-all"` / `"flushed-all"`
  on `BroadcastChannel`) and converts every non-overridden note in the space
  through `placeInSpace()`, prompting for keyring unlock (and PIN unlock when
  moving PIN-locked notes to plain files). **Change folder** picks a new folder
  and asks whether to move notes or leave old copies behind; foreign files in
  the folder are never imported, renamed, or deleted.
- New notes in a folder-backed space stay in memory with no disk file until the
  first edit; closing before any edit discards them with zero disk writes. On
  the first edit's `writeStage()`, vrtti creates `yyyy-MM-dd-HH-mm.md` (or
  `.md.age`) using `record.createdAt` in local time (`model/spacefiles.js`),
  then renames it once in place to `yyyy-MM-dd-HH-mm-<slug>.md` when the cursor
  first leaves line 1 (`editor.js`) or when the tab closes, serialized per
  buffer via `runFileOp()`. Slugs strip leading `#`, preserve Unicode letters
  and diacritics, cut at 60 characters on a word boundary, guard Windows
  reserved names, and append `-2`, `-3`, ... on case-insensitive collisions.
  Pulled remote notes carry `createdAt` in `meta.sealed` and write their full
  file name immediately.
- Space-managed files (`file.spaceManaged: true`) show their custom title or
  first line in the sidebar instead of the timestamped file name. Row menus
  offer `Rename…` (note title, `target: "title"`) and `Rename file…` (disk file
  name, `target: "file"`).

### Plain synced files, wire encryption, and per-note overrides (`model/docs.js`, `sync/client.js`, `ui/sidebar.js`)

- Plain synced disk files keep `record.enc` undefined, store readable UTF-8 on
  disk, track wire space-log position on `record.sync.spaceSeq`, and keep
  `record.firstLine` updated. `pushPayload()` checks `age.isArmored()` on the
  actual bytes read: plain UTF-8 encrypts on the fly for `spaces.recipients`
  before upload, and an externally plain-written `.md.age` file re-encrypts
  back to disk without detaching the note or purging server history.
- While passphrase-locked (`!keyring.isUnlocked`), `pushable()` pauses
  non-tombstone plain-file pushes (tombstones still push) and `applyRemote()`
  stages pulled updates for plain synced files in `record.pendingPull` without
  touching disk. On unlock, `unsealPending()` (scoped to this window's open
  tabs plus closed notes in the leader) applies `pendingPull`, materializes
  deferred folder-space notes, and triggers sync.
- Per-note overrides (`record.spaceOverride`) work through existing row-menu
  actions: `Encrypt` / `Decrypt` on synced disk files toggle `.md` vs `.md.age`
  locally using the `"space"` preset; `Save to disk…` links a space note to a
  custom path (suggesting `.md` for `In the app` and plain-folder spaces,
  `.md.age` for encrypted-folder spaces) and deletes any old `spaceManaged`
  file; `Unlink file` moves the note encrypted into IndexedDB and leaves disk
  untouched; `Follow space` appears whenever a note overrides its space and
  resets it back to the space's storage mode.

### Unified Trash, external deletion, and folder-tree dedupe (`src-tauri/src/disk.rs`, `storage/native.js`, `storage/fsa.js`, `model/docs.js`, `ui/sidebar.js`)

- `Remove from list` and detach-on-trash are removed. Across all four note
  states, `Close` moves tabs to `Recent` or the space drawer without touching
  disk, while `Move to trash` reads the body, seals space notes for 30-day
  Trash, deletes the linked disk file (via Tauri `disk_remove` or browser
  `FileSystemFileHandle.remove()`) before mutating the record, saves
  `record.trashedFile`, and queues `tombstone: "deleted"` for synced notes.
  When a browser or older shell cannot delete the file on disk, `Move to trash`
  refuses without mutating the note and suggests reconnect or `Unlink file`.
- Background `trashNote()` (remote `deleted` tombstone or `loseSpace()`) reads
  and removes disk files inside `try/catch` so an unmounted drive never stalls
  sync, encrypting plain space text with `"space"` or falling back to
  `"this-device"` when space recipients are empty.
- `restoreDiskPlacement()` is shared by offline in-place `Restore to <space>`,
  post-push `Restore` / `Restore to <space>`, local custom-file `Restore`, and
  remote edit revival in `applyRemote()`. `Restore as local` on a trashed space
  note creates an in-app copy in `Recent` with no disk file. `forget()`,
  `hidePendingDelete()`, and `emptyOldTrash()` clean up `trashedFile.handleId`.
- External deletion of an open or closed `spaceManaged` file inside a reachable
  space folder (checked via `isDirectoryReachable()` once per space and verified
  by re-reading IndexedDB + re-statting to rule out cross-window renames) moves
  the note to 30-day Trash across the space (fetching closed bodies with
  `fetchDoc()` while keeping `record.sync.rev` unchanged so unseen remote edits
  409-revive). When the space folder itself is unreachable (unmounted drive),
  vrtti never auto-trashes notes and recovers automatically once the folder
  returns (`Disk::root` clears `stale` on re-verification).
- `NativeHandle.isSameEntry()` compares normalized `fullPath` across distinct
  Rust roots so clicking a space-folder file inside a sidebar `Open folder`
  tree focuses or reopens the existing space note instead of opening a second
  local tab.

## 32. Context-aware file labels, real moves, and unified updates (2026-12-15 to 2026-12-16)

### Context-aware file labels and real moves (`model/docs.js`, `ui/sidebar.js`, `ui/settings.js`, `src-tauri/src/lib.rs`)

- Static row-menu labels (`Save to disk…`, `Follow space`, `Rename…`, `Use first line`) are replaced with context-aware labels that reflect where the note currently lives: `Move out of space folder…`, `Move file…`, `Save to custom file…`, `Save to disk…`, `Move back to space folder`, `Use space folder format`, `Set note title…`, and `Use first line as title`.
- In `App storage only` spaces (renamed from `In the app` in Settings > Spaces), the redundant reset entry is hidden because `Unlink file` already returns a custom-file override to app storage.
- Moving an existing file-backed note now deletes the old file in both directions (`saveAs` on custom files and `followSpace` moving back into a space folder), only after the new write succeeds.
- `Save As…` (`CmdOrCtrl+Shift+S`) is removed from the desktop shell menu and chord fallback so file-backed notes keep a single tracked file link rather than promising an untracked copy.
- `Move to <space>` row-menu items drop the secondary `"from <device>"` hint line while keeping origin-device information in the row hover tooltip.

### Unified quiet update UI, safe flush, and per-file SW cache reuse (`model/updates.js`, `sw.js`, `tools/gen_sw.py`, `src-tauri/src/update.rs`, `ui/statusbar.js`, `ui/settings.js`)

- Auto-reloads and modal OS update dialogs are replaced with one quiet in-app update controller (`model/updates.js`) that coordinates both web page builds and signed desktop shell installers.
- Page builds precache quietly and shell installers download in the background (with a 2-hour wall-clock cadence evaluated against `SystemTime` and rechecked on window focus, plus throttled download-percent broadcasts over `shell.updateState`). When either is ready, one calm button appears in the status bar and in Settings > App (and a subtle dot on the phone thumb button).
- Clicking the update button (or `Help > Restart to update…` in the shell) broadcasts a flush request across all open windows (`BroadcastChannel` `flush-all` / `flushed-all` with a 2.5 s timeout) before reloading or calling `shell_install_update`.
- `app/tools/gen_sw.py` emits per-file content hashes in `app/sw-precache.js`, and `app/sw.js` copies unchanged entries from the previous cache into the new cache during install so updates only fetch changed files.

## 33. Large files: non-blocking loading and windowed editing (2026-12-21)

### Two-tier piece-table backend (`src-tauri/src/bigfile.rs`, `storage/largefile-native.js`, `editor/largefile.worker.js`, `storage/largefile-worker.js`, `editor/largefile.js`)

- Large files no longer cross Tauri JSON IPC or mount whole into CodeMirror 6 (where a 55 MB single-line JSON file previously froze the UI for >7 s and crashed CodeMirror's `BigScaler` on the first edit).
- **Desktop native shell (`hasNativeLargeFiles`):** `src-tauri/src/bigfile.rs` streams disk files in 1 MiB chunks on Tokio's blocking pool under the same `Disk::resolve_path` root confinement as `disk.rs`, emits throttled `bigfile.progress` events to the requesting window, normalizes `\r\n` (restoring CRLF on save), and stores the file in a chunked (~64 KiB pieces) UTF-8/UTF-16 piece table. Window slicing, delta edits, full-file undo/redo, full-file search/replace, and atomic streaming saves all run off the UI thread with only small 36-96 KiB windows and tiny edit deltas crossing IPC. Closing a window drops all sessions owned by that window.
- **Browser and phone fallback (`editor/largefile.worker.js`):** Browsers, phones, in-memory/synced huge notes, and older desktop shells without `bigfile_*` commands run an equivalent ~64 KiB chunked piece table inside a dedicated module Web Worker, streaming browser `File` handles via `File.slice()` and streaming saves chunk-by-chunk into `FileSystemWritableFileStream`.
- **Activation thresholds (`editor/largefile.js`):** Desktop streams disk files at >= 4 MB and opens in-memory notes windowed at >= 8 MB or when any single line exceeds 64 KiB. Phone uses tighter limits (>= 1 MB or any line > 16 KiB) with smaller 20-32 KiB windows, and opens notes >= 4 MB read-only by default with one-tap `Edit` and explicit `Save` instead of continuous autosave.

### Windowed editor UI and surrounding fixes (`editor/largeview.js`, `editor/editor.js`, `model/docs.js`, `ui/statusbar.js`, `ui/search.js`)

- Opening a large file creates and activates the tab immediately, showing a calm Sublime-style progress bar (`#largefile-loading`) with percentage, bytes, and `Cancel` inside `#editor-host` while the sidebar and other tabs stay responsive.
- Once ready, `editor/largeview.js` drives the existing `EditorView` with a lean state (real global line numbers, Mariana theme, word wrap, zero syntax/spellcheck/twemoji overhead), seamless scroll and caret edge-sliding, a full-file virtual scrollbar (`#largefile-scrollbar`) on desktop, off-main-thread `Ctrl+F`/`Ctrl+H` Find & Replace with synchronous local match highlights, `Ctrl+G` Go to Line/Percent/Offset, and a compact single-row touch control bar (`#largefile-bar`) on phones.
- Large desktop files use a 2.5 s idle save debounce plus immediate `Ctrl+S` and tab-close/window-flush saves; `comparePass()` compares mtime only and reloads cleanly or raises a conflict bar without cloning megabytes into IndexedDB.
- Supporting hot-path fixes also protect normal large notes: `firstLineTitle` and `firstLineTitleFromDoc` bound their slice so giant first lines never copy megabytes on keystrokes; `ui/statusbar.js` skips synchronous word counting above 1 MB (showing size instead); and `ui/search.js` skips open large-file tabs and caps hit row tooltips to the preview snippet.

## 34. Note attachments: pictures, videos, voice memos, and files (2026-12-20)

### Data model and pure note text (`storage/idb.js`, `model/docs.js`, `files/crypto.js`)

- Attachments live on `BufferRecord.files` and inside the age-encrypted `SealedMeta.files` array (`{ id, key, name, type, size, w?, h?, ms?, peaks?, thumb?, thumbKey?, thumbSize? }`). Note `.md` text never carries attachment links or markdown image lines.
- A note is non-empty when `record.files?.length > 0`. When a note has no user title and no text, `titleOf()` derives a plain fallback label (`"1 picture"`, `"3 pictures"`, `"Voice memo"`, `"2 files"`).
- Each attachment blob (and each optional `400 px` JPEG thumbnail blob) gets a random 128-bit hex `id` and its own random 256-bit AES-GCM `key` (base64url) sealed inside `SealedMeta.files`. Ciphertext layout is `IV (12 bytes) || ciphertext || tag (16 bytes)`.

### Server blob store and tus uploads (`server/Vrtti.Server/Files.cs`, `Db.cs`, `Sealed.cs`, `Revisions.cs`, `Program.cs`)

- `tusdotnet` serves resumable chunked uploads at `/api/tus` (accepting base64 `file_id` metadata, 50 MB + 64 KB ceiling, no `CreationDeferLength`, 24-hour sliding expiration). On completion, `FileStore` atomically moves the blob into `files/{id}`, clears sidecars, and records a row in SQLite `files`.
- `GET /api/files/{id}` streams ciphertext directly from disk with `Cache-Control: private, max-age=31536000, immutable`. Auth middleware closes the SQLite connection immediately for `/api/tus` and `/api/files` so long uploads and downloads never hold DB connections open.
- `meta.files` carries an optional plaintext array of 32-char lowercase hex blob IDs alongside `meta.sealed`. `POST /api/docs/{id}/revisions` updates `doc_files` inside the same transaction so daily cleanup can reap unreferenced blobs after 30 days (matching Trash retention) and unattached orphan uploads after 24 hours.
- `GET /api/version` advertises `{ build, files: true }`. Clients skip `meta.files` on older servers and surface a notice instead of failing text sync.

### Client storage, sync policy, and desktop space folders (`files/store.js`, `files/tus.js`, `sync/client.js`, `model/folders.js`, `model/backup.js`, `src-tauri/src/disk.rs`)

- IndexedDB v9 adds a `files` object store (`{ id, bytes, size, onServer, tusUrl, updatedAt }`). Phones keep all full blobs locally with no automatic eviction; orphan blobs are pruned on startup and permanent delete.
- Lazy-loaded `app/vendor/lazy/tus.min.js` and `app/vendor/lazy/mediabunny.min.js` are excluded from the install precache (`tools/gen_sw.py`) and cached on first use in `vrtti-lazy` (`app/sw.js`).
- Before pushing a dirty note, `sync/client.js` uploads pending thumbnails and full blobs via tus. After pulling a revision, missing thumbnails download immediately while full blobs follow the per-device `Download files` setting (`Always`, `On Wi-Fi only` where `navigator.connection.type` exists, or `When I tap` with an inline `↓ <size>` pill).
- Desktop space folders store attachments in a sibling folder matching the note stem (`trip.md` + `trip/`), with human filenames (`-2`, `-3` collision suffixes) in `folder-plain` and encrypted blob IDs in `folder-enc`; thumbnails stay in IndexedDB only and uploaded full blobs drop from IndexedDB once written to disk. Rename, move, trash, and restore keep the `.md` file and `<stem>/` folder paired via `disk_mkdir`, `disk_write_bytes`, `disk_remove_dir`, and `disk_open_default`.
- `Open folder` (`model/folders.js`) pairs `<stem>.md` with sibling `<stem>/`, hides the paired folder from the sidebar tree, and displays its media read-only inside the note. Space backup (`model/backup.js`) exports locally available attachments into `<stem>/` folders.

### On-device media preparation (`files/prepare.js`, `files/media-meta.js`)

- Pictures resize to at most `2500 px` on the long edge (preserving EXIF orientation/dates/GPS via `media-meta.js`), convert non-universal formats (HEIC, AVIF, BMP, TIFF) to JPEG, and emit a `400 px` JPEG thumbnail.
- Videos over `2 MB` compress sequentially via lazy-loaded `mediabunny` + browser WebCodecs into upright `720p` H.264 MP4 (`1.5 Mbps`, 30 fps cap, `fastStart`, AAC passthrough, preserved creation/GPS metadata, with `discardedTracks` fallback so audio is never dropped), capped at 5 minutes and `50 MB` post-compression. Per-device `Keep original pictures and videos` skips downscaling while keeping the `50 MB` cap and `400 px` thumbnail.

### Note UI, voice memos, phone capture, and desktop hygiene (`ui/media.js`, `ui/gallery.js`, `ui/voice.js`, `ui/recorder.js`, `ui/attachsheet.js`, `ui/thumb.js`, `ui/sidebar.js`, `ui/statusbar.js`)

- `#note-media` mounts inside `#editor-pane` directly above CodeMirror line 1 and scrolls off the top together with the note text. Text-only notes hide `#note-media` and keep native CodeMirror height and scrolling unchanged.
- Text editing (`Ctrl+A`, `Backspace`) never affects attachments. Removing an attachment from a tile menu or the full-screen `gallery.js` viewer shows an actionable `Undo` toast (`#notice.has-action`).
- Voice memos (`ui/recorder.js`, `ui/voice.js`) record up to 5 minutes (rejecting clips under 1 s as `"Too short"`) with a compact waveform recording bar and pill player; `src-tauri/src/lib.rs` grants Linux WebKitGTK microphone permission via `on_permission_request`.
- Desktop adds zero permanent toolbar buttons: users attach via capture-phase `Ctrl+V`/`Cmd+V` media paste, drag-and-drop (plain text/code opens as note, media/binary attaches), native `File > Attach File…` (`CmdOrCtrl+Shift+A`) and `File > Record Voice Memo`, and the note `⋯` menu. Desktop sidebar rows show only a dim monochrome paperclip + count when a note has attachments.
- Phone mode (`html.phone`) expands the thumb arc to 4 round buttons (`New`, `Attach`, `Note list / Back`, `Settings`), opens a thumb-zone Attach bottom sheet (`Camera`, `Photos`, `Voice memo`, `Paste media`, `File`), registers Android `share_target` (`manifest.webmanifest` + `sw.js` using a dedicated `vrtti-share` IndexedDB), and shows a phone note-list thumbnail strip (`4` flat + up to `3` stacked + `+N` + voice/file chips, hidden when PIN-locked, toggleable via `Pictures in the note list`).

## 35. Document formatting and large-file syntax highlighting (2026-12-21)

### Built-in streaming code formatters (`editor/formatters.js`, `src-tauri/src/bigfile_lang.rs`, `editor/editor.js`, `editor/transform.js`, `src-tauri/src/lib.rs`)

- `Ctrl+K, Ctrl+D` and desktop `Edit > Format Document` (`edit.formatDocument`) run lightweight built-in token formatters with `\t` indentation across JSON/JSONC, JS/TS/JSX/TSX, HTML, CSS, and C# without adding vendored dependencies. Markdown and plain text stay untouched.
- For JSON/JSONC, the formatter breaks objects and arrays onto lines with `: ` after keys, keeps empty `{}` and `[]` compact, preserves strings, key order, and numeric precision verbatim, and tolerates comments and trailing commas best-effort.
- For regular notes, `editor.js` resolves the buffer's real language (ignoring temporary `autoPlainIds` parser fallbacks so 512 KB to 4 MB code files still format) and applies one undoable transaction.
- For large-file sessions, `bigfile_format` in Rust (`src-tauri/src/bigfile.rs`, gated by `hasNativeLargeFormat`) and `op: "format"` in `editor/largefile.worker.js` stream across 64 KiB pieces on a background thread while driving `#largefile-loading` with live progress and a Cancel button.
- Rust keeps at most one zero-copy pointer-swap undo snapshot so `Ctrl+Z` reverses a 57 MB format in O(1); the browser Worker keeps swap undo up to 16 MB and drops old chunks above 16 MB; phone mode caps large-file format at 16 MB with a status notice and adds no extra phone bar button.

### Viewport syntax highlighting and per-piece lexical state (`editor/lexstate.js`, `editor/largehighlight.js`, `editor/largeview.js`, `src-tauri/src/bigfile_lang.rs`)

- `editor/largehighlight.js` runs a lightweight CodeMirror `ViewPlugin` over `view.visibleRanges` using Mariana palette colors for JSON, JS/TS/JSX/TSX, HTML, CSS, C#, and Markdown (and updates small-file JSON property keys in `editor/lang.js` to Mariana teal `#5FB4B4` so small and large JSON match).
- Per-4-KiB checkpoints inside the active 20-96 KiB window keep mid-window scroll and typing updates under 1 ms without building a Lezer AST.
- Both Rust (`bigfile.rs`) and the Web Worker (`largefile.worker.js`) cache a 1-byte lexical state per 64 KiB piece (`lexstate.js` / `bigfile_lang.rs`) lazily up to `windowStart` (0 pieces scanned at byte 0; edits truncate only pieces after the edit). Each `WindowSlice` returns `startLexState`, so jumping to the middle of a 57 MB file starts in the exact string, comment, tag, or fence state.
