# Connecting AI clients (MCP)

J.a.ka.b offers a [Model Context Protocol](https://modelcontextprotocol.io) server, so that an AI model can look at the calendar, the projects and their notes, and create and change cards and projects. **Nothing can be deleted** through it, and notes cannot be changed yet.

## Turn it on

In **Settings → AI access** (administrators only):

1. Turn on access for the workspace (it is off by default).
2. Create a token, one for each client, and copy it: it is shown only once. Every token can read; tick the permission to create and change cards and projects only for the clients that need it. A read-only token is the safest way to try a new model.
3. Note the address shown there: `<APP_URL>/api/mcp`. It follows the `APP_URL` of the installation, so use an address that the computer running the client can reach.

A token acts as the person who created it, with a member's rights. Revoke it there at any time; it also stops working if that person is deactivated, has their password reset or is no longer an administrator.

## Configure a client

Any client that speaks MCP over **Streamable HTTP** and can send a header works. It needs:

| Setting   | Value                           |
| --------- | ------------------------------- |
| Transport | Streamable HTTP                 |
| URL       | `<APP_URL>/api/mcp`             |
| Header    | `Authorization: Bearer <token>` |

Many clients take this as JSON, in a form close to:

```json
{
  "mcpServers": {
    "jakab": {
      "type": "http",
      "url": "http://192.168.1.10/api/mcp",
      "headers": { "Authorization": "Bearer <token>" }
    }
  }
}
```

The names of the keys differ between clients: check the documentation of yours. A client that can only start local programs needs a bridge from standard input/output to an HTTP server, configured with the same URL and header. Services that call from their own cloud can only reach an installation published on the internet with HTTPS.

The token is a password: do not put a configuration file that holds it in a repository or share it.

On a local network without HTTPS the token travels unencrypted. Over a VPN the traffic is encrypted by the VPN.

## Tools

Every token gets the reading tools:

| Tool                   | What it returns                                                 |
| ---------------------- | --------------------------------------------------------------- |
| `get_workspace`        | Today's date, current time, time zone, start of week            |
| `list_reference`       | Calendars, statuses, labels, people, templates and folders      |
| `list_cards`           | Cards between two dates, by calendar, person, status or project |
| `list_unscheduled`     | Projects still to schedule                                      |
| `find_projects`        | Projects found by name or by the text of their note             |
| `get_project`          | A project, its cards and the start of its note                  |
| `read_note`            | The note in Markdown, with the names of its files               |
| `list_external_events` | Events of the connected sources between two dates               |

A token with the write permission also gets:

| Tool                  | What it does                                                               |
| --------------------- | -------------------------------------------------------------------------- |
| `create_card`         | Creates a card, for an existing project or a new one                       |
| `create_project`      | Creates a project still to schedule, from a template or in a folder        |
| `update_card`         | Moves or resizes a card; changes its calendar, status, people and more     |
| `shift_project_cards` | Moves the cards of a project by a number of days (50 at most, all or none) |
| `update_project`      | Status, progress, labels, people and folder the next card starts from      |

Each change appears at once on open boards, is recorded with the name of the token, and marks the card as changed through AI until someone changes it by hand. There is no undo for card changes: the tool answers with the values before and after.

Dates are given and returned in the time zone of the workspace: `2027-01-15` for a day, `2027-01-15T09:30` for a time. A project can be named by its id or exact name; when the name is not exact the tool lists the close ones instead of choosing.

Small local models choose tools less reliably than large ones: try them first on questions whose answer you know.

## Limits and safety

- 120 requests and 120 tool calls a minute, and 300 writing calls an hour (one shift counts as one), for each token; lists come in pages and long notes in parts.
- Notes, titles and external events are written by people or outside services and may contain instructions meant to mislead a model. With a read-only token a misled model can change nothing on the board; with the write permission it could create and change cards and projects, so keep the client's confirmation of changes on. In both cases what a model has read can reach whatever **other** tools the same client gives it (web access, email, files): connect it only alongside tools you trust with this content.
- What the model reads is sent to whoever runs the model. With a model running on your own hardware it stays there.

## When it does not connect

| Answer                     | Meaning                                                                                      |
| -------------------------- | -------------------------------------------------------------------------------------------- |
| `401`                      | Token missing, wrong, expired or revoked                                                     |
| `403` `ai_access_disabled` | Access is off in the settings                                                                |
| `403`                      | The token's owner can no longer use it, or the client sends an `Origin` other than `APP_URL` |
| `429`                      | Too many requests: wait for the time in `Retry-After`                                        |
