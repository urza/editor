# Implementation Plan: Space Folders and Plain Synced Files

Target specification: [space-folders-desired-changes.md](./space-folders-desired-changes.md).
The sync server, SQLite schema, HTTP routes, and wire format in [Sealed.cs](../server/Vrtti.Server/Sealed.cs) do not change.

```mermaid
flowchart LR
  Editor["Editor (UTF-8 in memory)"]
  AppIDB["In the app: IndexedDB (age)"]
  PlainDisk["Plain disk file (.md)"]
  EncDisk["Encrypted disk file (.md.age)"]
  Wire["Sync wire & server (age only)"]

  Editor --> AppIDB
  Editor --> PlainDisk
  Editor --> EncDisk
  AppIDB <--> Wire
  PlainDisk <-->|"encrypt on push / decrypt on pull"| Wire
  EncDisk <--> Wire
```

## 1. Local Data Model

### Buffer record fields in [app/js/storage/idb.js](../app/js/storage/idb.js)

- **`SealedMeta.createdAt`**: Add `createdAt` (epoch ms) inside `meta.sealed` in [app/js/model/docs.js](../app/js/model/docs.js). When an older note lacks `createdAt`, keep the local receipt timestamp (`Date.now()`).
- **`BufferRecord.enc` rule**: Keep `record.enc` present only when the stored body (`record.content` or disk file) holds `age` ciphertext. A plain synced file on disk has `record.enc = undefined` and `record.sync` set.
- **`SyncState.spaceSeq`**: Track the space-log position of the last server revision on `record.sync` for plain synced files. Member changes and passphrase switches read `record.sync.spaceSeq` so the device pushes a re-encrypted revision without rewriting the plain file on disk.
- **`BufferRecord.firstLine`**: Maintain `record.firstLine` on every synced note, including plain space-folder files whose body does not live in IndexedDB. Closed space-drawer rows render their title from `record.title` or `record.firstLine` with zero disk reads at startup.
- **`FileLink.spaceManaged` and `FileLink.needsFirstLineRename`**:
  - `spaceManaged: true` marks a file owned by its space folder.
  - `needsFirstLineRename: true` marks a newly created `yyyy-MM-dd-HH-mm.md` (or `.md.age`) file until vrtti renames it once with the first line.
- **`BufferRecord.spaceOverride`**: Optional local object `{ place?: "app" | "custom-file", form?: "plain" | "enc" }`. Absent means the note follows its space. This field never syncs.
- **`BufferRecord.pendingPull`**: Optional pulled `Change` (`age` ciphertext) stored in IndexedDB when a passphrase-locked device receives an update for a plain synced file (or a brand-new folder-space note). `unsealPending()` applies it on unlock.
- **`BufferRecord.trashedFile`**: Optional `{ kind: "space" | "custom", handleId?: string, name: string, path?: string, form?: "plain" | "enc" }`. `Move to trash` reads the file text into `record.content` (encrypted for space and encrypted local notes), deletes the disk file, drops `record.file`, and keeps `trashedFile` so `Restore` writes the file back.

### Per-device space storage settings

- **`sync.spaceStorage` (`SPACE_STORAGE_KEY`)** in [app/js/sync/client.js](../app/js/sync/client.js): Map each space name to `{ mode: "app" | "folder-plain" | "folder-enc", handleId?: string, path?: string }`. Phones and browsers always resolve to `"app"`.
- **Space-folder handles in `handles` store**: Tag space-folder directory records in [app/js/storage/idb.js](../app/js/storage/idb.js) with `space: <spaceName>`. Filter out `stored.space` in [app/js/model/folders.js](../app/js/model/folders.js) so closing a sidebar `Open folder` tree never deletes a space-folder handle, while `getAllHandles()` in [app/js/main.js](../app/js/main.js) keeps the Rust root alive across `pruneRoots`.
- **Cross-window file handles**: Broadcast `file-handle` (`put` and `delete`) messages on the `BroadcastChannel` in [app/js/model/docs.js](../app/js/model/docs.js) and lazy-load unknown `handleId` entries in `adoptFromWindow`. Secondary windows and Space Windows then resolve new or renamed space-folder files immediately.
- **No IndexedDB schema version bump**: `DB_VERSION` stays `8`. All new record fields are optional, and the one-time full-body cursor migration clears the unused `remote` store on startup.

---

## 2. Implementation Steps

Plan for one commit per step so each stage stays reviewable and keeps the app runnable.

### Step 1: Native shell file deletion, save filters, stale-root recovery, and path identity

- **[src-tauri/src/disk.rs](../src-tauri/src/disk.rs)**:
  - Add `#[tauri::command] pub async fn disk_remove(window, app, root, path)`. Resolve the target inside `root`, check `fs::symlink_metadata` so directories are refused, and remove the file or symlink via `fs::remove_file`.
  - Add file-type filters to `Picker::Save` (`Plain text (.md, .txt)`, `Encrypted age file (.age)`, and `All files (*)`) when encryption is available so the native OS Save dialog shows `.age` as an explicit option alongside plain `.md`.
  - In `Disk::root`, re-run `canonical_for` whenever `!snapshot.verified || snapshot.stale`. A drive that was unmounted at app start then recovers automatically as soon as the user mounts it.
- **[src-tauri/src/lib.rs](../src-tauri/src/lib.rs), [src-tauri/build.rs](../src-tauri/build.rs), [src-tauri/capabilities/default.json](../src-tauri/capabilities/default.json)**:
  - Register `disk_remove`, grant `allow-disk-remove`, generate its permission file, and add `"remove": true` to `window.vrttiDesktop` in `desktop_marker_js`.
- **[app/js/model/capabilities.js](../app/js/model/capabilities.js), [app/js/storage/native.js](../app/js/storage/native.js), [app/js/storage/fsa.js](../app/js/storage/fsa.js)**:
  - Export `canRemoveDisk` (`window.vrttiDesktop?.remove === true`) for shell version checks.
  - Add `NativeFileHandle.prototype.remove()` calling `disk_remove`.
  - Add `canRemoveFile(handle)` and `removeFile(handle)` in `fsa.js` (calling `handle.remove()` after `ensurePermission(handle, "readwrite")` on Chromium FSA handles).
  - Pass `types` (plain `.md`/`.txt` and encrypted `.age`) into `window.showSaveFilePicker` in `saveFilePicker` when encryption is available, matching the native Save dialog.
  - Add `isDirectoryReachable(dirHandle)` in `fsa.js` to test whether a space folder itself exists on disk.
  - Update `NativeHandle.prototype.isSameEntry` to compare normalized `fullPath` values (case-insensitive on Windows paths) when `root` IDs differ. Clicking a space-folder file inside an ancestor `Open folder` tree, `Open file…`, or OS `Open with` then matches `bufferForHandle` instead of opening a duplicate local tab.

### Step 2: Rename `Titles only` to `Keep in drawer` and drop `RemoteStub`

- **[app/js/sync/client.js](../app/js/sync/client.js)**:
  - Remove `omitBody` (`&content=0`) from `pullSpace` and delete `rewrapStubs`.
  - Add a one-time startup migration (`sync.fullBodies` in `settings`): for every space in `"list"` mode or present in `getRemotes()`, reset `cursors[space] = 0`, clear the `remote` store, and save `sync.fullBodies = true`. The first sync pulls full encrypted bodies for those notes without opening tabs.
  - Remove the cursor reset from `reloadSettings()` when switching `"list"` to `"tab"`, because closed notes already exist locally in `buffers`.
- **[app/js/model/docs.js](../app/js/model/docs.js)**:
  - Delete `remotes`, `putStub`, `dropRemote`, `forgetRemotes`, `buildStub`, `applyStub`, `demoteToStub`, `trashRemoteStub`, `rewrapChange`, and `fetchSpaceStubs`.
  - In `applyRemote` and `applyRemoteBatch`, create full `BufferRecord` entries for unknown notes in `"list"` (`Keep in drawer`) spaces. Add tabs to `workspaces` only when `mode === "tab"` or a live Space Window owns the space.
  - Keep `claimSpaceTabs` offline by claiming open tabs from other windows plus `closedSpaceBuffers(space)`.
- **[app/js/ui/settings.js](../app/js/ui/settings.js), [app/js/ui/dialog.js](../app/js/ui/dialog.js), [app/js/ui/sidebar.js](../app/js/ui/sidebar.js), [app/js/main.js](../app/js/main.js)**:
  - Rename `"Titles only"` to `"Keep in drawer"` in `SPACE_MODES` and invite hints.
  - Remove `makeStubRow`, `stubMenu`, `remote.open`, and `remote.trash`. Space drawers now render `closedSpaceBuffers(space)` only.

### Step 3: Plain synced files, wire encryption, and `createdAt` metadata

- **`sealMeta` and `applyMeta` in [app/js/model/docs.js](../app/js/model/docs.js)**:
  - Include `createdAt: record.createdAt` in `sealMeta`. Apply `fields.createdAt` onto `record.createdAt` in `applyMeta` when valid.
  - Keep `record.firstLine` updated on all synced records (plain or encrypted) during edits, disk reads, and pulls.
- **Push path ([app/js/model/docs.js](../app/js/model/docs.js), [app/js/sync/client.js](../app/js/sync/client.js))**:
  - Allow plain synced files (`b.kind === "file" && b.file && !b.enc`) in `dirtyRecords()`.
  - Filter plain synced files out of `pushable()` while `!keyring.isUnlocked` so conflict checks can decrypt remote revisions after unlock.
  - In `pushPayload`, when a synced note has `!record.enc`, encrypt the plain body on the fly with `codec.encode(read.content, wireEnc, keyring, spaces.recipients(space))`, set `meta.enc = wireEnc`, and update `record.sync.spaceSeq` in `afterPush`.
  - Include synced plain files in `encryptedIds()` and `reencryptStale()` (checking `record.sync.spaceSeq` against `spaces.logSeq(space)`) so member list changes mark `rewrap = true, dirty = true`.
- **Pull and lock/unlock path ([app/js/model/docs.js](../app/js/model/docs.js))**:
  - When unlocked and pulling into a plain synced file (`record.file && !record.enc`), decrypt `change.content` to UTF-8, compare plaintext against local disk/editor plaintext for conflict forking, and write plain UTF-8 to disk.
  - When locked (`!keyring.isUnlocked`) and pulling into a plain synced file, store `record.pendingPull = change` in IndexedDB without touching the plain disk file. In `unsealPending()`, apply `pendingPull` (running the plaintext conflict check and writing the plain file) and trigger `syncNow()`.
- **External plain write into `.md.age`**:
  - Remove the `record.file` detach branch from `sealSynced()`.
  - When `readBody` / `takeDisk` reads non-`age` UTF-8 text from a synced file whose target form is encrypted (`.age`), keep `record.sync`, update `record.firstLine`, encrypt the text back into the `.age` file on the next save or sync (once unlocked), and mark the note dirty.

### Step 4: Space folders, file names, first-line rename, and per-note overrides

- **File naming helper (`app/js/model/spacefiles.js`)**:
  - Format `record.createdAt` in local time as `yyyy-MM-dd-HH-mm`.
  - Build the slug from `record.title` or line 1 (stripping leading Markdown `#` marks): NFC-normalize, lowercase, replace runs of characters outside `[\p{L}\p{M}\p{N}]` with `-`, trim outer `-`, cut at 60 characters on a `-` boundary when present, guard Windows reserved names (reusing the rule from [app/js/model/backup.js](../app/js/model/backup.js)), and append `.md` or `.md.age`.
  - Check candidate names without case against a `Set` of lowercase names in the folder (`listDirectory` once per batch plus tracked names) and append `-2` (`-3`, ...) on any clash.
- **New-note and one-time rename lifecycle ([app/js/model/docs.js](../app/js/model/docs.js), [app/js/editor/editor.js](../app/js/editor/editor.js))**:
  - Keep `create()` notes in a folder-backed space in memory with no disk file yet. Closing before any edit hits `isEmpty(record)` and leaves no file on disk.
  - On the first edit's `writeStage`, create `yyyy-MM-dd-HH-mm.md` (or `.md.age`) in the space folder with `spaceManaged: true` and `needsFirstLineRename: true` (or write the full slugged name directly if the cursor already left line 1 with text).
  - In `editor.js`, detect when the main cursor leaves line 1 (`prevLine === 1 && headLine > 1`) and notify the store. On that event or in `close()`, if `record.file?.needsFirstLineRename` is true and line 1 (or `record.title`) produces a non-empty slug, rename the file once via `moveFile` and clear `needsFirstLineRename`. Clear `needsFirstLineRename` if the user runs `Rename file…` first.
  - Write pulled remote notes immediately with their full file name (holding brand-new notes encrypted in IndexedDB if pulled while passphrase-locked, then writing their space-folder files in `unsealPending()`).
- **Sidebar titles and rename modes ([app/js/model/docs.js](../app/js/model/docs.js), [app/js/ui/sidebar.js](../app/js/ui/sidebar.js), [app/js/main.js](../app/js/main.js))**:
  - In `titleOf(record)`, return `record.file.name` only for non-`spaceManaged` files. Space-folder notes display `record.title` or their first line.
  - Pass rename target (`"file"` vs `"title"`) into `startRename`: `Rename file…` pre-fills `record.file.name` (selecting the stem before `.md` or `.md.age`), while `Rename…` and `Use first line` edit `record.title`.
- **Desktop space storage settings and bulk conversion ([app/js/ui/settings.js](../app/js/ui/settings.js), [app/js/sync/client.js](../app/js/sync/client.js), [app/js/model/docs.js](../app/js/model/docs.js), [app/js/main.js](../app/js/main.js))**:
  - Extend `settings.js` `type: "list"` rows on `isDesktop` to render a second `<select>` (`In the app`, `Folder, plain files`, `Folder, encrypted files`), display the folder path in the row hint, and show a `change folder` button when folder-backed.
  - Prompt for unlock when needed, pick a folder on first switch to a folder mode, and convert all non-overridden notes in that space (`In the app` to folder writes files and strips `content` from IndexedDB; plain to/from encrypted rewrites and toggles `.age`; folder to `In the app` encrypts into IndexedDB and deletes space-folder files).
  - On `change folder`, open `pickFolder()` and ask via `choose()` whether to `Move notes to new folder` (writes into new folder and deletes tracked files from old folder) or `Leave old copies behind` (writes into new folder only). Foreign files in the old folder stay untouched.
  - In `move(id, destSpace)`, clear `spaceOverride`, apply `destSpace`'s storage mode, and delete any old `spaceManaged` file.
  - In `loseSpace(space)`, clear the space's storage entry and delete its space-folder handle record.
- **Per-note overrides ([app/js/ui/sidebar.js](../app/js/ui/sidebar.js), [app/js/model/docs.js](../app/js/model/docs.js), [app/js/main.js](../app/js/main.js))**:
  - Add `Save to disk…` (`file.saveAs`) to `rowMenu` when `hasDisk` is true, with one-line menu hint `"Plain .md, or end in .age to encrypt"`. Suggest `.md` by default for `In the app` and plain-folder space notes (`.md.age` for encrypted-folder space notes), write `.age` ciphertext whenever the chosen name ends in `.age`, show a brief status bar notice confirming plain vs encrypted save (for `Ctrl+S` / `Ctrl+Shift+S` callers too), delete any old `spaceManaged` file, and set `spaceOverride = { place: "custom-file", form }`.
  - Remove the forced `"Encrypt and sync"` dialog in `doc.sync.on` so syncing an existing plain local file keeps it plain on disk with `spaceOverride = { place: "custom-file", form: "plain" }`.
  - Update `unlinkFile` to encrypt space notes into IndexedDB, skip copying `spaceManaged` timestamped filenames into `record.title`, and set `spaceOverride = { place: "app" }` when the space uses a folder (or clear `spaceOverride` when the space uses `In the app`).
  - Show `Encrypt` / `Decrypt` in `rowMenu` for synced disk files (`record.sync && record.file`), encrypting with the `"space"` preset and setting or clearing `spaceOverride.form`.
  - Show `Follow space` (`doc.followSpace`) in `rowMenu` whenever `record.spaceOverride` differs from the space's mode, with a dynamic menu hint describing the target action. When the space uses a folder, move or convert the file into the space folder (deleting any old custom file). When the space uses `In the app`, move a custom file note into the app, leave the external custom file on disk, and show `statusbar.notice("kept in app; file left on disk")`.

### Step 5: Unified `Close`, `Move to trash`, and external space-folder deletion

- **Unified `Move to trash` and `Restore` ([app/js/model/docs.js](../app/js/model/docs.js), [app/js/ui/sidebar.js](../app/js/ui/sidebar.js), [app/js/main.js](../app/js/main.js))**:
  - Remove `Remove from list` labels, tooltips, and detach-on-trash logic. Row menus, hover trash icons, Delete mode, and `Shift+click ×` all invoke `Move to trash`.
  - In `trashBuffer(id)`:
    - When `record.file` is set, verify `canRemoveFile(handle)` first. When a browser cannot delete the local file (missing API or denied/prompt permission), refuse `Move to trash` and show `"Cannot delete file on disk; reconnect or Unlink file"`.
    - Read the note text before deletion, delete the disk file via `removeFile(handle)` (treating `NotFoundError` as already gone when text is in memory or fetched), store the body in `record.content` (encrypted with `"space"` preset for space notes), save `record.trashedFile`, clear `record.file`, and set `record.trashedAt`.
    - For space notes, queue `tombstone: "deleted"` across the space.
  - In `trashNote(id)` (remote `deleted` tombstone or `loseSpace`): when the local copy has `record.file`, read its text into encrypted `record.content`, delete the disk file via `removeFile`, store `trashedFile`, and move the record to 30-day `Trash`.
  - In `restore(id, { toSpace })`:
    - `Restore` (local file) and `Restore to <space>` write the file back to disk (to `trashedFile.handleId` for custom files, or into the space folder for space-folder notes) and re-link `record.file`.
    - `Restore as local` on a trashed space note creates an in-app local copy in `Recent` with no disk file and cleans up any `trashedFile.handleId`.
  - Clean up `trashedFile.handleId` in `deleteForever` and `emptyOldTrash`. Keep 30-day `expireOldRecent` behavior unchanged for closed local files (forgetting the old `Recent` link without deleting the user's file on disk).
- **External deletion in space folders ([app/js/model/docs.js](../app/js/model/docs.js))**:
  - Check both open tabs (`comparePass`) and closed space-folder files (in the sync leader on focus, 30-second poll, and pre-push pass).
  - When a `spaceManaged` file fails with `NotFoundError` (and has no `file.unwritten` pending write):
    1. Call `isDirectoryReachable(spaceDir)`. If false (unmounted drive or unreachable folder), do nothing and never auto-trash.
    2. If `spaceDir` is reachable, obtain the note body for 30-day `Trash` from in-memory open text, or via `sync.fetchDoc(id)` before pushing the delete (waiting if offline so no blind delete goes out without a Trash copy).
    3. Store the encrypted body in `record.content`, save `trashedFile`, set `trashedAt` and `tombstone: "deleted"`, close any open tab, and trigger sync.

### Step 6: Precache, docs, verification, and `tests-backlog/`

- Regenerate service worker precache and build stamp with `python3 app/tools/gen_sw.py`, and verify imports with `python3 app/tools/check_imports.py`.
- Run `CARGO_TARGET_DIR=/tmp/cargo-target cargo check --manifest-path src-tauri/Cargo.toml` with an explicit timeout to verify the Rust shell changes.
- Update [architecture.md](../architecture.md) and [docs/note-lifecycle.html](./note-lifecycle.html) to match the new storage modes, `Keep in drawer`, and unified `Move to trash`.
- Verify live flows in Chromium with Playwright against a local static server and a local `Vrtti.Server` instance (including simulated `vrttiDesktop` IPC for space-folder modes, plain/encrypted sync round-trips, passphrase-locked pulls, first-line file rename, per-note overrides, `Move to trash` + `Restore`, external file deletion vs unmounted folder, and `Open folder` clicks). Do not commit Playwright test scripts.
- Commit black-box test proposals in `tests-backlog/` for:
  1. `Keep in drawer` offline note bodies and space drawers.
  2. Desktop space folders, file naming, one-time first-line rename, and mode/path changes.
  3. Plain synced files, passphrase-locked pulls/pushes, external `.md.age` plain writes, and per-note overrides (`Follow space`).
  4. Unified `Close` and `Move to trash`, `Restore`, and external space-folder deletion with unmounted-drive guard.
