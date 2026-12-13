# Space folders and plain synced files: desired changes

Baseline: `upstream/main` at `d0d4bf5` (2026-12-13).
Supersedes: [#52](https://github.com/urza/editor/pull/52) (`docs/space-folders-notes.md` and round 2 comments).

## 1. Core shift

### Today
Every synced note stores `age` ciphertext in one place (`record.content` in IndexedDB or a `.age` file on disk). [app/js/model/docs.js](../app/js/model/docs.js#L1218-L1239) writes those exact bytes to disk and sends the same bytes to the sync server. Because the server rejects non-age text in [server/Vrtti.Server/Sealed.cs](../server/Vrtti.Server/Sealed.cs), every synced file on disk must stay `.age`. Disk files exist only when a user runs `Open file…` or `Save to disk…` one note at a time.

### Target
Wire encryption and local disk storage work independently. The server still receives only `age` ciphertext, while a synced disk file can stay plain `.md` or `.md.age`. In the desktop app, each space can store all its notes as files in a chosen local folder. Plain synced files and space folders ship together in one combined change.

### Unchanged parts
- The sync server, SQLite schema, HTTP endpoints, and wire format do not change.
- Notes stored `In the app` (in IndexedDB) always stay encrypted at rest.
- Sidebar search in [app/js/ui/search.js](../app/js/ui/search.js#L379-L426) still scans only open tabs and opened sidebar folder trees.
- Space folders exist in the Tauri desktop app only; phones and browsers store spaces `In the app`.
- Attachments from [#45](https://github.com/urza/editor/pull/45) stay out of scope for now; later, space folders will store attachment files on disk.

## 2. Space choices and removal of title stubs

### Today
In `Settings > Spaces` ([app/js/ui/settings.js](../app/js/ui/settings.js#L208-L244)), each space has one local dropdown with `Titles only` (`"list"`) and `Open as tabs` (`"tab"`). `Titles only` keeps closed notes in the space drawer instead of `Open`. It also drops closed note bodies down to `RemoteStub` records (`?content=0`) in [app/js/model/docs.js](../app/js/model/docs.js#L625-L657). Because closed `Titles only` notes hold no local body, a device cannot read them offline.

### Target
UI placement and local storage become two separate per-device choices for each space (neither choice syncs across devices).

1. **UI mode (all devices).** Rename `Titles only` to `Keep in drawer`, paired with `Open as tabs`. `Keep in drawer` keeps new remote and closed notes in the space drawer so `Open` stays clean. `Open as tabs` opens new remote notes from other devices as tabs.
2. **Storage mode (desktop app only).** Add a three-option choice per space:
   - `In the app` (default). Stores every note encrypted in IndexedDB, with no space folder.
   - `Folder, plain files`. User picks a folder on disk, and every space note lives there as a plain `.md` file.
   - `Folder, encrypted files`. User picks a folder on disk, and every space note lives there as a `.md.age` file.

**Remove `RemoteStub` completely.** Every device in a space downloads and keeps full note bodies locally, even under `Keep in drawer`. On phones and in `In the app` spaces, closed drawer notes keep their encrypted body in IndexedDB for offline access. The `remote` IndexedDB stub store, `?content=0` stub pulls, `demoteToStub`, and `trashRemoteStub` go away.

| Storage mode | `Keep in drawer` | `Open as tabs` |
|---|---|---|
| `In the app` | Stores every encrypted body in IndexedDB; closed notes stay in the space drawer. | Stores every encrypted body in IndexedDB; new remote notes open as tabs. |
| `Folder, plain files` | Writes every note as a plain `.md` file in the folder; closed notes stay in the drawer. | Writes the same `.md` files in the folder; new remote notes open as tabs. |
| `Folder, encrypted files` | Writes every note as a `.md.age` file in the folder; closed notes stay in the drawer. | Writes the same `.md.age` files in the folder; new remote notes open as tabs. |

For both folder modes, the file on disk holds the single body and IndexedDB holds only the index row ([architecture.md](../architecture.md#L8-L15)).

### Mode and path transitions
- When a space's storage mode changes, every note in that space without a per-note override converts to the new mode.
- `In the app` to folder writes each note into the space folder and clears `record.content` from IndexedDB.
- `Folder, plain files` to `Folder, encrypted files` (or reverse) rewrites the file text and renames between `.md` and `.md.age`.
- Folder to `In the app` encrypts each note body into IndexedDB and deletes its managed file from the space folder.
- On a folder path change, vrtti asks whether to move tracked files or leave old copies behind. Foreign files in the old folder always stay untouched.
- When a user moves a note to another space (`Move to <space>`), that note adopts the target space's storage mode. If the note had a file in the old space folder, vrtti removes that old file.

## 3. Plain synced files and wire encryption

### Today
In [app/js/model/docs.js](../app/js/model/docs.js#L1218-L1239), `encodeForRecord` encrypts before disk save, `pushPayload` sends `record.content` unchanged, and `dirtyRecords` skips any synced note without `enc`. In each sync round, `sealSynced` ([app/js/model/docs.js](../app/js/model/docs.js#L4274-L4308)) detaches any plain synced file from sync. Only `shared-settings` ([app/js/model/docs.js](../app/js/model/docs.js#L2899-L2911)) stays plain locally and encrypts on the wire.

### Target
- A synced disk file in `plain` form stores readable UTF-8 text on disk (`.md`).
- On push (`pushPayload`), vrtti reads the plain file and encrypts the payload for the space's recipients (as `shared-settings` does).
- On pull (`adoptRemote`, `createFromChange`), vrtti decrypts the pulled `age` payload and writes plain UTF-8 text to the `.md` file.
- The focus and 30-second `mtime` checks detect external edits on plain `.md` files and mark them dirty for push.
- If another program writes plain text into a synced `.md.age` file, vrtti keeps the note synced. On the next save or sync, vrtti encrypts that text back into `.md.age` and pushes it.
- **Locked device (`Ask for a passphrase at start` on, before unlock).** Pulled revisions for plain space files wait encrypted in IndexedDB until unlock, when vrtti writes the plain files. Dirty plain space files pause their push until unlock so conflict checks can read remote revisions first.

## 4. Space-folder files and file names

### Today
Files on disk come only from `Save to disk…` or `Open file…` (plus one-shot folder backups in [app/js/model/backup.js](../app/js/model/backup.js)). Every file note displays its file name as its sidebar title (`titleOf`) and never renames when line 1 changes. `isEmpty` ([app/js/model/docs.js](../app/js/model/docs.js#L4690-L4691)) treats every file record as non-empty on close. `sealMeta` ([app/js/model/docs.js](../app/js/model/docs.js#L2938-L2950)) carries no creation timestamp.

### Target
- **Folder ownership.** vrtti tracks space-folder files by stored link and does not import unknown files from that folder. Foreign files from other programs never become notes, and vrtti never writes over or deletes them.
- **Creation time in `sealMeta`.** `sealMeta` adds `createdAt` (epoch ms). Older notes without `createdAt` use the time when this device first received the note.
- **File name format.** Names use `yyyy-MM-dd-HH-mm-first-line.md` (or `.md.age` when encrypted) in the local time zone of the device.
- **Slug and collision rules.**
  1. Take the custom note title if set, or take line 1 without initial Markdown `#` marks.
  2. Make all letters lowercase, and keep diacritics and non-Latin alphabets.
  3. Replace each group of other characters with one `-`, and cut at 60 characters on a word end.
  4. Apply the Windows character and reserved-name rules from [app/js/model/backup.js](../app/js/model/backup.js#L13-L31).
  5. Compare names without case against tracked and foreign files on disk, and add `-2` (`-3`, ...) on any clash.
- **Empty tab and one-time rename lifecycle.**
  1. A click on `+` in a folder-backed space opens an empty buffer in memory with no disk file yet.
  2. A close before any edit discards that empty buffer and leaves no blank file in the folder.
  3. The first edit writes `yyyy-MM-dd-HH-mm.md` (or `.md.age`) to the space folder.
  4. On first cursor exit from line 1 or first close (with non-empty line 1), vrtti renames the file once.
  5. Later edits to line 1 keep that file name stable, and only `Rename file…` changes the file name.
  6. A pulled note from the server arrives with text, so vrtti writes the full name right away.
- **Sidebar title.** Space-folder notes show their custom title or first line in the sidebar, never the timestamped file name.

## 5. Per-note overrides

### Today
A synced note hides `Encrypt` and `Decrypt` in [app/js/ui/sidebar.js](../app/js/ui/sidebar.js#L565-L582). `Save to disk…` on a synced note always writes a `.age` file. No note tracks whether it follows or overrides its space.

### Target
By default, a note follows its space's storage place and form. Current row-menu actions create per-note overrides without a new dialog.

- `Encrypt` and `Decrypt` work on any synced file on disk and override that note's form (`.md.age` versus `.md`).
- `Save to disk…` links a space note to a custom file outside the space folder. If that note had a file in the space folder, vrtti removes the old file.
- `Unlink file` moves a file-backed space note `In the app` (encrypted in IndexedDB) and leaves the disk file untouched.
- When a note has an override, its row menu shows `Follow space`. That action clears the override and converts the note back to the space's current mode.

## 6. Unified `Close` and `Move to trash`

### Today
In [app/js/ui/sidebar.js](../app/js/ui/sidebar.js#L600-L634) and [app/js/model/docs.js](../app/js/model/docs.js#L696-L780), in-app notes get `Move to trash` (30-day Trash). File-backed notes get `Remove from list` instead, yet share the same red trash icon, Delete mode, and `Shift+click ×`. `Remove from list` leaves the file on disk, skips app Trash, and sends a `detached` tombstone for synced files.

### Target
Behavior depends only on what a note is right now, never on whether a file came from `Save to disk…` or `Open file…`. Every note sits in one of four states (local in app, local file, space in app, or space file). `Close` and `Move to trash` work the same way across all four states.

- **`Close` (`×`, `Alt+W`).** Removes the tab from `Open` and puts it on its shelf (`Recent` for local items, or the space drawer for space notes). Any file on disk stays untouched.
- **`Move to trash` (menu item, hover trash icon, Delete mode, `Shift+click ×`).** Moves the note text into 30-day app Trash and deletes any linked file from disk. For a space note, vrtti sends a `deleted` tombstone so every member device moves the note to 30-day Trash. Any other device with a space folder also deletes its disk file for that note.
- **`Restore` from Trash.** `Restore` or `Restore to <space>` puts the note back and writes its file back to disk. `Restore as local` on a trashed space note puts an in-app local copy in `Recent` with no space-folder file.
- **`Remove from list` disappears.** The trash button now does one thing everywhere, and synced files never detach on trash.
- **`Unlink file` stays.** It keeps the note in the app and leaves the file on disk.

## 7. Disk edge cases and shell commands

### External file deletion in a space folder
- **Today.** When a tracked file disappears on disk, vrtti keeps the record, marks the file unavailable, and leaves other devices untouched.
- **Target.** If a space-folder file disappears while the space folder still exists, vrtti runs `Move to trash` across the space. Other devices move their local copy into 30-day Trash ([app/js/model/docs.js](../app/js/model/docs.js#L3620-L3626)). This desktop puts open editor text into 30-day Trash, or fetches the last server revision before it pushes `deleted`.
- **Unmounted drive guard.** If the space folder itself is unreachable (for example on an unmounted drive), vrtti never auto-trashes any notes.

### Unreachable folder, conflicts, and shared drives
- Failed writes keep unsaved text in `file.unwritten` until the folder returns ([app/js/model/docs.js](../app/js/model/docs.js#L1594-L1634)), as today.
- Edit conflicts still fork older text into a local in-app note, so conflict files stay out of the folder.
- vrtti adds no marker file or extra check for two devices on one shared network folder.

### `Open folder` sidebar tree
- In an `Open folder` sidebar tree, a click on a space-folder file matches its space record through `bufferForHandle` ([app/js/model/docs.js](../app/js/model/docs.js#L2543-L2551)). vrtti focuses or reopens that space note with no duplicate local tab.
- In `Open folder`, a click on a decryptable `.md.age` file opens it readable in the editor.

### Disk backend (`src-tauri/src/disk.rs` and `app/js/storage/`)
- **Today.** [src-tauri/src/disk.rs](../src-tauri/src/disk.rs) supports pickers, reads, stats, atomic writes, in-place renames, and file-manager reveal, with no file delete or folder move.
- **Target.** Add file delete under registered roots, plus file creation and moves inside registered folder roots without per-file dialogs. In web browsers, `Move to trash` on a local file calls `FileSystemFileHandle.remove()` when available. If the browser cannot delete that file, vrtti refuses `Move to trash` and points to reconnect or `Unlink file`.
