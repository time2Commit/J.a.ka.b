# Plan: Calendar Kanban with collaborative project notes

## Context

J.a.ka.b is a self-hosted web app (Docker) for a small team (<50 users, internal server) that combines:

- a **calendar board** (day / week / month, with times) used to _schedule_ projects;
- **progress shown on the card** (not as board columns): configurable statuses plus a percentage;
- a **collaborative project note** linked to every card: rich text, files placed exactly where you want them in the text, who changed what, real-time co-editing, versions with rollback, Markdown export with an attachments folder;
- project **templates** and **cloning**, plus **auto-suggestions** to link new cards to existing projects.

Decisions taken: multi-user full-stack web app · configurable statuses + % · real-time collaborative editing · local email+password accounts · single Docker host with attachments on a volume.

---

## 1. Key concepts (domain)

| Concept              | Meaning                                                                                                                                                                                                                                                                                                                                               |
| -------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Project**          | The main entity. It has a unique name, a **project note** (collaborative document), attachments and version history.                                                                                                                                                                                                                                  |
| **Card**             | A _scheduled_ block on the calendar (start/end, all-day or timed). **Many cards → one project** (e.g. "Client X" Monday 9–12 and Thursday 14–18 share the same note).                                                                                                                                                                                 |
| **Calendar**         | A named, colored container of cards, shared by the whole workspace; every card belongs to exactly one. One calendar is the default: it receives cards that name none and cannot be deleted. Only administrators manage calendars; each person chooses which ones to show. A calendar holds cards **or** the read-only events of a source, never both. |
| **Source**           | A connection to an external provider that fills one read-only calendar with its events and updates it on its own. Admins connect sources in Settings; the credentials are stored encrypted.                                                                                                                                                           |
| **External event**   | A cached, read-only event of a source calendar. Never a card: no project, no note, not draggable.                                                                                                                                                                                                                                                     |
| **Status**           | Configurable list per workspace (name, color, order, "done" flag). Shown as a badge on the card plus an optional % bar.                                                                                                                                                                                                                               |
| **Labels / Members** | Customizable; assigned to each card.                                                                                                                                                                                                                                                                                                                  |
| **Template**         | Default settings (status, labels, members, duration, checklist) plus initial note content.                                                                                                                                                                                                                                                            |

Design choice: status, %, labels and members belong to the **card**, so each block of work has its own state. The project (which owns the note, files and versions) remembers the values of the card edited last and a new card of that project starts from them; project lists show those values.

---

## 2. Tech stack

| Layer           | Choice                                                                                                                                                      | Why                                                                               |
| --------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------- |
| Language        | **TypeScript** everywhere                                                                                                                                   | Types shared between frontend, API and collaboration server                       |
| Monorepo        | **pnpm workspaces + Turborepo**                                                                                                                             | Shared packages (db, editor, schemas)                                             |
| Web app + API   | **Next.js (App Router)**, Server Actions + Route Handlers                                                                                                   | One service for UI and API; `standalone` build fits Docker                        |
| UI              | **Tailwind CSS v4 + shadcn/ui** (Radix), **lucide-react**, **next-themes** (dark mode), **sonner** (toasts), **motion** (animations), **Inter/Geist** fonts | Modern, accessible look                                                           |
| Calendar        | **FullCalendar 6** (dayGrid, timeGrid, list, interaction – MIT licensed)                                                                                    | Day/week/month views, drag & drop, resizing, dragging in from an external backlog |
| Note editor     | **Tiptap (ProseMirror)** + Collaboration / CollaborationCaret extensions                                                                                    | Rich text, custom nodes for embedded files                                        |
| Real-time notes | **Yjs (CRDT) + Hocuspocus** (dedicated Node service)                                                                                                        | Simultaneous editing, cursors, persistence in Postgres                            |
| Real-time board | **Postgres LISTEN/NOTIFY → Server-Sent Events**                                                                                                             | Live calendar updates without extra infrastructure                                |
| Client state    | **TanStack Query** + **react-hook-form + zod**                                                                                                              | Caching, optimistic updates on drag, validation                                   |
| Database        | **PostgreSQL 16** + **Prisma** + **pg_trgm** extension                                                                                                      | Relational; similarity search for suggestions                                     |
| Auth            | **Better Auth** (email+password, DB sessions, admin/member roles)                                                                                           | Easy to self-host; the session token also authenticates the Hocuspocus WebSocket  |
| Files           | `StorageDriver` abstraction → **filesystem on a Docker volume** (S3/MinIO driver possible later)                                                            | Simple for a single host                                                          |
| Export          | **prosemirror-markdown** (custom serializer) + **archiver** (zip)                                                                                           | Markdown + `attachments/` folder                                                  |
| i18n            | **next-intl**, Italian and English locales                                                                                                                  | UI usable by everyone                                                             |
| Dates           | **Intl** (built in) with locales, configurable time zone                                                                                                    |                                                                                   |
| Tests           | **Vitest** (unit), **Playwright** (E2E)                                                                                                                     |                                                                                   |
| Quality         | ESLint, Prettier + `prettier-plugin-tailwindcss`, Husky + lint-staged, GitHub Actions CI                                                                    |                                                                                   |
| Reverse proxy   | **Caddy** (automatic HTTPS or internal certificate)                                                                                                         | Routes `/` → web and `/collab` → Hocuspocus (WebSocket)                           |

---

## 3. Architecture

```
            ┌──────────── Caddy (443) ─────────────┐
 Browser ──►│  /           → web:3000 (Next.js)    │
            │  /collab     → collab:1234 (WS)      │
            └──────────────────────────────────────┘
 web (Next.js)          collab (Hocuspocus)
  - calendar UI          - onAuthenticate: verify Better Auth session
  - REST API/Actions     - onLoadDocument / onStoreDocument → Postgres (bytea)
  - file upload/download - periodic snapshots → NoteVersion
  - MD/zip export        - author attribution (PermanentUserData)
  - board SSE
        │                       │
        └──── PostgreSQL ───────┘      Volume /data/uploads (attachments)
```

### Monorepo layout

```
apps/
  web/        Next.js (app/, components/, features/calendar, features/projects, features/notes, features/templates)
  collab/     Hocuspocus server (extensions: auth, database, snapshot)
packages/
  db/         Prisma schema, client, seed, migrations
  editor/     shared Tiptap extensions (FileEmbed, BlockAttribution, …) + Markdown serializer
  shared/     zod schemas, DTO types, constants, utilities
  config/     tsconfig / eslint / tailwind presets
docker/       Dockerfile.web, Dockerfile.collab, Caddyfile
docker-compose.yml, .env.example
```

---

## 4. Data model (Prisma, summary)

- `User` (id, name, email, avatarColor, role, deactivatedAt, mustChangePassword) + Better Auth session/account tables
- `Workspace` (settings: time zone, working hours, first day of week, `aiAccessEnabled`) — a single one at first, ready for multiple teams
- `ApiToken` (id, userId → cascade, name, `tokenHash` unique, prefix, scopes `read|write|notes`, expiresAt?, lastUsedAt?): a personal token for an AI client
- `Status` (id, name, color, order, isDone)
- `Label` (id, name, color)
- `Project` (id, name, `nameNormalized` with trigram index, statusId, progress 0–100, color, archivedAt, `folderId?`, createdBy, `templateId?`, `clonedFromId?`)
- `ProjectFolder` (id, `kind` project|template, name, `parentId?`): the trees of projects and of templates; an item without a folder is uncategorized (`Project.folderId`, `Template.folderId`). `User.projectSort` stores how each person orders the trees.
- `ProjectLabel`, `ProjectMember` (join tables)
- `Calendar` (id, name unique, color, `kind` string, isDefault, order): `kind` is checked by zod rather than a Postgres enum so a new kind needs no migration: `local` holds cards, `source` holds the events of a source. `User.hiddenCalendarIds` holds the calendars each person hides, so the choice follows them across devices.
- `CalendarSource` (id, `kind` string, `calendarId` unique → cascade, `config` json, `secret` encrypted, `secretHint` last four letters, enabled, `state` json owned by the source, lastSyncAt, `lastSyncError` / `lastSyncErrorCode`, nextSyncAt): the connection that feeds a `source` calendar. `ExternalEvent` (id, calendarId → cascade, `externalId` unique per calendar, title, start, end, allDay, url?, `details` json): its cached events.
- `Card` (id, projectId, calendarId, title?, start, end, allDay, statusId, progress 0–100, short notes, createdBy) + `CardMember` / `CardLabel`
- `NoteDocument` (projectId PK, `yState bytea`, `json jsonb` – latest readable copy for search/export, updatedAt, updatedBy)
- `NoteVersion` (id, projectId, `yState bytea`, json, authors[], reason: `auto|manual|pre-restore|pre-ai`, label?, createdBy, createdAt)
- `Attachment` (id, projectId, originalName, mime, size, sha256, storageKey, uploadedBy, createdAt)
- `Template` (id, name, defaults jsonb {statusId, labelIds, memberIds, durationMin, checklist}, `noteJson`, attachment refs)
- `Activity` (id, projectId, userId, type, payload jsonb, createdAt) — "who did what" log for cards and projects

---

## 5. Features: how they are built

### 5.1 Calendar board

- FullCalendar with **Day / Week (timeGrid) / Month (dayGrid) / List** views and a custom shadcn toolbar.
- **Custom card rendering** (`eventContent`), top to bottom: labels, project name, colored status badge with %, member avatars, % bar. Compact views (month, list, all-day) show labels as small bars.
- **Default view per person**: picking a view saves it on the user (`user.calendarView`, `PATCH /api/me/preferences`), and `/api/meta` returns it, so the calendar opens on it from any device.
- **Statuses are shared by reference**: renaming or recolouring one changes every card that uses it (the settings screen refreshes the card queries). Deleting one in use asks where its projects and cards move (`DELETE /api/statuses/:id` with `replaceWith`, the nearest status when omitted) and does it in one transaction.
- **Calendars are shared; showing them is personal**: the board lists them (when there is more than one) with a checkbox and a color dot above "To schedule"; toggling saves `hiddenCalendarIds` through `PATCH /api/me/preferences`. A card keeps the color of its status; its calendar shows as a thin bar of the calendar's color inside the card's left edge. Administrators create, rename, recolor, reorder and delete calendars in Settings (`/api/calendars`); deleting one moves its cards to another (`replaceWith`, the default calendar when omitted) in one transaction. The new-card dialog and the card panel let you pick the calendar, preset to the default.
- Drag & drop and resize → optimistic update (TanStack Query) + `PATCH /api/cards/:id`; "Undo" toast.
- **"To schedule" side panel**: projects without future cards, draggable onto the calendar (FullCalendar `Draggable`).
- Filters by member, label, status; quick search (⌘K with `cmdk`).
- Clicking a card → **side panel (Sheet)** with the card's status, progress, labels, members, title and short notes, and an "Open full note" button. There is no save button: every change is stored as it is made (selections at once, typed text and the slider after a short pause or on leaving the field) and shown on the calendar immediately.
- Live updates via SSE (`/api/events`), fed by `NOTIFY board_changed` after every write.

### 5.1a Sources and external events

- **Settings → Sources** (admins): the catalog of available sources and the ones connected. Connecting takes two steps and no restart: _Verify_ tries the key with one call to the provider (`POST /api/sources/verify`, nothing saved); then the options the provider offers (for the streaming source: country, services, films/series, new/upcoming) and the name and color of the new calendar (`POST /api/sources`, which creates the calendar and the source in one transaction and runs the first update). Each connected source shows its status (active, paused, error, key needed), last update, the readable error, the month's use of the provider's quota and the commands: update now, pause/resume, replace the key (checked before it replaces the old one), options, disconnect (deletes the calendar and its events).
- **The mechanism** lives in `apps/web/src/server/sources/`: `types.ts` (what a source declares: kind, zod schemas for options, credentials and state, the hosts it may contact, how often it updates, `verify` and `sync`), `registry.ts` (the list; adding a source is a file and a line), `secret-box.ts` (AES-256-GCM, key derived from `AUTH_SECRET` with HKDF; if the secret changes the stored key becomes unreadable and the source asks for it again, keeping its calendar and events), `http.ts` (the only door to a provider: https only, only the declared hosts, no redirects, 10 s, 2 MB), `sync.ts` (`syncSource`, `syncDueSources`: one transaction inserts/updates by `externalId`, removes what the source reports as gone, records the outcome and notifies the boards; a failed run keeps every saved event; a per-source lock keeps a scheduled run and "Update now" apart). `server/source-schedule.ts` checks every hour (`SOURCES_SYNC_CRON`, empty = off) and updates only the sources whose `nextSyncAt` has passed. Events older than 12 months are removed.
- **Rules**: a source calendar never holds cards (`cards.ts` refuses) and is not deleted from the calendars list; its events are not in a board archive (the provider's data is not ours to redistribute; after an import the source is reconnected by hand). Everything a provider sends is untrusted: truncated, validated by the kind's zod schema, shown as text, links only if `http(s)` and opened with `noopener noreferrer`.
- **The streaming source** (`streaming-releases.ts`): new and upcoming arrivals on streaming services (not cinema). Per update: two to four queries of the provider's changes endpoint (new/upcoming × shows/seasons), paginated; titles come in English or original language; an arrival on several services the same day is one event; an upcoming arrival that arrives updates its event (id = show + season + day). The free plan allows 1,000 requests a month: one update a day, a monthly counter shown in Settings and a cap at 900 after which updates wait for the next month. Changing the options deletes every event of the calendar and fetches it again, so the calendar only ever mirrors the latest import. The provider's attribution is shown in the event popup and in Settings.
- **On the board**: `GET /api/external-events?from&to` feeds a second query next to the cards; events are drawn in the calendar's color with no status or progress, are not editable, and open a popup (title, day, details, link, attribution). A person hides a source calendar from the list like any other; the list marks source calendars with an icon and a warning when the last update failed.

### 5.1b Projects and templates: the trees

- `/projects` and `/templates` share one layout (`TreeShell`): the **tree** on the left (folders, subfolders and items) and the page on the right: an overview of what changed recently, or the item itself (a project's note at `/projects/[id]`, a template's editor at `/templates/[id]`). On narrow screens the two take turns.
- The two trees are the same component (`FolderTree`) over the same folder table: `project_folder.kind` is `project` or `template`, a folder and its parent are of the same kind, and `project.folderId` / `template.folderId` place an item. Items without a folder are **uncategorized** (shown under a heading once folders exist).
- **Folders** (`/api/folders?kind=`): create, rename, move and delete. Deleting one never deletes its content: items and subfolders move up one level. Names are unique among siblings (case-insensitive), nesting is limited to 8 levels and a folder cannot be moved into itself or below itself.
- **Actions** are in the "⋯" menu of every row and in its **right-click menu** (the same entries; also reachable with the keyboard's menu key): folders offer new subfolder, new project/template here, rename, move to…, delete; items offer move to… and delete; the empty space offers new folder and new project/template. The toolbar has "New project/template" and "New folder".
- Items and folders move by **drag and drop** or with "Move to…" (works on touch screens and with the keyboard). The folders open and close; what is open is remembered in the browser, and the folders holding the item being read open by themselves.
- **New project** (`POST /api/projects`): a project and its note with no card, optionally from a template and in a folder; it waits under "To schedule". It shares `insertProject` with "new card with a new project". **Delete project** (`DELETE /api/projects/:id`) removes the note, versions, cards and files, and is allowed to an administrator or the project's creator. **New template** asks for a name and a folder, then opens its page; the editor is a page now (the form keeps an explicit Save).
- **Order** (per person, `user.projectSort`, one setting for both trees): by name (natural order) or by last modification. A project's last modification is the latest change to its note or to one of its cards; moving it between folders does not count. A folder takes the date of its newest content.
- **Search box in the header** (every page, `GET /api/search?q=`): first the projects whose name matches (typos included, the same suggestions as the calendar, with the folder they are in), then the other projects whose **note text** contains every word of the query, with an excerpt and the match highlighted, and the **templates** whose name, note or checklist contains the words. Capitals and accents do not matter (\"perche\" finds \"perché\"); `%` and `_` are plain characters; archived projects are left out and a query needs 2+ characters to look in notes.
- **How notes are searched**: `note_document` keeps `searchText` (plain text from `jsonToPlainText` in `packages/editor`: runs of formatted text stay one word, blocks end with a line break, mentions read as `@name`, attached files add their name) and `searchFolded` (lower case, no accents, same length so a match points at the same place in the original) with a trigram index. Nothing writes them on edit: a search first re-reads the notes whose `searchIndexedAt` differs from `updatedAt` (without touching `updatedAt`), so the first search after an upgrade indexes everything and later ones only the notes that changed. The note is searched as last stored by the collaboration server (a few seconds behind live typing); versions are not searched. Templates are few, so they are matched in memory.
- Archives keep both trees: each project and template carries its folder path, and a board archive lists every folder of each tree, empty ones included; importing creates what is missing.

### 5.2 Card creation + auto-suggestion

- "New card" dialog with a combobox (shadcn `Command`): while typing, a debounced call to `GET /api/projects/suggest?q=` → `WHERE nameNormalized ILIKE q||'%'` (ranked first) combined with `similarity(nameNormalized, q) > 0.3` (pg_trgm), max 8 results, showing status and last card date.
- Menu options: **Link to existing project** · **New empty project** · **New from template…** · **Clone from project…**.
- Creating a new project happens in one transaction: `Project` + empty (or template-prefilled) `NoteDocument` + `Card` + `Activity`.

### 5.3 Project note

- `/projects/[id]` page with a full-width Tiptap editor: headings, lists, checklists, tables, highlight, colors, code, links (an address without a scheme gets `https://`, nothing selected inserts the address as text, Ctrl/Cmd+click opens it), @member mentions, "/" slash commands.
- **Collaboration**: `HocuspocusProvider` (document `project:<id>`), colored cursors with each user's name, presence (avatars of who is in the note).
- **Who changed what**:
  1. `BlockAttribution` extension (in `packages/editor`): an `appendTransaction` writes `lastEditedBy` / `lastEditedAt` on changed blocks → hovering the margin shows "Edited by Mario · 10:42";
  2. a "Show authors" toggle that colors text by author using `Y.PermanentUserData` + Yjs snapshots;
  3. `Activity` log for high-level events (file added, version restored).
- **Files placed anywhere in the note**: custom `fileEmbed` node (block or inline) with attributes `{attachmentId, name, mime, size}`; drop or paste into the editor → upload `POST /api/projects/:id/attachments` (streamed to disk, sha256 hash) → node inserted at the cursor or drop position. Rendering: resizable inline images, PDF preview, other files as a chip with icon, size and download. Unreferenced files are marked orphaned and cleaned up after N days (job), never deleted while a version references them.

### 5.4 Versioning and rollback

- Hocuspocus `onStoreDocument` (~2 s debounce) saves the current state; a _snapshot_ extension creates an **automatic** `NoteVersion` when ≥10 minutes have passed since the last one and there are changes, and at the end of an editing session. "Save version" button for labelled **manual** versions.
- "Version history" UI: list with authors and date, read-only preview, **visual diff** against the current version (block-level JSON comparison).
- **Non-destructive restore**: first creates a `pre-restore` version, then the server replaces the live Yjs document content with the selected version (server-side Yjs transaction, propagated to all connected clients). Restoring can therefore always be undone. Saving a manual version and restoring need the live document, so they are small HTTP routes on the collab server (`/internal/projects/:id/versions[/:versionId/restore]`); the web API forwards the user's session cookie and the collab server authorizes it exactly like a WebSocket connection (`COLLAB_INTERNAL_URL`).
- Retention: manual versions kept forever; automatic versions all kept for 7 days, then one per day (configurable).

### 5.5 Templates and cloning

- `/templates` section (a tree of folders, see 5.1b): template CRUD with the same editor, without collaboration, for the initial content, plus defaults: status, labels, people, length of the first card and a checklist that is added to the top of the note. **Files are not part of a template** (a template owns no attachments); embeds are stripped when it is saved.
- "Save as template" on the project page: the project's settings and note text become a template; the first card's length becomes the default duration.
- **New project from a template**: in the new-card dialog, "Start from" a template pre-fills status, labels and people (explicit choices win; entries deleted since are ignored) and the end time of the card; the note is created from the template's content. The link to the template is kept and cleared if the template is deleted.
- **Copy of an existing project** (same "Start from" menu): copies colour, labels, people (the status is the first status, progress starts at 0) and, optionally, the note with **physical duplication of the attachments it embeds** (new attachment ids, references rewritten, so the two projects never share files; embeds whose file is gone are dropped). The files are copied before the transaction that creates the project and removed again if it fails.
- Templates are part of the board archive (5.6) and are matched by name on import.

### 5.6 Backup, export and import

Everything leaves and enters the app through one **structured archive format** (a zip), so a project or a whole board can be moved to another instance (hardware upgrade, system recovery, new server).

```
manifest.json            { format: "jakab-backup", version, kind: "project" | "board", exportedAt }
board.json               (board only) workspace settings, statuses, labels, members (name, email, colour, role: no passwords), templates
projects/<slug>/
  project.json           name, status, progress, colour, archived flag, labels, members (by email), cards, attachment list (sha256), note as editor JSON
  note.md                readable Markdown with YAML front matter (GFM: tables, checklists; colours/highlights degrade gracefully)
  attachments/<file>     images → ![](attachments/x.png), others → [name](attachments/x.pdf)
  versions.json          optional: version history (labels, authors, dates, editor JSON)
```

- **Single project**: `GET /api/projects/:id/export` → streamed zip with one `projects/<slug>/` folder.
- **Whole board**: `GET /api/export` (admin) → streamed zip with `board.json` and every project. Options: include archived projects, include version history.
- **Import** (admin), in two steps so nothing is written before it is confirmed: `POST /api/import` receives the zip as the raw body (streamed to a temporary file in the upload volume, capped by `IMPORT_MAX_MB`), validates the manifest and every JSON file (zod; folder names are never paths; entry sizes are capped), and returns a **preview** and an `importId`; `POST /api/import/:importId` then runs it with the choices made in the preview (`DELETE` cancels; unconfirmed uploads are dropped after an hour). Statuses and labels are matched by name and created when missing; members by e-mail. People the archive mentions but the instance lacks can be created with a one-time temporary password (shown once, only its hash is stored). Attachments are re-stored under new ids (SHA-256 and size are verified) and the `fileEmbed` references and mentions in the note and its versions are rewritten. A project whose name already exists is skipped, renamed (`… (imported)`) or replaced, as chosen. Each project is imported on its own: one failure does not affect the others, and its stored files are removed again.
- The imported note has no Yjs state: the collab server builds it from the JSON the first time the note is opened.
- The Markdown is for people and portability; the **JSON is the lossless source** used by import (round-trips the note exactly, including authorship-free structure).
- Markdown serializer shared in `packages/editor` (same schema as web and collab).
- **Automatic backups** run inside the web process (no extra service), on the cron expression `BACKUP_CRON` (in `TZ`; empty = off). Each run writes to `BACKUP_DIR` (a volume in production) two files named by UTC time: `jakab-board-YYYYMMDD-HHMMSS.zip` (the whole-board archive above, with version history and archived projects: importable on any instance) and `jakab-db-YYYYMMDD-HHMMSS.dump` (`pg_dump --format=custom`), then keeps the newest `BACKUP_KEEP` of each kind. Files are written under a temporary name and renamed, a run still in progress is never doubled, and if `pg_dump` is missing or fails the archive is still kept and the problem is reported. Admins see, download and trigger backups from the settings (`/api/admin/backups`; only names the job creates are served).
- **Restoring**: to bring a board back on a fresh instance, import the archive (settings → "Import a backup"); to restore the whole database as it was, create an empty database and run `pg_restore --no-owner --dbname <url> jakab-db-….dump`, then put back the upload volume (the dump has no files; the archive does). The archive is the portable copy, the dump is the exact one.
- The Docker image (milestone 8) must include the PostgreSQL client tools (`pg_dump`).

### 5.7 Authentication and permissions

- Better Auth with email+password; first registered user = admin; afterwards invitations by the admin only (open sign-up can be disabled).
- **Account page** (`/account`, for everyone, from the profile menu): a person changes their own name (`PATCH /api/me`) and their own password. The password goes through the auth library's change-password route, which checks the current one, and every other session of that person is closed; the device used stays signed in. The email is read-only.
- **Account management** (admins, Settings → Users; `PATCH /api/users/:id`, `POST /api/users/:id/reset-password`, rules in `server/users.ts`):
  - _Reset_: there is no email, so the admin sets a temporary password and passes it on. `mustChangePassword` is set: until the person chooses a new one every page redirects to the account page (each page calls `requireSession`), `route()` answers 403, and the board stream and the collab server refuse the session; the auth hook clears the flag when the person changes the password.
  - _Deactivate_ (`deactivatedAt`), never delete: the account keeps the authorship of notes, versions and activity and stays on the cards it was assigned to, marked as deactivated; pickers, the person filter and mentions leave it out. Reactivating restores access with the same password.
  - Nobody deactivates, demotes or resets themselves, and every change runs with the account rows locked and re-checks that the caller is still an active admin: at least one active admin always remains.
  - Deactivating and resetting delete the person's sessions in the same transaction. Three more barriers cover what a deleted session does not: the auth hook refuses new sessions of a deactivated account, `route()` answers 403 and the collab server refuses a session whose account is deactivated.
  - Live connections: `/api/events` checks the session again at every heartbeat and as soon as a `user` event about its owner arrives, then ends the stream (the browser goes to the login page); the web app asks the collab server to close the person's WebSockets (`POST /internal/users/:id/disconnect`, with the admin's cookie), which then fail to reconnect.
  - Exports carry `deactivatedAt`; an import that creates missing accounts keeps them deactivated and marks their one-time password as temporary.
- Roles: **admin** (statuses, labels, users, backups), **member** (everything else). The Hocuspocus WebSocket validates the session cookie in `onAuthenticate`.
- **API tokens for AI clients** (admins, Settings → AI access; `/api/ai-access`, rules in `server/api-tokens.ts`):
  - A token is `jkb_` followed by 256 random bits, shown once; the database keeps its SHA-256 and first characters. It has a name, scopes (`read` always, `write`, `notes`) and an optional expiry. Each administrator creates, sees and revokes their own.
  - A request presenting one (`authenticateApiToken`) acts as its owner with a **member's** rights and is refused when the workspace switch is off (the default), the token expired or was revoked, the owner is deactivated, has a temporary password or is no longer an admin, or an `Origin` other than `APP_URL` is sent. Cookies are never read.
  - Deactivating, demoting to member and resetting the password delete the person's tokens in the same transaction. Changing one's own password does not.
  - Tokens are accepted by the MCP endpoint and by `/api/internal/note-access`, which the collab server asks about a token (the reverse proxy does not forward it).
- **MCP endpoint** (`/api/mcp`, in the web app; `server/mcp/`): Streamable HTTP with the official TypeScript SDK, stateless, for both current and 2025-era clients. Every request is authenticated by token; no sessions, streams or subscriptions stay open, so a revoked token stops at the next call. Requests and tool calls are limited per token (120 of each a minute), requests also in size.
  - Every token can read. The `write` scope adds `create_card`, `create_project`, `update_card`, `shift_project_cards` and `update_project` (`server/mcp/write.ts`): nothing deletes. They go through the same zod schemas and `server/` functions as the interface, so the board updates live; unknown ids and deactivated people are refused. Each change is logged as an activity with `via: "mcp"`, the token name and the tool, and sets `Card.editedViaAi`, which the board shows until the next change by hand. Writing calls are also limited to 300 an hour per token, and one shift moves at most 50 cards, all or none.
  - The `notes` scope adds `append_to_note`, which only adds blocks: at the top or end of a note, or at the end of a section. The web app forwards the call, with the token, to the collab server (`POST /internal/projects/:id/note/append`), which has the web app check it and edits the live Yjs document, so open editors show the text at once. Markdown is parsed by `@jakab/editor/from-markdown` into the few nodes it allows (`http(s)` links only, no files, images or mentions, HTML as text; 500,000 characters a call, refused for archived projects). The text is attributed to the token's owner, the change is logged (`note.appended`), and the note is first saved as a `pre-ai` version (shared by additions within ten minutes with no edit in between; thinned like automatic versions).
  - The tools call the same functions as the interface. Reading: `get_workspace`, `list_reference`, `list_cards`, `list_unscheduled`, `find_projects`, `get_project`, `read_note`, `list_external_events`. Lists are paginated and long texts cut.
  - Dates are read and written in the workspace time zone (`server/mcp/time.ts`). Titles, notes and external events are untrusted data: they only appear as values of the answer, and the server instructions say so. Client setup is in [`MCP.md`](MCP.md).

**Hardening** (milestone 8):

- `AUTH_SECRET` is checked at start-up in production (present, at least 32 characters, not a placeholder from the docs); the build itself needs no secret.
- **Content-Security-Policy** on every page, set in the Next proxy with a fresh nonce per request (`script-src 'self' 'nonce-…' 'strict-dynamic'`, no inline scripts or `eval` in production; the collab WebSocket origin is derived from `COLLAB_PUBLIC_URL`). Plus `X-Content-Type-Options`, `Referrer-Policy`, `X-Frame-Options`/`frame-ancestors`, `Permissions-Policy`, `Cross-Origin-Opener-Policy`, and HSTS when `APP_URL` is HTTPS. Uploaded files are served from the app's origin as downloads or inert images/PDFs with `nosniff`, never as pages.
- **Rate limiting** per signed-in user on the expensive routes (uploads, exports, imports, manual backups), answering `429` with `Retry-After`; the auth library rate-limits sign-in itself. The limiter is in memory, which fits the single web process the app runs as.
- The collab server closes connections that send a message above `COLLAB_MAX_PAYLOAD_MB` and checks the browser origin and the session on every connection.

---

## 6. Docker deployment

`docker-compose.yml` (the images come from one multi-stage `docker/Dockerfile`, targets `web`, `collab` and `migrate`):

- `postgres:16-alpine` (volume `pgdata`, healthcheck, `pg_trgm` created at first start).
- `migrate`: one-shot job running `prisma migrate deploy` (the schema engine is fetched at image build, so running it needs no internet); `web` and `collab` wait for it with `service_completed_successfully`.
- `web`: Next.js `output: "standalone"` on Alpine with the PostgreSQL client tools (for `pg_dump`); volumes `uploads` and `backups`; runs as `node`, no capabilities, `no-new-privileges`. The nightly backup runs inside it (5.6), so there is no separate backup service.
- `collab`: Hocuspocus on Node 22 Alpine (TypeScript sources of the workspace packages run with `tsx`), same hardening. It does not need the upload volume.
- `caddy`: ports 80/443, automatic HTTPS for a domain name. Only WebSocket upgrades on `/collab` reach the collab server (its HTTP API for versions stays internal); request bodies are capped (`UPLOAD_MAX_MB`, and `IMPORT_MAX_MB` for `/api/import`).
- Volumes: `pgdata`, `uploads`, `backups`, `caddy_data`, `caddy_config`.
- Configuration: `.env` (template `.env.production.example`; compose refuses to start without `POSTGRES_PASSWORD`, `AUTH_SECRET`, `APP_URL`, `COLLAB_PUBLIC_URL`). The images contain no secrets and read everything at start, so one image works behind any domain.
- `docker-compose.dev.yml` for development (Postgres only; apps started with `pnpm dev`).
- **Verification**: the CI job `docker` builds the images, starts the stack and runs `docker/smoke-test.sh` (migrations, security headers, WebSocket upgrade through Caddy, internal API not exposed, first sign-up, a backup with its database dump).

---

## 7. Roadmap (milestones)

1. **Foundations** – monorepo, configs, Prisma + migrations, Better Auth, shadcn layout with light/dark theme, i18n, CI (lint, typecheck, test, secretlint secret scan) and a Husky pre-commit hook running secretlint, dev compose.
2. **Calendar board** – statuses/labels/members CRUD, projects and cards, FullCalendar views with drag & drop, custom card with status and %, filters, live SSE.
3. **Smart creation** – pg_trgm suggestions, linking to existing projects, "To schedule" backlog.
4. **Collaborative notes** – Hocuspocus service, Tiptap editor, cursors/presence, block attribution, `fileEmbed` + upload.
5. **Versioning** – snapshots, history, preview/diff, non-destructive restore, retention.
6. **Templates and cloning**.
7. **Export, import and backup** – MD serializer, structured archive format, per-project and whole-board export, import with preview (move a board to a new instance), scheduled backups with rotation.
8. **Production** – hardening (CSP, rate limiting, secret and payload checks), Dockerfiles, Caddy, full compose, CI smoke test, README.

Each milestone ends with tests and a working demo, so the app is usable from milestone 2 onwards.

---

## 8. Recommended libraries and tools

**Libraries (look & UX):** shadcn/ui, Tailwind v4, lucide-react, sonner, motion, next-themes, cmdk, @tiptap/\* (starter-kit, table, highlight, text-style, mention, collaboration, collaboration-caret), FullCalendar, next-intl.

**Development:** Prettier + prettier-plugin-tailwindcss, secretlint (secret scanning), ESLint (typescript-eslint, react-hooks, jsx-a11y), Husky + lint-staged, Vitest + Testing Library, Playwright, Prisma Studio.

**Claude Code:** Context7 and Playwright MCP plugins, frontend-design skill, SessionStart hook (`.claude/hooks/session-start.sh`), `CLAUDE.md` with project conventions.

---

## 9. Open points (non-blocking, with proposed default)

- Notifications (email / in-app for due dates and mentions)? → out of initial scope, planned later.
- Recurring cards (e.g. every Monday)? → can be added with RRULE in a later milestone.
- Mobile: responsive layout, no native app.

---

## 10. Verification

- **Unit (Vitest):** Markdown serializer (JSON fixture → expected MD), suggestion logic, version retention, cloning with attachment rewriting, block attribution.
- **Integration:** API against a test Postgres, file upload/download, version restore on a Yjs document.
- **E2E (Playwright):** log in → create a card with a new project → drag it to another day/time → open the note in two browser contexts and check simultaneous editing and authorship → insert a file mid-text → save a version, edit, restore → create a project from a template → type a prefix and check the suggestion → export the zip and check `.md` + `attachments/`.
- **Deployment:** `docker compose up -d --build` on a clean host, green healthchecks, E2E smoke test against `https://localhost`, restore from backup into a fresh compose.
