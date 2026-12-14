# Implementation Plan: Space Folders and Plain Synced Files

Target specification: [space-folders-desired-changes.md](./space-folders-desired-changes.md).
Test specification: [space-folders-test-scenarios.md](./space-folders-test-scenarios.md).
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

## 1. Core Invariants and Local Data Model

Four simple rules keep `model/docs.js` readable and prevent special-case branches across sync, multi-window routing, and Trash:

1. **Disk form follows the file extension; wire encryption checks actual bytes.**
   - An in-app synced note (`!record.file`) always stores `age` ciphertext in `record.content` (`record.enc` set).
   - A file-backed note (`record.file`) intends encrypted disk storage when its name ends in `.age` (`wantsEncryptedDisk(record)`), and plain UTF-8 disk storage otherwise (`record.enc` undefined).
   - On push, `pushPayload` checks `age.isArmored(read.content)` on the bytes actually read. Plain UTF-8 bytes are encrypted on the fly for the space's current members. If `wantsEncryptedDisk(record)` is true (an external tool wrote plain text into an open or closed `.md.age` file), vrtti also writes that `age` ciphertext back to the `.md.age` file once unlocked.
2. **One multi-window ownership rule.**
   - Each window mutates its own open tabs (`mine.has(id)`). Only the sync leader processes closed notes (`!open.has(id)`) in `unsealPending()`, `sealSynced()`, `reencryptStale()`, the closed-file poll, and the one-time `sync.fullBodies` cursor reset.
   - Before bulk space-storage conversions, flush sibling windows over `BroadcastChannel` (`"flush-all"`, matching `"claim-space-tabs"`).
3. **One placement helper for space notes.**
   - Share one helper (`placeInSpace` / `restoreDiskPlacement`) across remote pulls, `Sync to <space>`, `sync.all`, `Move to <space>`, `Follow space`, `Restore`, and remote revival of an offline-trashed note.
4. **Pure filename logic outside `docs.js`.**
   - Put timestamp formatting, 60-character full-line slugging, Windows reserved-name checks, and case-insensitive `-2` collision picking in a small pure module `app/js/model/spacefiles.js`.

### Buffer record fields in [app/js/storage/idb.js](../app/js/storage/idb.js)

- **`SealedMeta.createdAt`**: Add `createdAt` (epoch ms) inside `meta.sealed` in [app/js/model/docs.js](../app/js/model/docs.js). Older notes without `createdAt` keep the local receipt time (`Date.now()`).
- **`SyncState.spaceSeq`**: Store the space-log position of the last wire revision on `record.sync` for plain synced files. Read `record.enc?.spaceSeq ?? record.sync?.spaceSeq ?? 0` in one helper (`wireSpaceSeq(record)`).
- **`BufferRecord.firstLine`**: Keep `record.firstLine` updated on all synced notes (plain or encrypted). Closed space-drawer rows render their title from `record.title` or `record.firstLine` with zero disk reads at startup.
- **`FileLink.spaceManaged` and `FileLink.needsFirstLineRename`**:
  - `spaceManaged: true` marks a file owned by its space folder.
  - `needsFirstLineRename: true` marks a newly created `yyyy-MM-dd-HH-mm.md` (or `.md.age`) file until vrtti renames it once with the first line.
- **`BufferRecord.spaceOverride`**: Optional local object `{ place?: "app" | "custom-file", form?: "plain" | "enc" }`. Absent means the note follows its space. Never synced.
- **`BufferRecord.pendingPull`**: Optional pulled `Change` (`age` ciphertext) stored in IndexedDB while passphrase-locked when an update arrives for a plain synced file (or a brand-new folder-space note). Applied by `unsealPending()` on unlock.
- **`BufferRecord.trashedFile`**: Optional `{ kind: "space" | "custom", handleId?: string, name: string, path?: string, form?: "plain" | "enc" }`. Saved when `Move to trash` puts the body into `record.content` and deletes the disk file, so `Restore` writes the file back.

### Per-device space storage settings

- **`sync.spaceStorage` (`SPACE_STORAGE_KEY`)** in [app/js/sync/client.js](../app/js/sync/client.js): Map each space name to `{ mode: "app" | "folder-plain" | "folder-enc", handleId?: string, path?: string }`. Add `SPACE_STORAGE_KEY` to the `on("setting")` reload list in `client.js`. Phones and browsers always use `"app"`.
- **Space-folder handles in `handles` store**: Tag space-folder directory records in [app/js/storage/idb.js](../app/js/storage/idb.js) with `space: <spaceName>`. Filter out `stored.space` in [app/js/model/folders.js](../app/js/model/folders.js) so closing an `Open folder` tree never deletes a space-folder handle, while `getAllHandles()` in [app/js/main.js](../app/js/main.js) keeps the Rust root alive across `pruneRoots`.
- **Cross-window file handles**: Broadcast `file-handle` (`put` and `delete`) messages on `BroadcastChannel` in [app/js/model/docs.js](../app/js/model/docs.js). In `adoptFromWindow()`, lazy-load unknown `handleId` entries before reading from disk, and keep `previous.content` (`loaded`) only when `previous.file?.handleId === record.file.handleId` and `Boolean(previous.enc) === Boolean(record.enc)`.
- **No IndexedDB schema version bump**: `DB_VERSION` stays `8`. All new fields are optional.

---

## 2. Implementation Steps

Plan for one commit per step so each stage stays reviewable and keeps the app runnable.

### Step 1: Native shell file deletion, save filters, stale-root recovery, and path identity

- **[src-tauri/src/disk.rs](../src-tauri/src/disk.rs)**:
  - Add `#[tauri::command] pub async fn disk_remove(window, app, root, path)`. Resolve the target inside `root`, check `fs::symlink_metadata` so directories are refused, and remove the file or symlink via `fs::remove_file`.
  - Add an optional `allow_age: Option<bool>` parameter to `disk_pick_save` so older and newer web builds stay compatible. When `allow_age` is true, add file-type filters (`Plain text (.md, .txt)`, `Encrypted age file (.age)`, and `All files (*)`).
  - In `Disk::root`, update both the early check (`if snapshot.verified && !snapshot.stale`) and the inner lock guard (`if !stored.verified || stored.stale`) so a drive that was unmounted at startup recovers automatically when mounted later.
- **[src-tauri/src/lib.rs](../src-tauri/src/lib.rs), [src-tauri/build.rs](../src-tauri/build.rs), [src-tauri/capabilities/default.json](../src-tauri/capabilities/default.json)**:
  - Register `disk_remove`, grant `allow-disk-remove`, and generate its permission file.
- **[app/js/storage/native.js](../app/js/storage/native.js), [app/js/storage/fsa.js](../app/js/storage/fsa.js)**:
  - Add `NativeFileHandle.prototype.remove()` calling `disk_remove` (rejecting with an error if an older desktop shell lacks the command).
  - In `NativeFileHandle.prototype.move()`, when `this.path === ""` (a standalone file root), replace the trailing filename in `this.rootPath` with `result.name` so `fullPath` and `isSameEntry` stay accurate after rename, `Encrypt`, or `Decrypt`.
  - Add `canRemoveFile(handle)` and `removeFile(handle)` in `fsa.js` (true for native handles, and checking `typeof handle.remove === "function"` plus `ensurePermission(handle, "readwrite")` on browser FSA handles).
  - Pass `types` (plain `.md`/`.txt` and encrypted `.age`) into `window.showSaveFilePicker` in `saveFilePicker` when encryption is available.
  - Add `isDirectoryReachable(dirHandle)` in `fsa.js` to test whether a space folder itself exists on disk.
  - Update `NativeHandle.prototype.isSameEntry` to compare normalized `fullPath` values (case-insensitive on Windows paths) when `root` IDs differ. Clicking a space-folder file inside an ancestor `Open folder` tree, `Open file…`, or OS `Open with` then matches `bufferForHandle`.

### Step 2: Rename `Titles only` to `Keep in drawer` and drop `RemoteStub`

- **[app/js/sync/client.js](../app/js/sync/client.js)**:
  - Remove `omitBody` (`&content=0`) from `pullSpace` and delete `rewrapStubs`.
  - Run the one-time `sync.fullBodies` migration in `sync.start()` (sync leader only, right after `readCursors()`): for every space in `"list"` mode or present in `getRemotes()`, reset `cursors[space] = 0`, clear the `remote` store, and save `sync.fullBodies = true`.
  - Remove the cursor reset from `reloadSettings()` when switching `"list"` to `"tab"`, because closed notes already exist locally in `buffers`.
- **[app/js/model/docs.js](../app/js/model/docs.js)**:
  - Delete `remotes`, `putStub`, `dropRemote`, `forgetRemotes`, `buildStub`, `applyStub`, `demoteToStub`, `trashRemoteStub`, `rewrapChange`, and `fetchSpaceStubs`.
  - Update `routeTarget()` so unknown notes in `"list"` (`Keep in drawer`) spaces without a live `spaceWin` return `null` (handled by the leader) instead of routing to `MAIN_WORKSPACE`.
  - Make the `ws` tab parameter optional in `createFromChange(change, ws)` (`if (ws) await workspaces.addTab(id, ws)`), and update `applyRemoteBatch` so `"list"` spaces create closed `BufferRecord` entries without adding tabs unless a live Space Window owns the space.
  - Keep `claimSpaceTabs` offline by claiming open tabs from other windows plus `closedSpaceBuffers(space)`.
- **[app/js/ui/settings.js](../app/js/ui/settings.js), [app/js/ui/dialog.js](../app/js/ui/dialog.js), [app/js/ui/sidebar.js](../app/js/ui/sidebar.js), [app/js/main.js](../app/js/main.js)**:
  - Rename `"Titles only"` to `"Keep in drawer"` in `SPACE_MODES` and invite dialogs, and update the remaining title-only strings in `settings.js` (`more` text) and `main.js` (`added` notice and join hints).
  - Remove `makeStubRow`, `stubMenu`, `remote.open`, and `remote.trash`. Space drawers render `closedSpaceBuffers(space)` only.

### Step 3: Plain synced files, wire encryption, and `createdAt` metadata

- **`sealMeta` and `applyMeta` in [app/js/model/docs.js](../app/js/model/docs.js)**:
  - Include `createdAt: record.createdAt` in `sealMeta`. Apply `fields.createdAt` onto `record.createdAt` in `applyMeta` when valid.
  - In `applyMeta`, when `record.file && !wantsEncryptedDisk(record)`, keep `record.enc` undefined and copy `meta.enc?.spaceSeq` to `record.sync.spaceSeq`.
  - Keep `record.firstLine` updated on all synced records during edits, disk reads, and pulls.
- **Push and re-encrypt path ([app/js/model/docs.js](../app/js/model/docs.js), [app/js/sync/client.js](../app/js/sync/client.js))**:
  - Allow plain synced files (`b.kind === "file" && b.file && !b.enc`) in `dirtyRecords()`, while holding back untouched empty `rev === 0` notes (`isEmpty(b) && b.sync.rev === 0`) until their first edit or title.
  - In `pushable()`, skip records with `record.pendingPull`, and skip non-tombstone plain synced files (or `.age` files whose disk bytes need re-encryption) while `!keyring.isUnlocked`. Tombstones carry no text and still push while locked.
  - In `pushPayload`, check `age.isArmored(read.content)`. When `read.content` is plain UTF-8, encrypt it on the fly for `spaces.recipients(space)` at `sentSpaceSeq = spaces.logSeq(space)`. If `wantsEncryptedDisk(record)` is true (external plain write into an open or closed `.md.age` file), write that `age` ciphertext back to the `.md.age` file on disk and restore `record.enc`.
  - Pass `sentSpaceSeq` from `pushPayload` through `afterPush` and the `"pushed"` channel message so the owning window updates `record.sync.spaceSeq`. Call `keyring.rekeyDone([id], encryptedIds())` in `afterPush` once a plain synced file's push lands, so old keys stay available if a 409 arrives first.
  - Include all synced notes in `encryptedIds()` and `reencryptStale()` (using `wireSpaceSeq(record)`). For plain synced files, `reencryptStale()` marks `rewrap = true, dirty = true` without rewriting the plain disk file.
- **Pull, `sealSynced`, and lock/unlock path ([app/js/model/docs.js](../app/js/model/docs.js))**:
  - In `sealSynced()`, skip plain synced files (`record.file && !wantsEncryptedDisk(record)`). Only seal legacy pre-§27 plain in-app notes (`!record.file`, with `purge = true`) and `.age` files whose `record.enc` was cleared (`wantsEncryptedDisk(record)`, without `purge`).
  - When unlocked and pulling into a plain synced file, decrypt `change.content` to UTF-8, compare decrypted plaintext against local plaintext for conflict forking, and write plain UTF-8 to disk.
  - When locked (`!keyring.isUnlocked`) and pulling into a plain synced file, store `record.pendingPull = change` in IndexedDB without touching the plain disk file.
  - Scope `unsealPending()` to this window's open tabs plus closed notes in the sync leader. On unlock, unseal metadata, apply `pendingPull` (running the plaintext conflict check and writing the plain file), materialize any brand-new folder-space notes that arrived while locked, and trigger `syncNow()`.

### Step 4: Space folders, file names, first-line rename, and per-note overrides

- **File naming helper (`app/js/model/spacefiles.js`)**:
  - Format `record.createdAt` in local time as `yyyy-MM-dd-HH-mm`.
  - Build the 60-character slug from `record.title` or the **full first non-blank line** of the note text (not 40-char `record.firstLine`, stripping leading Markdown `#` marks): NFC-normalize, lowercase, replace runs outside `[\p{L}\p{M}\p{N}]` with `-`, trim outer `-`, cut at 60 characters on a `-` boundary when present, guard Windows reserved names (reusing [app/js/model/backup.js](../app/js/model/backup.js)), and append `.md` or `.md.age`.
  - Check candidate names without case against a `Set` of lowercase names in the folder (`listDirectory` once per batch plus tracked names) and append `-2` (`-3`, ...) on any clash.
- **New-note and one-time rename lifecycle ([app/js/model/docs.js](../app/js/model/docs.js), [app/js/editor/editor.js](../app/js/editor/editor.js), [app/js/main.js](../app/js/main.js))**:
  - Keep new empty notes in a folder-backed space (both `+` in `create()` and a Space Window's initial blank note in `start()`) in memory with no disk file until the first edit. Closing before any edit discards with zero disk file.
  - Update `buffer.save` (`Ctrl+S` in `main.js`) so an unwritten note that follows a space folder calls `store.saveNow(target)` instead of opening `Save to disk…`.
  - On the first edit's `writeStage`, create `yyyy-MM-dd-HH-mm.md` (or `.md.age`) in the space folder with `spaceManaged: true` and `needsFirstLineRename: true` (or write the full slugged name directly if the cursor already left line 1 with text).
  - In `editor.js`, detect when the main cursor leaves line 1 (`prevLine === 1 && headLine > 1`) and notify the store. Serialize the one-time rename behind any in-flight `writeStage` for that buffer. In `close()`, flush and run the one-time rename (persisting and broadcasting `"file-handle"`) *before* `workspaces.removeTab(id)`. Clear `needsFirstLineRename` if the user runs `Rename file…` first.
  - Write pulled remote notes in both `createFromChange` and `applyRemoteBatch` with their full file name right away through the shared `placeInSpace` helper (holding them encrypted in IndexedDB while passphrase-locked until `unsealPending()`).
- **Sidebar titles and rename modes ([app/js/model/docs.js](../app/js/model/docs.js), [app/js/ui/sidebar.js](../app/js/ui/sidebar.js), [app/js/main.js](../app/js/main.js))**:
  - Update `updateContent()` to set `liveFirstLines` and `record.firstLine` for `spaceManaged` files on every keystroke. In `titleOf(record)`, return `record.file.name` (or `record.trashedFile.name` in Trash) only for non-`spaceManaged` files.
  - Pass `{ id, name, target: "file" | "title" }` from `startRename` to `buffer.rename`: `Rename file…` pre-fills `record.file.name` (selecting the stem before `.md` or `.md.age`), while `Rename…` and `Use first line` edit `record.title`.
- **Desktop space storage settings and bulk conversion ([app/js/ui/settings.js](../app/js/ui/settings.js), [app/js/sync/client.js](../app/js/sync/client.js), [app/js/model/docs.js](../app/js/model/docs.js), [app/js/main.js](../app/js/main.js))**:
  - Extend `settings.js` `type: "list"` rows on `isDesktop` to render a second `<select>` (`In the app`, `Folder, plain files`, `Folder, encrypted files`), show the folder path in the row hint, and show a `change folder` button when folder-backed.
  - Prompt for keyring unlock (and PIN unlock when the space has PIN-locked notes and the target is `Folder, plain files`), flush sibling windows (`"flush-all"`), and convert all non-overridden notes in that space (skipping unreadable courier notes cleanly).
  - On `change folder`, open `pickFolder()` and ask via `choose()` whether to `Move notes to new folder` or `Leave old copies behind`, leaving foreign files untouched.
  - Use `placeInSpace` in `attachSync()` (`Sync to <space>` and `sync.all` for in-app local notes) and `move()` (`Move to <space>`, clearing `spaceOverride` and deleting any old `spaceManaged` file).
  - In `loseSpace(space)`, clear the space's storage entry and delete its space-folder handle record.
- **Per-note overrides ([app/js/ui/sidebar.js](../app/js/ui/sidebar.js), [app/js/model/docs.js](../app/js/model/docs.js), [app/js/main.js](../app/js/main.js))**:
  - Add `Save to disk…` (`file.saveAs`) to `rowMenu` when `hasDisk` is true, with hint `"Plain .md, or end in .age to encrypt"`. Suggest `.md` by default for `In the app` and plain-folder space notes (`.md.age` for encrypted-folder space notes). Prompt for keyring unlock and PIN when saving an encrypted or PIN-locked note as plain `.md`. Check `!(await sameEntry(oldHandle, newHandle))` before deleting an old `spaceManaged` file, call `dropBody` when saving a closed note, set `spaceOverride = { place: "custom-file", form }`, and show a status bar notice confirming plain vs encrypted save.
  - Remove the forced `"Encrypt and sync"` dialog in `doc.sync.on` so syncing an existing plain local file keeps it plain on disk with `spaceOverride = { place: "custom-file", form: "plain" }`.
  - Update `unlinkFile` to encrypt space notes into IndexedDB, skip copying `spaceManaged` timestamped filenames into `record.title`, and set `spaceOverride = { place: "app" }` when the space uses a folder (or clear `spaceOverride` when the space uses `In the app`).
  - Show `Encrypt` / `Decrypt` in `rowMenu` for synced disk files (`record.sync && record.file`), using the `"space"` preset. Keep both actions local: `encrypt()` does not set `record.sync.purge` on synced files, and `decrypt()` keeps `record.firstLine` and copies `record.enc?.spaceSeq` to `record.sync.spaceSeq`.
  - Show `Follow space` (`doc.followSpace`) in `rowMenu` whenever `record.spaceOverride` differs from the space's mode (prompting for unlock and PIN when converting to plain `.md`, and dropping body memory for closed notes). When the space uses `In the app`, move a custom file note into the app, leave the external custom file on disk, and show `statusbar.notice("kept in app; file left on disk")`.

### Step 5: Unified `Close`, `Move to trash`, and external space-folder deletion

- **Unified `Move to trash` and `Restore` ([app/js/model/docs.js](../app/js/model/docs.js), [app/js/ui/sidebar.js](../app/js/ui/sidebar.js), [app/js/main.js](../app/js/main.js))**:
  - Remove `Remove from list` labels, tooltips, detach-on-trash logic, and the legacy `file.unwritten` refusal in `main.js`, `sidebar.js`, and `docs.js`.
  - In `trashBuffer(id)`:
    - When `record.file` is set, check `canRemoveFile(handle)` and read the note text (from `record.content` when loaded or `unwritten`, else from disk). Await `removeFile(handle)` (treating `NotFoundError` as already gone) *before* mutating the record. If deletion fails (browser without permission/API, or older shell without `disk_remove`), refuse `Move to trash` and show `"Cannot delete file on disk; reconnect or Unlink file"`.
    - Store the body in `record.content` (encrypted with `"space"` preset for space notes), save `record.trashedFile`, clear `record.file`, and set `record.trashedAt` (queuing `tombstone: "deleted"` for space notes with `rev > 0`).
  - In background `trashNote(id)` (remote `deleted` tombstone or `loseSpace`):
    - When `record.file` is set, read and delete the disk file inside `try/catch` so an unmounted drive or missing browser gesture never stalls the sync pull cursor.
    - Encrypt plain text for 30-day `Trash` with `"space"` when `spaces.recipients(space)` is non-empty, falling back to `"this-device"` when `spaces.recipients(space)` is empty (after `loseSpace`).
  - Use the shared `restoreDiskPlacement` helper across all three restore/revive paths:
    1. Offline in-place `Restore to <space>` (`isUserTrashed` before the `deleted` tombstone pushes).
    2. Post-push `Restore` / `Restore to <space>`.
    3. Remote edit revival of an offline-trashed note in `applyRemote()`.
  - `Restore as local` on a trashed space note creates an in-app local copy in `Recent` with no disk file.
  - Delete `record.trashedFile?.handleId` inside `forget()` and `hidePendingDelete()` so `deleteForever`, `emptyOldTrash`, and settled tombstones never leak handles.
- **External deletion in space folders ([app/js/model/docs.js](../app/js/model/docs.js))**:
  - In `comparePass()`, also stat unread open `spaceManaged` tabs (`typeof record.content !== "string"`) and route `NotFoundError` on active or inactive open `spaceManaged` tabs to the external-deletion handler.
  - In the sync leader's closed-file poll (on focus, 30-second interval, and pre-push), check `isDirectoryReachable(spaceDir)` once per folder-backed space first; skip the entire space when unreachable (unmounted drive).
  - When a `spaceManaged` file fails with `NotFoundError` (and has no `file.unwritten` pending write):
    1. Re-read `getBuffer(id)` and `getHandle(handleId)` from IndexedDB once so a cross-window rename or unlink never looks like a deleted file, and confirm `isDirectoryReachable(spaceDir)`.
    2. Obtain the note body for 30-day `Trash` from in-memory text, or via `sync.fetchDoc(id)` for closed notes (`rev > 0`). Keep `record.sync.rev` unchanged when queuing `tombstone: "deleted"` so any unseen newer server edit returns `409` and revives the note; forget an unpushed (`rev === 0`) or `404` empty record cleanly, and wait if offline before pushing a blind delete.
    3. Store the encrypted body in `record.content`, save `trashedFile`, set `trashedAt` and `tombstone: "deleted"`, close any open tab, and trigger sync.

### Step 6: Precache, docs, verification, and `tests-backlog/`

- Regenerate service worker precache and build stamp with `python3 app/tools/gen_sw.py`, and verify imports with `python3 app/tools/check_imports.py`.
- Run `CARGO_TARGET_DIR=/tmp/cargo-target cargo check --manifest-path src-tauri/Cargo.toml` with an explicit timeout to verify the Rust shell changes.
- Update [architecture.md](../architecture.md) and [docs/note-lifecycle.html](./note-lifecycle.html) to match the new storage modes, `Keep in drawer`, and unified `Move to trash`.
- Verify live flows in Chromium with Playwright against a local static server and a local `Vrtti.Server` instance following [space-folders-test-scenarios.md](./space-folders-test-scenarios.md). Do not commit Playwright test scripts.
- Commit black-box test proposals in `tests-backlog/` covering `Keep in drawer` offline bodies, desktop space folders and first-line naming, plain synced files and overrides, and unified `Move to trash` with external deletion.
