# Space folders and plain synced files

## 1. Overview

Today vrtti encrypts every synced note both on the sync server and on the local device. When a user saves a synced note to disk, vrtti forces an `.age` file. Files on disk exist only when the user opens or saves them one note at a time.

After this change, local disk format and server encryption work independently. The sync server still receives only `age` ciphertext, while a synced file on disk can stay plain or encrypted. In the desktop app, each space can also store all its notes as files inside a chosen local folder.

## 2. Space choices and offline bodies

### Today
In `Settings > Spaces`, each space has one local choice between `Titles only` and `Open as tabs`. `Titles only` keeps closed notes in the space's bottom drawer instead of `Open`. It also keeps only title entries for closed notes and fetches note text from the server on open. Because closed `Titles only` notes hold no local body, a device cannot read or trash them offline. `Open as tabs` stores every encrypted body in IndexedDB and opens new notes from other devices as tabs.

### Desired changes
UI placement and local storage become two separate per-device choices for each space. Neither choice syncs to other devices.

1. **UI choice (all devices).** Rename `Titles only` to `Keep in drawer`, paired with `Open as tabs`. `Keep in drawer` keeps new remote notes and closed notes in the space drawer so `Open` stays uncluttered. `Open as tabs` opens new remote notes from other devices as tabs in `Open`.
2. **Full offline bodies on all devices.** Remove title-only storage completely. Every device in a space downloads and keeps the full body of every note, even under `Keep in drawer`. Closed notes in `In the app` spaces keep their encrypted body in IndexedDB and work offline on phones and PCs.
3. **Storage choice (desktop app only).** Add one local choice per space with three values:
   - `In the app` (default). Stores every note body encrypted in IndexedDB, with no space folder on disk.
   - `Folder, plain files`. The user picks a folder on disk, and every space note lives there as a readable file (`.md`).
   - `Folder, encrypted files`. The user picks a folder on disk, and every space note lives there as an encrypted file (`.md.age`).

Phones and web browsers have no space-folder choice and always store spaces `In the app`. For both folder modes, the file on disk holds the single note body and IndexedDB holds only the index row.

| Storage choice | `Keep in drawer` | `Open as tabs` |
|---|---|---|
| `In the app` | Stores every encrypted body in IndexedDB; closed notes stay in the space drawer. | Stores every encrypted body in IndexedDB; new remote notes open as tabs. |
| `Folder, plain files` | Writes every note as a plain `.md` file in the folder; closed notes stay in the drawer. | Writes the same `.md` files in the folder; new remote notes open as tabs. |
| `Folder, encrypted files` | Writes every note as a `.md.age` file in the folder; closed notes stay in the drawer. | Writes the same `.md.age` files in the folder; new remote notes open as tabs. |

### Mode changes, path changes, and space moves
- When a space's storage choice changes, every note in that space without a per-note override converts to the new mode.
- A switch from `In the app` to a folder writes each note to disk and clears its body from IndexedDB.
- A switch between `Folder, plain files` and `Folder, encrypted files` rewrites each file and adds or removes `.age`.
- A switch from a folder to `In the app` encrypts each body into IndexedDB and deletes its space-folder file.
- On a space-folder path change, vrtti asks whether to move tracked files or leave old copies behind. Foreign files in the old folder always stay untouched.
- When a user moves a note to another space (`Move to <space>`), that note takes the destination space's storage mode. If the note had a file in the old space folder, vrtti deletes that old file.

## 3. Plain synced files and wire encryption

### Today
Every synced note stores `age` ciphertext at rest, both in IndexedDB and in any linked `.age` file on disk. Each save encrypts before the disk write, and sync pushes and pulls those exact `age` bytes. Synced notes hide `Decrypt` in the row menu. If another program writes plain text into a synced `.age` file, vrtti detaches the note and purges server history.

### Desired changes
- Notes stored `In the app` and files set to encrypted form continue to store `age` ciphertext at rest.
- A synced disk file in plain form stores readable UTF-8 text on disk without an `.age` suffix.
- On push, vrtti reads the plain file from disk and encrypts the text for the space's members before upload. The sync server still accepts and stores only `age` ciphertext.
- On pull, vrtti decrypts the remote `age` text and writes readable UTF-8 text to the plain file on disk.
- Window-focus checks and the 30-second file poll detect external edits on plain synced files and queue them for push.
- If another program writes plain text into an encrypted synced file (`.md.age`), vrtti keeps the note synced. On the next save or sync, vrtti encrypts that plain text back into the `.md.age` file and pushes the update.
- **Passphrase-locked device (`Ask for a passphrase at start` on).** Before unlock, the device lacks its private key in memory. Pulled revisions for plain synced files wait encrypted in IndexedDB until unlock, when vrtti writes the plain files to disk. Dirty plain synced files pause their push until unlock so conflict checks can decrypt remote revisions first.

## 4. Space-folder files and file names

### Today
vrtti creates a disk file only via `Save to disk…` (or a one-shot folder export in `Settings > Spaces`). Every file-backed note shows its file name as its sidebar title and never renames itself when line 1 changes. An untouched empty note disappears on close, except file-backed notes never count as empty on close. Encrypted note metadata syncs title, first line, language, PIN flag, and spellcheck choices, without a creation time.

### Desired changes
- **Folder ownership.** vrtti tracks space-folder files by stored file links and never imports unknown files from that directory. Files that other programs put into the space folder never become notes, and vrtti never writes over or deletes them.
- **Creation time in synced metadata.** Encrypted note metadata adds the note's creation timestamp (`createdAt`). Older notes without `createdAt` use the time when this device first received the note.
- **File name format.** Space-folder files use `yyyy-MM-dd-HH-mm-first-line.md` in local time (or `.md.age` when encrypted, with the type extension kept before `.age`).
- **Slug and collision rules.**
  1. Use the custom note title if set, or use line 1 without initial Markdown `#` marks.
  2. Make all letters lowercase, and keep diacritics and non-Latin alphabets.
  3. Replace runs of other characters with one `-`, trim outer `-`, and cut at 60 characters on a word end.
  4. Replace characters and reserved device names that Windows forbids, just like folder backup does today.
  5. Compare names without case against tracked and foreign files in the folder, and append `-2` (`-3`, ...) on any clash.
- **New note and one-time rename lifecycle.**
  1. A click on `+` in a folder-backed space opens an empty note in memory with no disk file yet.
  2. A close before any edit discards that empty note and leaves no blank file in the space folder.
  3. The first edit creates `yyyy-MM-dd-HH-mm.md` (or `.md.age`) in the space folder.
  4. On first cursor exit from line 1 or first close (when line 1 has text), vrtti renames the file once.
  5. Later edits to line 1 keep that file name stable, and only `Rename file…` renames the file after that.
  6. A note pulled from another device already has text, so vrtti writes its full file name right away.
- **Sidebar title.** Space-folder notes show their custom title or first line in the sidebar, never the timestamped file name.

## 5. Per-note overrides

### Today
Synced notes hide `Encrypt` and `Decrypt`, and `Save to disk…` on a synced note always writes an `.age` file. No note tracks whether it follows or overrides its space's storage mode.

### Desired changes
By default, every note in a space follows its space's storage place and form. Current row-menu commands create per-note overrides without a new dialog.

- `Encrypt` and `Decrypt` appear on any synced file on disk and override that note's form (`.md.age` versus plain `.md`).
- `Save to disk…` links a space note to a custom file path outside the space folder. For an `In the app` or plain-folder space note, `Save to disk…` suggests plain `.md` by default and writes encrypted `.age` when the chosen name ends in `.age` (hinted in the menu item, the save dialog file-type filter, and the status bar). If that note had a file in the space folder, vrtti deletes the old space-folder file.
- `Unlink file` moves a file-backed space note `In the app` (encrypted in IndexedDB) and leaves the disk file untouched.
- Whenever a space note overrides its space's place or form, its row menu shows `Follow space`. That action clears the override and moves or converts the note back to the space's current mode. When the space uses `In the app`, `Follow space` on a custom file keeps the note in the app, leaves the external file on disk, and reports that in the status bar.

## 6. Unified `Close` and `Move to trash`

### Today
In-app notes offer `Move to trash` (30-day app `Trash`, synced across the space for space notes). File-backed notes offer `Remove from list` instead, yet use the same red hover trash icon, Delete mode, and `Shift+click ×`. `Remove from list` leaves the file on disk, skips `Trash`, and detaches synced files into local copies elsewhere.

### Desired changes
Behavior depends only on current state, never on whether a file started from `Save to disk…` or `Open file…`. Every note sits in one of four states (local in app, local file, space in app, or space file). `Close` and `Move to trash` work the same way across all four states.

- **`Close` (`×`, `Alt+W`).** Removes the tab from `Open` and puts it on its shelf (`Recent` or the space drawer). Any file on disk stays untouched.
- **`Move to trash` (row menu, hover trash icon, Delete mode, `Shift+click ×`).** Saves the note text into 30-day app `Trash` and deletes any linked file from disk. For a space note, vrtti trashes the note for 30 days across every device in the space. Any other device with a space folder also deletes its file for that note. When a browser cannot delete a local file, vrtti refuses `Move to trash` and suggests reconnect or `Unlink file`.
- **`Restore` from `Trash`.** `Restore` or `Restore to <space>` puts the note back and writes its file back to disk. `Restore as local` on a trashed space note creates an in-app local copy in `Recent` with no space-folder file.
- **`Remove from list` goes away.** The trash button always trashes, and synced files never detach on trash.
- **`Unlink file` stays.** Available on any file-backed note to keep the note in the app and leave the file on disk.

## 7. External disk changes, folder trees, and unchanged parts

### External file deletion in a space folder
- **Today.** When a linked file disappears on disk, vrtti marks the row unavailable and leaves other devices untouched.
- **Desired.** If a space-folder file disappears while the space folder still exists, vrtti runs `Move to trash` across the space. Other devices move their local copy into 30-day `Trash`. This desktop puts open editor text into 30-day `Trash`, or fetches the last server revision before it pushes the delete.
- **Unmounted drive guard.** If the space folder itself is unreachable (for example on an unmounted drive), vrtti never auto-trashes any notes. Unsaved edits wait in the app until the folder returns. Edit conflicts still fork a local in-app conflict note rather than a conflict file in the folder.

### `Open folder` sidebar tree
- In a sidebar `Open folder` tree, a click on a space-folder file focuses or reopens that space note. It never opens a second local tab for that file.
- In `Open folder`, a click on any `.md.age` file that this device can decrypt opens it readable in the editor.

### Unchanged boundaries
- The sync server, SQLite tables, HTTP endpoints, and wire format do not change.
- Notes stored `In the app` always remain encrypted at rest in IndexedDB.
- Sidebar search still scans open tabs and opened sidebar `Open folder` trees only.
