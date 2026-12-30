<div align="center">

# J.a.ka.b

**Just another kanban board — on a calendar.**

Plan projects by day and time, follow their progress, and keep everything you know about each one
in a shared note that the whole team writes together.

[![CI](https://github.com/time2Commit/J.a.ka.b/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/time2Commit/J.a.ka.b/actions/workflows/ci.yml)
[![License: GPL v3](https://img.shields.io/badge/License-GPLv3-blue.svg)](LICENSE)
![Node.js 22+](https://img.shields.io/badge/Node.js-22%2B-339933)
![Self-hosted with Docker](https://img.shields.io/badge/self--hosted-Docker%20Compose-2496ED)

[Features](#features) · [Quick start](#quick-start) · [Installation](#installation) ·
[Configuration](#configuration) · [Development](#development) ·
[Documentation](#documentation)

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/images/calendar-dark.png">
  <img src="docs/images/calendar-light.png" alt="Month view of the calendar board: cards with labels, status, progress and members, next to the list of projects to schedule">
</picture>

</div>

## What is J.a.ka.b?

J.a.ka.b is a self-hosted web app for small teams who plan work in **time** rather than in columns.
The board is a calendar that answers _"what are we working on, and when?"_, while progress is shown
directly on each card as a status and a percentage.

It is built around three ideas:

| Idea        | What it means                                                                              |
| ----------- | ------------------------------------------------------------------------------------------ |
| **Project** | The main thing you work on. It owns a note, its files and its version history.             |
| **Card**    | A block of time on the calendar. Many cards, on different days, can belong to one project. |
| **Note**    | A rich document written together, in real time, where the project's knowledge lives.       |

So when a project comes back next week, you add a new card and find everything exactly where you
left it.

> [!NOTE]
> All planned features are implemented and covered by unit and end-to-end tests, and the Docker
> deployment is built and smoke-tested in CI. It is still a young project: read
> [Security](#security) and keep [backups](#backups-and-restore) before trusting it with real work.

## Features

### 🗓️ Calendar board

- Day, week, month and list views, with timed and all-day cards.
- Drag to reschedule, resize to change the duration.
- Statuses, progress, labels and members on every card, with filters and quick search (`⌘K` / `Ctrl+K`).
- A **To schedule** panel: drag a project that has no upcoming card onto the calendar.
- Several **calendars** with their own colors; each person chooses which ones to show.
- Changes appear live on every open board.

### 📝 Project notes

- Headings, lists, checklists, tables, highlights, links and @mentions.
- **Real-time co-editing**, with live cursors and presence.
- **Who changed what**: see who last edited a paragraph, or color the text by author.
- **Files inside the text**: drop images, PDFs or any file exactly where you need them.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/images/note-dark.png">
  <img src="docs/images/note-light.png" alt="A project note with headings, a checklist and a list, next to the tree of projects">
</picture>

### 🕘 Version history

- Automatic and manual versions of every note.
- Preview and visual comparison between versions.
- **Restore** any version: the current state is saved first, so a restore can be undone.

### 🗂️ Organisation and reuse

- **Folders and subfolders** for projects and templates.
- **Search** from any page by project name (typos included) or by the words inside a note.
- **Templates** with default status, labels, people, duration, checklist and note text.
- **Copy a project**, optionally with its note and files.
- **Smart suggestions** while you create a card, so you link to an existing project instead of making a duplicate.

### 🔌 Sources and AI clients

- **Sources** show events from an external provider in a read-only calendar that updates itself.
- **AI clients** can connect through the [Model Context Protocol](docs/MCP.md) with personal, revocable
  tokens (off by default). Depending on the token they can read, create and change cards and projects,
  or add text to notes. They can never delete anything or rewrite a note.

### 📦 Your data stays yours

- Everything runs on your own server: web app, notes server, database and reverse proxy.
- **Export** one project or the whole board as an archive, with Markdown notes and attached files.
- **Import** it into any instance, after a preview.
- **Nightly backups** with rotation.
- Accounts with admin and member roles; interface in **English and Italian**, light and dark themes.

## Quick start

To try it on your own computer you need [Docker](https://docs.docker.com/get-docker/) with Compose v2, and `git`.

```bash
git clone https://github.com/time2Commit/J.a.ka.b.git jakab
cd jakab
cp .env.production.example .env
```

Edit `.env` so that it has these values:

```ini
POSTGRES_PASSWORD=<output of: openssl rand -hex 24>
AUTH_SECRET=<output of: openssl rand -base64 32>
SITE_ADDRESS=:80
HTTP_PORT=8080
HTTPS_PORT=8443
APP_URL=http://localhost:8080
COLLAB_PUBLIC_URL=ws://localhost:8080/collab
```

Then start it:

```bash
docker compose up -d --build
```

The first start takes a few minutes. Open <http://localhost:8080> and register:
**the first account becomes the administrator**.

## Installation

### Requirements

- Docker Engine with Docker Compose v2, and `git`.
- About 2 GB of RAM and 5 GB of disk to start.
- For a public site with HTTPS: a domain name pointing at the server, and ports 80 and 443 reachable.
- To use sources: outbound HTTPS from the server. Everything else works on a closed network.

### Choose your addresses

Three settings in `.env` describe how people reach the app. **They must agree with each other:**

- page served over **HTTPS** → notes use **`wss://`**
- page served over **HTTP** → notes use **`ws://`**

| Setup                                 | `SITE_ADDRESS`      | `APP_URL`                   | `COLLAB_PUBLIC_URL`              |
| ------------------------------------- | ------------------- | --------------------------- | -------------------------------- |
| Public site, automatic HTTPS          | `jakab.example.com` | `https://jakab.example.com` | `wss://jakab.example.com/collab` |
| Plain HTTP on a local network or VPN  | `:80`               | `http://192.168.1.10:8080`  | `ws://192.168.1.10:8080/collab`  |
| Behind your own proxy that does HTTPS | `:80`               | `https://jakab.example.com` | `wss://jakab.example.com/collab` |

Replace the example host and port with yours. When the port is not the standard one, set `HTTP_PORT`
to match and write it in both addresses.

> [!IMPORTANT]
>
> - With the wrong scheme the app opens normally but **notes never connect**: they look empty and
>   what you type is not saved. A browser refuses `ws://` from an HTTPS page, and `wss://` cannot
>   work if nothing is serving HTTPS.
> - `COLLAB_PUBLIC_URL` is the address **as the browser sees it**, and ends with `/collab`.
> - Use one address only. Changes sent from any origin other than `APP_URL` (for example the IP when
>   `APP_URL` has a name) are refused.
> - Over plain HTTP, passwords and tokens travel unencrypted: use it only on a network you trust, or
>   inside a VPN.

### Configure and start

Follow the [Quick start](#quick-start) with the addresses of your setup. On a public server also set
`BOOTSTRAP_TOKEN` before the first start: the register page asks for it, so nobody else can claim the
administrator account. `.env` is ignored by git: never commit it.

```bash
docker compose up -d --build
docker compose ps                  # postgres "healthy", web, collab and caddy "running"
docker compose logs -f web collab  # Ctrl+C to leave
```

After the first account, create the others in **Settings → Users** (open sign-up is off by default).

### What is running

| Service    | What it does                                                        |
| ---------- | ------------------------------------------------------------------- |
| `caddy`    | HTTPS (Let's Encrypt for a domain name), proxy, request size limits |
| `web`      | the app; keeps files in `uploads` and backups in `backups`          |
| `collab`   | real-time notes; reachable only through Caddy, as a WebSocket       |
| `postgres` | PostgreSQL 16, volume `pgdata`                                      |
| `migrate`  | applies database migrations, then exits                             |

### Behind your own reverse proxy

Set `SITE_ADDRESS=:80`, publish `HTTP_PORT` and point your proxy at it. The proxy must:

- forward WebSocket upgrades on `/collab`;
- not buffer or compress `/api/events` (it keeps open boards up to date).

Also set `TRUSTED_PROXIES` to the address or range your proxy connects from, for example
`172.18.0.0/16`. Without it every visitor looks like the same person to the sign-in rate limit, and a
few failed attempts lock everybody out.

## Day-to-day operation

| Task                             | Command                                                     |
| -------------------------------- | ----------------------------------------------------------- |
| Update to a new version          | `git pull && docker compose up -d --build --force-recreate` |
| Apply changes to `.env`          | `docker compose up -d`                                      |
| Stop / start again               | `docker compose stop` / `docker compose start`              |
| Follow the logs                  | `docker compose logs -f web collab`                         |
| Remove containers, **keep** data | `docker compose down`                                       |
| Remove **everything**, data too  | `docker compose down -v`                                    |

Database migrations run automatically on update.

### Backups and restore

Every night (03:00 by default) the app writes to the `backups` volume:

- a **board archive** (`jakab-board-….zip`), which can be imported into any instance;
- a **database dump** (`jakab-db-….dump`), an exact copy of the database without the files.

**Settings → Automatic backups** lists them, downloads them and makes one on demand. Keep copies of
them, or of the Docker volumes, **off the machine**.

- **Restore or move a board:** on the new installation use **Settings → Import a backup**; you get a
  preview before anything is written.
- **Restore the database exactly:** create an empty database, run
  `pg_restore --no-owner --dbname <url> jakab-db-….dump`, then restore the `uploads` volume.

### Troubleshooting

| Symptom                                     | What to check                                                                                        |
| ------------------------------------------- | ---------------------------------------------------------------------------------------------------- |
| Notes look empty or stay **Offline**        | `COLLAB_PUBLIC_URL`: `ws://` with HTTP, `wss://` with HTTPS, same host and port, ending in `/collab` |
| Creating cards or projects is refused       | The address in the browser must be exactly `APP_URL`                                                 |
| `docker compose` reports a missing variable | Set `POSTGRES_PASSWORD`, `AUTH_SECRET`, `APP_URL` and `COLLAB_PUBLIC_URL` in `.env`                  |
| Site does not open, or no certificate       | DNS must point at the server, ports 80 and 443 must be open; see `docker compose logs caddy`         |
| `web` keeps restarting                      | `docker compose logs web`; an `AUTH_SECRET` shorter than 32 characters is refused                    |
| You want to start from scratch              | `docker compose down -v`, then start again (**deletes all data**)                                    |

## Configuration

All settings live in `.env`; [`.env.production.example`](.env.production.example) documents each one.

| Variable                         | Meaning                                                             |
| -------------------------------- | ------------------------------------------------------------------- |
| `POSTGRES_PASSWORD`              | **Required.** Database password, letters and digits only            |
| `AUTH_SECRET`                    | **Required.** Signs sessions; at least 32 random characters         |
| `APP_URL`                        | **Required.** Public address of the site                            |
| `COLLAB_PUBLIC_URL`              | **Required.** Public address of the notes endpoint (`ws` or `wss`)  |
| `SITE_ADDRESS`                   | What Caddy serves: a domain name, or `:80` for plain HTTP           |
| `HTTP_PORT`, `HTTPS_PORT`        | Ports published on the server (80 and 443)                          |
| `TRUSTED_PROXIES`                | Addresses of your own proxy in front of Caddy, separated by spaces  |
| `TZ`                             | Server time zone, used by the backup schedule                       |
| `ALLOW_SIGNUP`                   | `true` lets anyone create an account (default: only administrators) |
| `BOOTSTRAP_TOKEN`                | If set, creating the first account requires it                      |
| `UPLOAD_MAX_MB`, `IMPORT_MAX_MB` | Largest file in a note; largest archive to import                   |
| `BACKUP_CRON`, `BACKUP_KEEP`     | Backup schedule (empty = off) and how many to keep                  |
| `SOURCES_SYNC_CRON`              | How often sources due for an update are checked (empty = off)       |
| `ORPHAN_FILE_DAYS`               | Days an unreferenced file is kept                                   |
| `COLLAB_MAX_PAYLOAD_MB`          | Largest message the notes server accepts                            |

## Security

- Sign-in is rate limited, as are uploads, exports, imports and manual backups.
- Every page has a Content-Security-Policy with a per-request nonce; HSTS is on when `APP_URL` is HTTPS.
- Uploaded files are never served as pages.
- The notes server checks origin and session on every connection; its HTTP API is not exposed.
- The web and notes containers run without root and with all Linux capabilities dropped.
- Credentials of sources are stored encrypted; AI access tokens are stored only as a hash.

Found a vulnerability? Please report it privately to the maintainer instead of opening a public issue.

## Development

**Stack:** TypeScript (pnpm monorepo) · Next.js · Tailwind CSS + shadcn/ui · FullCalendar ·
Tiptap + Yjs/Hocuspocus · PostgreSQL + Prisma · Better Auth · Vitest + Playwright · Docker + Caddy.

```text
apps/web          calendar, projects, settings, API
apps/collab       real-time notes server
packages/db       database schema and migrations
packages/editor   editor schema and Markdown conversion
packages/shared   validation schemas and shared types
```

You need Node.js 22+, pnpm, and Docker for the development database.

```bash
pnpm install
cp .env.example .env                           # set AUTH_SECRET (openssl rand -base64 32)
docker compose -f docker-compose.dev.yml up -d # PostgreSQL on localhost:5432
pnpm --filter @jakab/db generate
pnpm --filter @jakab/db migrate:deploy
pnpm dev                                       # web on :3000, notes server on :1234
```

Run these before every commit (CI runs them too):

```bash
pnpm lint && pnpm format:check && pnpm typecheck && pnpm test && pnpm secrets
```

End-to-end tests use a production build and **reset the database they point at**, so use a throwaway
one. Ports 3000 and 1234 must be free (or set `PW_REUSE_SERVER=1` to use running servers).

```bash
pnpm --filter @jakab/web exec playwright install chromium  # once
pnpm --filter @jakab/web test:e2e
```

`docker/smoke-test.sh` checks a running stack. It creates an administrator account, so use it only on a
new or throwaway installation.

## Documentation

| Document                                       | Contents                                         |
| ---------------------------------------------- | ------------------------------------------------ |
| [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md) | Domain, data model, architecture, feature design |
| [`docs/MCP.md`](docs/MCP.md)                   | Connecting AI clients                            |
| [`CLAUDE.md`](CLAUDE.md)                       | Project conventions                              |

## Contributing

Work on a branch created from `main` and open a pull request
(`main` is protected). Everything in the repository is written in English, all the checks above must
pass, and secrets or personal data must never be committed.

## License

[GNU General Public License v3.0](LICENSE)
