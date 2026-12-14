# Playwright test scenarios: space folders and plain synced files

Companion test specification for `docs/space-folders-desired-changes.md`. Each scenario targets a Playwright test agent. Every scenario defines explicit **Pass** and **Fail** criteria and fails deterministically on `upstream/main` before implementation.

## 1. Test environment and global rules

### Services and isolated devices
- Start a local static HTTP server for `app/` on `127.0.0.1:<appPort>`.
- Start `Vrtti.Server` (`dotnet run --project server/Vrtti.Server`) on `127.0.0.1:<apiPort>` with a fresh temporary SQLite `VRTTI_DB`, a random `VRTTI_TOKEN`, and `VRTTI_ORIGINS=http://127.0.0.1:<appPort>`.
- Give each simulated device its own Playwright `BrowserContext` so IndexedDB, `localStorage`, and offline state stay isolated:
  - **Web device:** `1280x800` viewport with a fine pointer and no `window.vrttiDesktop`. Stub `showOpenFilePicker`, `showSaveFilePicker`, and `showDirectoryPicker` with Origin Private File System (OPFS) handles where browser file pickers are tested.
  - **Phone device:** `390x844` viewport with `isMobile: true` and `hasTouch: true` so `html.phone` activates.
  - **Desktop device:** `1280x800` viewport with an init script and Node binding that set `window.vrttiDesktop = { platform: "linux", version: "26.12.0", hostname: "test-pc", reveal: true }` and back `window.__TAURI__.core.invoke` (`disk_*` commands) with real temporary directories created via `fs.mkdtempSync`.

### Timeouts and global failure conditions
- Enforce explicit timeouts: at most `10 s` per UI or sync wait, `30 s` per scenario, and a hard timeout on the outer test runner.
- Mark any scenario **FAIL** at once if any of these occur:
  1. The page emits an uncaught `pageerror` or shows `#start-watch` (`vrtti did not start`).
  2. `Vrtti.Server` returns HTTP `5xx` or HTTP `400` on a sync push.
  3. Any `POST /api/docs/{id}/revisions` request outside the `keyring` space carries non-null `content` or `meta.sealed` that does not start with `-----BEGIN AGE ENCRYPTED FILE-----`, or leaks readable note text or titles on the wire.
  4. Any required UI element, disk state, or sync state fails to match within the `10 s` assertion timeout.

---

## Scenario 1: `Keep in drawer` UI choice and full offline bodies on all devices

**Covers:** Section 2 (`Keep in drawer` rename and removal of title-only storage).

### Preconditions
- Web device A and Phone device B are registered to the sync server and share space `work`.
- Space `work` uses `Open as tabs` on A.

### Steps
1. Open `Settings > Spaces` on Phone B and inspect the mode dropdown for `work`.
2. Select `Keep in drawer` for `work` on Phone B and close Settings.
3. On Web A, create two notes in `work`:
   - Note 1 with text `# Offline read test` and line 2 `Full body stays on phone`.
   - Note 2 with text `# Offline trash test` and line 2 `Trash me without network`.
4. Wait for Phone B to finish its sync pull. Do not open Note 1 or Note 2 on Phone B while online.
5. Inspect Phone B's open list, `work` space list, and IndexedDB (`buffers` and `remote` stores).
6. Set Phone B offline (`contextB.setOffline(true)`).
7. On Phone B, open the `work` space subview, tap Note 1, and read the editor content.
8. Still offline on Phone B, open the `work` space subview, open the row menu of Note 2, and tap `Move to trash`.
9. Open `Trash` on Phone B, check that Note 2 is listed, then set Phone B back online (`contextB.setOffline(false)`) and wait for Web A to sync.

### Pass criteria
- `Settings > Spaces` (and device-invite space mode pickers) show `Keep in drawer` and `Open as tabs`, and never show `Titles only`.
- After step 4, neither Note 1 nor Note 2 is open as a tab on Phone B; both sit in Phone B's `work` drawer/subview.
- After step 4, Phone B's IndexedDB `buffers` store already holds encrypted `age` bodies (`-----BEGIN AGE ENCRYPTED FILE-----`) for Note 1 and Note 2, and `remote` holds zero title-only stubs.
- While offline in step 7, tapping Note 1 opens the full text `# Offline read test` and `Full body stays on phone` in the editor with no network error.
- While offline in step 8, Note 2 moves into Phone B's `Trash`; once Phone B reconnects in step 9, Note 2 moves into Web A's `Trash` too.

### Fail criteria
- **Fail** if `Settings > Spaces` still shows `Titles only` or lacks `Keep in drawer`.
- **Fail** if Phone B requests `GET /api/changes?...&content=0`, stores a bodyless `remote` stub, fails to display Note 1's body while offline, or refuses to trash Note 2 offline.
- **Why unimplemented code fails:** Today `Settings > Spaces` renders `Titles only` instead of `Keep in drawer`, stores unopened notes as bodyless `RemoteStub` rows, and cannot read an unopened drawer note while offline.

---

## Scenario 2: Desktop space storage selector and non-synced per-device choices

**Covers:** Section 2 (desktop storage choice, web/phone absence, and per-device isolation).

### Preconditions
- Desktop device A, Web device B, and Phone device C all belong to space `work`.
- Empty temporary directory `dirA` exists on disk for Desktop A.

### Steps
1. Open `Settings > Spaces` on Desktop A and inspect the controls on the `work` row.
2. Verify the default storage choice on Desktop A, then change `work` on Desktop A to `Keep in drawer` and `Folder, plain files` (picking `dirA`).
3. Trigger sync on Desktop A, Web B, and Phone C.
4. Open `Settings > Spaces` on Web B and on Phone C and inspect every control on the `work` row.

### Pass criteria
- Desktop A displays two independent controls for `work`: the UI choice (`Keep in drawer`, `Open as tabs`) and the storage choice (`In the app`, `Folder, plain files`, `Folder, encrypted files`), with `In the app` selected by default.
- Web B and Phone C display the UI choice (`Keep in drawer`, `Open as tabs`) for `work`, and display **no** space-folder storage choice (`In the app`, `Folder, plain files`, `Folder, encrypted files`).
- Changing `work`'s UI choice or storage choice on Desktop A does not change `work`'s UI choice on Web B or Phone C after sync.

### Fail criteria
- **Fail** if Desktop A lacks any of `In the app`, `Folder, plain files`, or `Folder, encrypted files`.
- **Fail** if Web B or Phone C exposes a space-folder storage selector, or lacks `Keep in drawer`.
- **Fail** if changing storage or UI placement on Desktop A alters another device's choice.
- **Why unimplemented code fails:** Today `Settings > Spaces` on Desktop A has no space storage selector (only a one-shot `back up` button), and Web B and Phone C show `Titles only` instead of `Keep in drawer`.

---

## Scenario 3: Switching space storage modes converts notes in place

**Covers:** Section 2 (`In the app` <-> `Folder, plain files` <-> `Folder, encrypted files`).

### Preconditions
- Desktop device A belongs to space `work` (`In the app`, `Open as tabs`) with empty temporary folder `dirWork`.
- Space `work` contains two existing synced notes:
  - Note 1: `# Alpha note` / `First body`.
  - Note 2: `# Beta note` / `Second body`.

### Steps
1. In `Settings > Spaces` on Desktop A, switch `work` from `In the app` to `Folder, plain files` and pick `dirWork`.
2. Inspect `dirWork` on disk and Desktop A's IndexedDB `buffers` rows for Note 1 and Note 2.
3. Switch `work` from `Folder, plain files` to `Folder, encrypted files`.
4. Inspect `dirWork` on disk, then click Note 1 and Note 2 in the sidebar and read the editor text.
5. Switch `work` from `Folder, encrypted files` back to `In the app`.
6. Inspect `dirWork` on disk, IndexedDB `buffers`, and the editor text for Note 1 and Note 2.

### Pass criteria
- After step 1, `dirWork` contains two `.md` files holding readable UTF-8 text (`# Alpha note\nFirst body` and `# Beta note\nSecond body`), and neither note's IndexedDB `buffers` row holds a `content` field.
- After step 3, `dirWork` contains zero `.md` files and two `.md.age` files whose raw disk bytes start with `-----BEGIN AGE ENCRYPTED FILE-----`; both notes still render readable plain text in the editor.
- After step 5, `dirWork` contains zero files for Note 1 and Note 2, both IndexedDB `buffers` rows hold `content` starting with `-----BEGIN AGE ENCRYPTED FILE-----` and no `file` link, and both notes remain readable in the editor.

### Fail criteria
- **Fail** if any mode switch leaves stale files in the old format, leaves plain text in IndexedDB, fails to clear `content` from IndexedDB in folder modes, or fails to delete space-folder files when returning to `In the app`.
- **Why unimplemented code fails:** Today vrtti has no live space storage mode selector and performs no conversion between IndexedDB records and space-folder `.md` or `.md.age` files.

---

## Scenario 4: Space-folder path changes, foreign file safety, and `Move to <space>`

**Covers:** Section 2 (changing a space folder path and moving a note between spaces).

### Preconditions
- Desktop device A belongs to spaces `work` (`Folder, plain files` at `dirA`) and `vault` (`In the app`).
- Empty temporary folders `dirB` and `dirC` exist on disk.
- Space `work` has one tracked note (`# Tracked item` / `Move me`).
- An external process creates `dirA/foreign.txt` (`keep foreign text`) and `dirA/other-app.md` (`# Not a vrtti note`).

### Steps
1. In `Settings > Spaces`, change `work`'s folder path from `dirA` to `dirB`.
2. Verify that vrtti asks whether to move tracked files or leave old copies behind, and choose to **move** tracked files.
3. Inspect the files in `dirA` and `dirB` on disk.
4. Change `work`'s folder path again from `dirB` to `dirC`, and this time choose to **leave** old copies behind.
5. Inspect the files in `dirB` and `dirC` on disk.
6. Open the row menu of `# Tracked item` and click `Move to vault`.
7. Inspect `dirC` on disk, the note's space bar in the sidebar, and its IndexedDB `buffers` row.

### Pass criteria
- After step 2, the tracked note `.md` file exists in `dirB` and is gone from `dirA`, while `dirA/foreign.txt` and `dirA/other-app.md` remain intact in `dirA` with their original bytes.
- After step 4, the tracked note `.md` file exists in `dirC` and the old copy still remains in `dirB`; further edits to `# Tracked item` update `dirC` only.
- After step 6, the tracked note file is deleted from `dirC`, the note belongs to `vault`, and its body sits encrypted in IndexedDB (`In the app`, matching `vault`).

### Fail criteria
- **Fail** if changing the space folder path skips the move-or-leave prompt, touches or deletes foreign files in `dirA`, or fails to move/copy tracked files as chosen.
- **Fail** if `Move to vault` leaves the old `.md` file behind in `dirC` or keeps the note in plain-file mode instead of `vault`'s `In the app` mode.
- **Why unimplemented code fails:** Today spaces have no configurable folder path, no move-or-leave prompt, and `Move to <space>` only flips `sync.space` without converting storage modes or deleting a source space-folder file.

---

## Scenario 5: Plain synced `.md` files on disk with `age`-only wire sync

**Covers:** Section 3 (plain UTF-8 disk form, encrypted wire push/pull, and external plain-file edit detection).

### Preconditions
- Desktop device A (`work` set to `Folder, plain files` at `dirWork`) and Web device B (`work` set to `Open as tabs`, `In the app`) are synced.
- Playwright records all outgoing `POST /api/docs/*/revisions` requests on Desktop A.

### Steps
1. On Desktop A, create a note in `work` and type `# Wire check` on line 1 and `Readable on disk, secret on wire` on line 2. Move the cursor to line 2 and wait for autosave and sync push.
2. Read the newly created `.md` file in `dirWork` from disk, and inspect the captured `POST /api/docs/{id}/revisions` request body sent by Desktop A.
3. Wait for Web B to pull, verify the editor text and IndexedDB `buffers` record on Web B, then append `\nAdded from browser B` on Web B and wait for sync.
4. Wait for Desktop A to pull and read the `.md` file in `dirWork` from disk.
5. From Node `fs`, overwrite the `.md` file in `dirWork` with `# Wire check\nReadable on disk, secret on wire\nAdded from browser B\nEdited in external editor` (updating file mtime), then dispatch a window `focus` event on Desktop A.
6. Wait for Desktop A to push and Web B to pull, and inspect Web B's editor text and the captured push payload.

### Pass criteria
- On Desktop A's disk, the file ends in `.md` (not `.age`) and holds exact plain UTF-8 text at steps 2, 4, and 5, never `-----BEGIN AGE ENCRYPTED FILE-----`.
- Every captured `POST /api/docs/{id}/revisions` payload has `content` and `meta.sealed` starting with `-----BEGIN AGE ENCRYPTED FILE-----`, and the raw JSON request body contains none of the substrings `Wire check`, `Readable on disk`, or `Edited in external editor`.
- Web B stores `age` ciphertext in IndexedDB, displays `# Wire check` and all synced lines in the editor, and Desktop A's plain `.md` file receives `Added from browser B` on pull in step 4.
- In step 6, Desktop A's window-focus check detects the external edit on the plain `.md` file, pushes `age` ciphertext, and Web B renders `Edited in external editor`.

### Fail criteria
- **Fail** if the disk file on Desktop A is written as `.age` ciphertext, if plaintext ever appears in an HTTP sync request, if pull writes ciphertext into the plain `.md` file, or if external edits on the plain `.md` file do not sync to Web B.
- **Why unimplemented code fails:** Today every synced disk file is forced to `.age` ciphertext at rest, and writing plain UTF-8 text to a synced disk file detaches the note from sync instead of encrypting and pushing it.

---

## Scenario 6: External plain-text write into an encrypted synced `.md.age` file re-encrypts in place

**Covers:** Section 3 (external plain write into `.md.age` stays synced and re-encrypts).

### Preconditions
- Desktop device A (`work` set to `Folder, encrypted files` at `dirEnc`) and Web device B (`work` set to `Open as tabs`) share a synced note `# Secret file` / `Initial encrypted text`.
- Confirm the file in `dirEnc` ends in `.md.age` and starts with `-----BEGIN AGE ENCRYPTED FILE-----`.

### Steps
1. From Node `fs`, overwrite that `.md.age` file in `dirEnc` with plain UTF-8 text `# Secret file\nWritten plain by external script` (with no `age` header).
2. Dispatch a window `focus` event on Desktop A and wait for external-change detection and sync push.
3. Read the `.md.age` file bytes in `dirEnc` from disk, inspect Desktop A's sidebar row for the note, inspect captured `POST /api/docs/{id}/revisions` requests, and wait for Web B to pull.

### Pass criteria
- The note stays in space `work` on Desktop A (keeps its space color bar and `Move to ...` / `History…` sync status), and Desktop A sends **zero** `kind: "detached"` tombstones.
- Desktop A re-encrypts the `.md.age` file on disk so its raw bytes again start with `-----BEGIN AGE ENCRYPTED FILE-----`, while the editor on Desktop A shows `# Secret file\nWritten plain by external script`.
- Desktop A pushes a `kind: "text"` `age`-encrypted revision, and Web B updates to `# Secret file\nWritten plain by external script` inside space `work`.

### Fail criteria
- **Fail** if Desktop A detaches the note from `work`, sends `kind: "detached"`, purges server history, leaves plain UTF-8 bytes inside the `.md.age` file after sync, or fails to deliver the updated text to Web B.
- **Why unimplemented code fails:** Today (`upstream/main`), when another program writes plain text into a synced `.age` file, vrtti detaches the note (`kind: "detached"`), purges server history, and drops space sync.

---

## Scenario 7: Passphrase-locked device stages pulled plain-file updates and pauses dirty pushes

**Covers:** Section 3 (`Ask for a passphrase at start` behavior with plain synced files).

### Preconditions
- Desktop device A (`work` set to `Folder, plain files` at `dirWork`) and Web device B (`work` set to `Open as tabs`) share two synced notes:
  - Note 1 (`file1.md` in `dirWork`): `# Locked pull` / `Before lock`.
  - Note 2 (`file2.md` in `dirWork`): `# Locked push` / `Clean before lock`.
- On Desktop A, turn on `Ask for a passphrase at start` in `Settings` with passphrase `correct-horse-battery`.

### Steps
1. Reload Desktop A so the passphrase unlock dialog is visible. Do **not** enter the passphrase yet.
2. On Web B, edit Note 1 to `# Locked pull\nRemote update while A is locked` and wait for Web B's push to finish.
3. From Node `fs`, edit Note 2's plain `.md` file (`file2.md`) in `dirWork` to `# Locked push\nDisk edit while A is locked`.
4. Trigger a sync cycle / window focus on Desktop A while it is still locked, and wait `2 s`.
5. Read `file1.md` on Desktop A's disk, inspect Desktop A's IndexedDB `buffers` row for Note 1, and verify outgoing `POST /api/docs/*/revisions` requests from Desktop A while locked.
6. Enter `correct-horse-battery` on Desktop A to unlock, and wait for sync to settle on Desktop A and Web B.
7. Read `file1.md` on Desktop A's disk and read Note 2 in Web B's editor.

### Pass criteria
- While locked in step 5, `file1.md` on disk still contains `# Locked pull\nBefore lock` (neither updated early nor overwritten with `age` ciphertext), while the pulled revision waits encrypted in Desktop A's IndexedDB.
- While locked in step 5, Desktop A sends **zero** `POST /api/docs/{note2Id}/revisions` push requests for dirty `file2.md`.
- After unlock in steps 6-7, `file1.md` on Desktop A's disk updates to plain `# Locked pull\nRemote update while A is locked`, and Desktop A encrypts and pushes `file2.md` so Web B displays `# Locked push\nDisk edit while A is locked`.

### Fail criteria
- **Fail** if Desktop A writes ciphertext to `file1.md` while locked, pushes `file2.md` before unlock, loses either edit on unlock, or fails to support plain space-folder files under passphrase lock.
- **Why unimplemented code fails:** Today plain synced files do not exist, and vrtti has no locked-state staging queue that writes pulled plain files on unlock or holds dirty plain-file pushes until unlock.

---

## Scenario 8: Space-folder new-note lifecycle, one-time first-line rename, sidebar title, and foreign file isolation

**Covers:** Section 4 (folder ownership, empty-tab close, first-edit file creation, one-time first-line rename, and sidebar title).

### Preconditions
- Desktop device A has space `work` set to `Folder, plain files` at `dirWork`, and `New notes` in `Settings > Spaces` is set to `work`.
- Before starting the flow, create a foreign file `dirWork/foreign-note.md` on disk with text `# Foreign tool file`.

### Steps
1. Focus Desktop A and verify `Open`, the `work` drawer, and `dirWork/foreign-note.md`.
2. Click `+` (`#new-buffer`) to open a new empty note in `work`, type nothing, and click `×` (`Close`) on its row. Inspect `dirWork`, `Open`, and the `work` drawer.
3. Click `+` (`#new-buffer`) again and type `# Café Plán: Q4 / 2026?` on line 1 without moving the cursor off line 1. Wait for the autosave debounce (`1.5 s`) and list `dirWork`.
4. Press `Enter` and type `Line two text` on line 2 (moving the cursor off line 1). Wait for autosave and list `dirWork`.
5. Read the note's visible title in Desktop A's `#open-list` sidebar row.
6. Move the cursor back to line 1, replace line 1 with `# Renamed Heading Later`, move the cursor to line 2, wait for autosave, and inspect both `dirWork` and the `#open-list` sidebar row title.
7. Open the note's row menu, click `Rename file…`, type `custom-file.md`, and press `Enter`. List `dirWork`.

### Pass criteria
- `foreign-note.md` never becomes a note in vrtti and remains untouched on disk throughout the test.
- After step 2, `dirWork` still contains only `foreign-note.md` (no blank `.md` file was created), and the untouched empty note is discarded.
- After step 3, `dirWork` contains a newly created file named `yyyy-MM-dd-HH-mm.md` matching Desktop A's local creation minute (with no slug yet).
- After step 4, that file renames once in place to `yyyy-MM-dd-HH-mm-café-plán-q4-2026.md` (initial `#` stripped, lowercase letters, diacritics preserved, punctuation collapsed to single `-`, outer `-` trimmed).
- In step 5, the sidebar row shows `Café Plán: Q4 / 2026?` and does **not** show the `yyyy-MM-dd-HH-mm-` timestamp prefix or `.md`.
- In step 6, the file on disk keeps the name `yyyy-MM-dd-HH-mm-café-plán-q4-2026.md` (no second auto-rename), its disk content begins with `# Renamed Heading Later`, and the sidebar row updates to `Renamed Heading Later`.
- In step 7, `Rename file…` renames the disk file to `custom-file.md`.

### Fail criteria
- **Fail** if vrtti imports or modifies `foreign-note.md`, writes a file for an untouched empty tab, skips `yyyy-MM-dd-HH-mm.md` on first edit, fails to rename on line-1 exit, renames a second time on later line-1 edits, or shows the timestamped filename in the sidebar.
- **Why unimplemented code fails:** Today `+` creates an in-app buffer with no disk file, file-backed notes display `file.name` in the sidebar, and vrtti has no timestamped space-folder naming or one-time first-line rename.

---

## Scenario 9: Synced `createdAt` metadata, immediate remote-pull filename, slug rules, and `-2` / `-3` collisions

**Covers:** Section 4 (`createdAt` in sealed metadata, immediate filename on pull, 60-char word-end cut, Windows rules, and case-insensitive collision numbering).

### Preconditions
- Web device A (`In the app`) and Desktop device B (`work` set to `Folder, plain files` at `dirWork`, currently offline via `contextB.setOffline(true)`) share space `work`.
- Pre-create a foreign file `dirWork/<T>-café-clash.MD` on Desktop B's disk, where `<T>` is the local `yyyy-MM-dd-HH-mm` string for a fixed timestamp `T0` (for example 10 minutes before the pull, set via Playwright clock `page.clock` on Web A when Web A creates the notes).

### Steps
1. With Web A's clock at `T0`, create five notes in `work` on Web A and push them to the server:
   - Note 1: line 1 `# Café Clash` (clashes without case against foreign `<T>-café-clash.MD`).
   - Note 2: line 1 `# CAFÉ CLASH` (second clash in the same minute).
   - Note 3: line 1 `# План alpha beta gamma delta epsilon zeta eta theta iota kappa lambda mu` (non-Latin + Latin words exceeding 60 slug characters) plus Windows-forbidden characters `:?*<>|`.
   - Note 4: line 1 `# CON` (Windows reserved device name).
   - Note 5: line 1 `# First line ignored`, with custom note title set via `Rename…` to `Explicit Custom Title`.
2. Advance real/page clock on Desktop B to `T0 + 10 minutes`, bring Desktop B online (`contextB.setOffline(false)`), and wait for Desktop B to pull all five notes into `dirWork`.
3. List all files in `dirWork` and inspect their names and contents.

### Pass criteria
- All five pulled files use the `<T>` prefix from Web A's `createdAt` (`T0`), not Desktop B's pull time (`T0 + 10 minutes`), and are written directly with their full slugged names (no leftover `<T>.md`).
- Foreign `<T>-café-clash.MD` is untouched, and Note 1 and Note 2 are named `<T>-café-clash-2.md` and `<T>-café-clash-3.md`.
- Note 3's slug keeps Cyrillic `план`, strips forbidden characters, has no leading or trailing `-`, and its slug segment (between `<T>-` and `.md`) is at most `60` characters cut on a whole word boundary.
- Note 4 (`# CON`) uses a Windows-safe sanitized filename and does not fail on Windows reserved-name rules.
- Note 5 is named `<T>-explicit-custom-title.md` (custom title wins over line 1).

### Fail criteria
- **Fail** if pulled files use pull time instead of synced `createdAt`, overwrite or collide with `<T>-café-clash.MD`, append UUID fragments instead of `-2` / `-3`, cut mid-word or exceed 60 slug characters, or ignore the custom title.
- **Why unimplemented code fails:** Today sealed sync metadata carries no `createdAt`, sync pull writes no space-folder files, and old backup naming used `(<8-char-id>)` collisions without timestamps or 60-char word-boundary slugging.

---

## Scenario 10: Per-note overrides (`Encrypt`, `Decrypt`, `Save to disk…`, `Unlink file`) and `Follow space`

**Covers:** Section 5 (per-note form and location overrides on space notes, and `Follow space` reset).

### Preconditions
- Desktop device A (`work` set to `Folder, plain files` at `dirWork`) and Web device B (`work` set to `Open as tabs`) share three synced notes in `work`:
  - Note A (`# Override form`), Note B (`# Override path`), and Note C (`# Override unlink`), each backed by its `.md` file in `dirWork`.
- Separate empty directory `dirCustom` exists outside `dirWork`.

### Steps
1. Open Note A's row menu on Desktop A: verify `Follow space` is absent and `Encrypt` is enabled, then click `Encrypt`.
2. Inspect `dirWork` on disk and Note A's row menu, then click `Follow space` in Note A's row menu and inspect `dirWork` and the row menu again.
3. Activate Note B, run `Save to disk…` (via `Ctrl+Shift+S`, command palette, or row menu), and save to `dirCustom/outside-note.md`.
4. Inspect `dirCustom/outside-note.md`, `dirWork`, Note B's row menu, and edit Note B to `# Override path\nStill synced` to verify Web B receives the edit.
5. Click `Follow space` in Note B's row menu and inspect `dirWork` and Note B's row menu.
6. Open Note C's row menu and click `Unlink file`.
7. Inspect Note C's original `.md` file in `dirWork`, Note C's IndexedDB `buffers` row, and Note C's row menu, then edit Note C and confirm Web B still receives the edit.
8. Click `Follow space` in Note C's row menu and inspect `dirWork` and Note C's IndexedDB `buffers` row.

### Pass criteria
- Step 1-2 (`Encrypt` + `Follow space`): `Encrypt` converts Note A's file in `dirWork` to `.md.age` (`age` ciphertext) while keeping Note A synced in `work`, and adds `Decrypt` and `Follow space` to Note A's row menu. Clicking `Follow space` rewrites Note A back to plain `.md` in `dirWork` and hides `Follow space`. (Similarly, in a `Folder, encrypted files` space, `Decrypt` converts one file to plain `.md` and shows `Follow space`.)
- Step 3-5 (`Save to disk…` + `Follow space`): `Save to disk…` writes readable plain UTF-8 text to `dirCustom/outside-note.md` (not forced `.age`), deletes Note B's old space-folder file from `dirWork`, keeps Note B synced with Web B, and shows `Follow space`. Clicking `Follow space` moves Note B back to a space-folder `.md` file in `dirWork` and hides `Follow space`.
- Step 6-8 (`Unlink file` + `Follow space`): `Unlink file` leaves the existing `.md` file untouched on disk in `dirWork`, moves Note C `In the app` (encrypted `age` `content` in IndexedDB `buffers`), keeps Note C synced with Web B, and shows `Follow space`. Clicking `Follow space` writes Note C back to `dirWork` as a plain `.md` file (with `-2` because the unlinked file still occupies the original name), clears IndexedDB `content`, and hides `Follow space`.

### Fail criteria
- **Fail** if `Encrypt` or `Decrypt` is hidden or disabled on synced desktop files, if `Save to disk…` forces `.age` or leaves the old space-folder file in `dirWork`, if `Unlink file` stops space sync, or if `Follow space` fails to appear on overrides and disappear after reset.
- **Why unimplemented code fails:** Today vrtti hides `Encrypt` and `Decrypt` on every synced note (`!record.sync`), forces `.age` ciphertext on `Save to disk…` for synced notes, and has no `Follow space` action or override tracking.

---

## Scenario 11: Unified `Close` and `Move to trash`, disk deletion, `Restore` to disk, and removal of `Remove from list`

**Covers:** Section 6 (unified `Close` and `Move to trash` across all four note states, linked file deletion, `Restore`, and browser delete-refusal guard).

### Preconditions
- Desktop device A (`work` set to `Folder, plain files` at `dirA`) and Desktop device B (`work` set to `Folder, plain files` at `dirB`) are synced.
- Separate local directory `dirLocal` on Desktop A contains pre-existing `opened-local.md` (`# Opened local\nFrom disk`).
- Desktop A opens `dirLocal/opened-local.md` via `file` (`#open-file`), and also creates a local note `# Saved local\nVia save as` saved via `Save to disk…` to `dirLocal/saved-local.md`.
- Desktop A creates two synced space notes in `work`, `# Shared trash 1\nBody one` and `# Shared trash 2\nBody two`, and waits until their `.md` files exist in both `dirA` and `dirB`.

### Steps
1. Open the row menus of `opened-local.md`, `saved-local.md`, and `# Shared trash 1` on Desktop A and read every menu label.
2. Click `×` (`Close`) on `opened-local.md`: check `Open`, `Recent`, and `dirLocal/opened-local.md` on disk, then reopen `opened-local.md` from `Recent`.
3. Run `Move to trash` on `opened-local.md` (via row menu) and on `saved-local.md` (via Delete mode or `Shift+click ×`). Check `dirLocal` on disk and `Trash` (`#bar-trash`).
4. Open `Trash` on Desktop A and click `Restore` on `opened-local.md`. Check `dirLocal/opened-local.md` on disk and the editor text.
5. Run `Move to trash` on `# Shared trash 1` and `# Shared trash 2` on Desktop A, and wait for Desktop B to sync. Inspect `dirA`, `dirB`, wire push payloads, and `Trash` on both Desktop A and Desktop B.
6. In `Trash` on Desktop A, click `Restore as local` on `# Shared trash 2`. Inspect `Recent`, the note's space bar, and `dirA`.
7. In `Trash` on Desktop A, click `Restore to work` on `# Shared trash 1`, and wait for Desktop B to sync. Inspect `dirA` and `dirB` on disk.
8. In a separate **Web browser** context (no `window.vrttiDesktop`), open a single file handle via `Open file…` whose handle cannot delete its underlying disk entry, and click `Move to trash`.

### Pass criteria
- In step 1, **none** of the file-backed menus contain `Remove from list`; all of them show `Move to trash` and `Unlink file`.
- In step 2, `Close` moves `opened-local.md` to `Recent` and leaves `dirLocal/opened-local.md` intact on disk.
- In step 3, `Move to trash` moves both local file notes into 30-day `Trash` and **deletes** both `dirLocal/opened-local.md` and `dirLocal/saved-local.md` from disk.
- In step 4, `Restore` puts `opened-local.md` back and recreates `dirLocal/opened-local.md` on disk with `# Opened local\nFrom disk`.
- In step 5, `Move to trash` on space files pushes `kind: "deleted"` (never `kind: "detached"`), deletes the `.md` files from **both** `dirA` and `dirB`, and places both notes into 30-day `Trash` on Desktop A and Desktop B.
- In step 6, `Restore as local` creates an in-app local note in `Recent` with no space color bar and writes no file in `dirA`.
- In step 7, `Restore to work` restores `# Shared trash 1` to `work` and writes its `.md` file back into both `dirA` and `dirB`.
- In step 8, when the browser cannot delete the local file on disk, vrtti refuses `Move to trash`, keeps the note intact, and tells the user to reconnect or `Unlink file`.

### Fail criteria
- **Fail** if `Remove from list` still appears anywhere, if `Move to trash` on a desktop file leaves the file on disk or skips `Trash`, if trashing a synced file sends `detached` instead of `deleted`, if `Restore` fails to recreate the disk file, or if `Restore as local` writes a space-folder file.
- **Why unimplemented code fails:** Today every file-backed note shows `Remove from list` instead of `Move to trash`, leaves disk files in place, skips `Trash`, and detaches synced files (`kind: "detached"`) into unsynced local copies on other devices.

---

## Scenario 12: External file deletion in a space folder versus unmounted-folder guard

**Covers:** Section 7 (external deletion inside a reachable space folder trashes across the space; unreachable space folder never auto-trashes).

### Preconditions
- Desktop device A (`work` set to `Folder, plain files` at `dirWork`) and Web device B (`work` set to `Open as tabs`) share three synced notes:
  - Note 1 (`# Open target` / `Keep text 1`), open in Desktop A's editor.
  - Note 2 (`# Closed target` / `Keep text 2`), closed in Desktop A's `work` drawer.
  - Note 3 (`# Drive guard` / `Keep text 3`), open in Desktop A's editor.

### Steps
1. Confirm `dirWork` exists and holds all three `.md` files, then delete Note 1's `.md` file and Note 2's `.md` file externally via `fs.unlinkSync` while leaving `dirWork` itself present and accessible.
2. Dispatch a window `focus` event on Desktop A and wait for Desktop A and Web B to sync.
3. Inspect `Trash` and `Open` on both Desktop A and Web B, and verify Note 1 and Note 2 can still be read/restored from `Trash`.
4. Simulate an unmounted drive for `dirWork` by deleting or renaming the directory `dirWork` itself (`fs.rmSync(dirWork, { recursive: true })` or moving `dirWork` aside so root stat/list reports `notFound`).
5. Dispatch a window `focus` event on Desktop A, run a sync cycle, and type `\nTyped while folder unmounted` into Note 3 on Desktop A.
6. Inspect `Trash` on Desktop A, outgoing `POST /api/docs/*/revisions` requests, and Note 3 on Web B.
7. While `dirWork` is still missing on Desktop A, edit Note 3 on Web B to `# Drive guard\nConflicting edit from B`, push from Web B, and pull on Desktop A.

### Pass criteria
- In steps 1-3 (accessible `dirWork`), external deletion of Note 1's and Note 2's files moves both Note 1 and Note 2 into 30-day `Trash` on Desktop A and pushes `kind: "deleted"`, moving both notes into 30-day `Trash` on Web B with their full text preserved.
- In steps 4-6 (unreachable `dirWork`), **zero** notes move to `Trash`, **zero** `deleted` tombstones are pushed, Web B keeps Note 3 live in `work`, and Desktop A retains `\nTyped while folder unmounted` in the app while waiting for `dirWork` to return.
- In step 7, any conflict copy created while `dirWork` is unreachable forks as a local in-app conflict note (stored in IndexedDB with no space sync and no conflict file written into the space folder).

### Fail criteria
- **Fail** if external deletion of a single file inside a reachable space folder only marks the row unavailable instead of trashing it across the space, loses closed Note 2's body, or fails to move Web B's copy to `Trash`.
- **Fail** if an unmounted/missing `dirWork` directory auto-trashes any space note or pushes `deleted` tombstones.
- **Why unimplemented code fails:** Today vrtti has no space folders, marks missing linked files as locally unavailable (`needsReconnect`) without moving them to 30-day space `Trash`, and has no unmounted space-folder guard.

---

## Scenario 13: Sidebar `Open folder` tree deduplication, readable `.md.age` files, and search boundary

**Covers:** Section 7 (`Open folder` clicks on space-folder files, opening decryptable `.md.age` files, and unchanged sidebar search scope).

### Preconditions
- Desktop device A has a parent directory `dirParent` containing:
  - Subdirectory `dirParent/work`, configured as space `work`'s `Folder, plain files`.
  - Space note S1 (`# Open space note` / `UniqueTokenOpen`) open in `Open`, backed by `dirParent/work/<ts1>-open-space-note.md`.
  - Space note S2 (`# Closed space note` / `UniqueTokenClosed`) closed in the `work` drawer, backed by `dirParent/work/<ts2>-closed-space-note.md`.
  - Encrypted file `dirParent/encrypted-doc.md.age`, encrypted for Desktop A's device key with plaintext `# Encrypted on disk` / `Readable when clicked`.

### Steps
1. Before opening `dirParent` in the sidebar folder tree, open sidebar Search (`#search-open`), search for `UniqueTokenClosed`, and record the hits; then close Search.
2. Click `folder` (`#open-folder`) in Desktop A's sidebar and pick `dirParent` (registering `dirParent` under its own directory root ID, separate from `dirParent/work`'s root ID).
3. In `#folder-sections`, expand `work` and click `<ts1>-open-space-note.md`. Count the rows in `#open-list` and inspect the active note's space bar.
4. In `#folder-sections`, click `<ts2>-closed-space-note.md`. Count the rows in `#open-list` and inspect the reopened note's space bar.
5. In `#folder-sections`, click `encrypted-doc.md.age` and read the CodeMirror editor text (`.cm-content`).
6. Close S2 back to the `work` drawer, open sidebar Search (`#search-open`), and search for `UniqueTokenClosed` now that `dirParent` is open in `#folder-sections`.

### Pass criteria
- Step 1 finds zero hits for closed space-folder note S2 while its folder is not opened in `#folder-sections`, and step 6 finds `UniqueTokenClosed` via the opened `dirParent` tree (confirming sidebar search scope stays unchanged).
- Step 3 focuses the existing open space note S1 and keeps `#open-list` at one row for S1 (with `work`'s space bar), never opening a second local tab.
- Step 4 reopens the existing space note S2 from the `work` drawer (with `work`'s space bar), never opening a duplicate local tab.
- Step 5 opens `encrypted-doc.md.age` in the editor as readable decrypted text (`# Encrypted on disk` and `Readable when clicked`), never raw `-----BEGIN AGE ENCRYPTED FILE-----` armor.

### Fail criteria
- **Fail** if clicking `<ts1>-open-space-note.md` or `<ts2>-closed-space-note.md` inside the `dirParent` folder tree creates a second local tab in `#open-list` without `work` sync state.
- **Fail** if clicking `encrypted-doc.md.age` shows raw `age` armor or refuses to decrypt, or if sidebar search scans closed space folders that are not open in `#folder-sections`.
- **Why unimplemented code fails:** Today space folders do not exist, and `NativeHandle.isSameEntry` compares `root === other.root && path === other.path`, which returns `false` when `dirParent` and `dirParent/work` have distinct root IDs and therefore opens a second local tab.
