import type { PrismaClient } from "@jakab/db";
import { canonicalJson, jsonToMarkdown, noteDocumentName, ydocToJson } from "@jakab/editor";
import {
  attributeBlocks,
  markdownToNoteBlocks,
  NoteMarkdownError,
} from "@jakab/editor/from-markdown";
import type { Hocuspocus } from "@hocuspocus/server";
import type { IncomingMessage, ServerResponse } from "node:http";
import * as Y from "yjs";
import { NOTE_APPEND_MAX_BODY, noteAppendSchema, versionCreateSchema } from "@jakab/shared";
import { ZodError } from "zod";
import { appendToNote, insertionIndex, noteFingerprint, PlaceError } from "./append";
import { authenticate, type AuthContext, type NoteTokenChecker, type SessionFetcher } from "./auth";
import { loadNote } from "./persistence";
import { createVersion, replaceNoteContent } from "./versions";

const ROUTE = /^\/internal\/projects\/([^/]+)\/versions(?:\/([^/]+)\/restore)?$/;
const APPEND_ROUTE = /^\/internal\/projects\/([^/]+)\/note\/append$/;
const DISCONNECT_ROUTE = /^\/internal\/users\/([^/]+)\/disconnect$/;

class RequestError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

const firstHeader = (value: string | string[] | undefined) =>
  Array.isArray(value) ? (value[0] ?? null) : (value ?? null);

function send(res: ServerResponse, status: number, body: unknown) {
  res.writeHead(status, { "Content-Type": "application/json" });
  res.end(JSON.stringify(body));
}

async function readJson(req: IncomingMessage, maxBytes = 10_000): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > maxBytes) throw new RequestError(413, "Body too large");
    chunks.push(chunk as Buffer);
  }
  if (chunks.length === 0) return {};
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw new RequestError(400, "Invalid JSON");
  }
}

/**
 * Closes every live connection of one person, on every open note. A connection's session is only
 * checked when it opens, so the web app calls this after it closed somebody's sessions (account
 * deactivated, password reset): the browser reconnects by itself and is then refused. Only an
 * administrator may ask, and the web app forwards theirs: the cookie is checked like any other.
 */
async function handleDisconnect(
  req: IncomingMessage,
  res: ServerResponse,
  userId: string,
  deps: { hocuspocus: Hocuspocus<AuthContext>; getSession: SessionFetcher },
) {
  if (req.method !== "POST") throw new RequestError(405, "Method not allowed");
  const cookie = req.headers.cookie ?? null;
  const session = cookie
    ? await deps.getSession(cookie, firstHeader(req.headers["x-forwarded-for"])).catch(() => null)
    : null;
  if (!session?.user || session.user.deactivatedAt || session.user.mustChangePassword) {
    throw new RequestError(401, "Unauthorized");
  }
  if (session.user.role !== "admin") throw new RequestError(403, "Forbidden");

  let closed = 0;
  for (const document of deps.hocuspocus.documents.values()) {
    for (const connection of document.getConnections()) {
      if ((connection.context as Partial<AuthContext> | undefined)?.user?.id !== userId) continue;
      // The whole socket, not only this document: closing the document alone would leave the
      // socket open with its authentication still remembered. The browser reconnects by itself
      // and its session is checked again.
      connection.webSocket.close(SESSION_ENDED.code, SESSION_ENDED.reason);
      closed++;
    }
  }
  send(res, 200, { closed });
}

/** Characters of the added text that the answer repeats: it goes back to the model. */
const ADDED_PREVIEW = 1_000;
/** One version before the additions of a burst: further ones within this time do not add more. */
const AI_VERSION_INTERVAL_MS = 10 * 60 * 1000;
/** What each note said after its last addition (in memory: after a restart a version is taken). */
const lastAdditions = new Map<string, string>();

/**
 * Keeps what the note holds now as a version. Not needed when the last version says the same, or
 * when only additions were made since a recent one saved before them.
 */
async function saveBeforeAddition(
  db: PrismaClient,
  input: { projectId: string; userId: string; doc: Parameters<typeof ydocToJson>[0] },
  takeAuthors: () => string[],
) {
  const last = await db.noteVersion.findFirst({
    where: { projectId: input.projectId },
    orderBy: { createdAt: "desc" },
    select: { reason: true, createdAt: true, json: true },
  });
  if (last) {
    if (canonicalJson(last.json) === canonicalJson(ydocToJson(input.doc))) return;
    const recent =
      last.reason === "pre_ai" && Date.now() - last.createdAt.getTime() < AI_VERSION_INTERVAL_MS;
    if (recent && lastAdditions.get(input.projectId) === noteFingerprint(input.doc)) return;
  }
  await createVersion(db, { ...input, reason: "pre_ai", authors: takeAuthors() });
}

/** The start of a text, never ending in half of a character made of two units (an emoji). */
const preview = (text: string, length: number) =>
  text.length > length ? `${text.slice(0, length).replace(/[\uD800-\uDBFF]$/, "")}…` : text;

/**
 * Adds text to a note for an AI client. The web app forwards the client's token, which is checked
 * by asking the web app itself (permission and rate limit included).
 */
async function handleAppend(
  req: IncomingMessage,
  res: ServerResponse,
  projectId: string,
  deps: Dependencies,
) {
  if (req.method !== "POST") throw new RequestError(405, "Method not allowed");
  const authorization = req.headers.authorization;
  if (!authorization) throw new RequestError(401, "Unauthorized");
  const checked = await deps.checkNoteToken(authorization).catch(() => {
    throw new RequestError(503, "The web app could not check the token");
  });
  if (!checked.ok) throw new RequestError(checked.status, checked.error);
  const { user, tokenName } = checked;

  const { markdown, ...place } = noteAppendSchema.parse(await readJson(req, NOTE_APPEND_MAX_BODY));
  const project = await deps.db.project.findUnique({
    where: { id: projectId },
    select: { archivedAt: true },
  });
  if (!project) throw new RequestError(404, "Project not found");
  if (project.archivedAt) {
    throw new RequestError(409, "This project is archived: it can be read but not changed");
  }
  const blocks = attributeBlocks(markdownToNoteBlocks(markdown), user.id, Date.now());

  const documentName = noteDocumentName(projectId);
  // A heading that is not there is refused before the note is opened: opening it to write would
  // mark it as changed by this person.
  if (place.underHeading) {
    let current = deps.hocuspocus.documents.get(documentName) as Y.Doc | undefined;
    if (!current) {
      current = new Y.Doc();
      const state = await loadNote(deps.db, projectId);
      if (state) Y.applyUpdate(current, state);
    }
    insertionIndex(ydocToJson(current).content ?? [], place);
  }
  const connection = await deps.hocuspocus.openDirectConnection(documentName, { projectId, user });
  try {
    const doc = connection.document;
    if (!doc) throw new RequestError(500, "Document unavailable");
    await saveBeforeAddition(deps.db, { projectId, userId: user.id, doc }, () =>
      deps.takeAuthors(documentName),
    );
    await connection.transact((live) => appendToNote(live, blocks, place, user.id));
    lastAdditions.set(projectId, noteFingerprint(doc));
    await deps.db.activity.create({
      data: {
        projectId,
        userId: user.id,
        type: "note.appended",
        payload: { via: "mcp", token: tokenName, tool: "append_to_note" },
      },
    });
  } finally {
    // Stores the note: who reads it after this answer finds the new text.
    await connection.disconnect();
  }
  const added = jsonToMarkdown({ type: "doc", content: blocks });
  send(res, 200, {
    ...place,
    addedCharacters: added.length,
    added: preview(added, ADDED_PREVIEW),
  });
}

interface Dependencies {
  db: PrismaClient;
  hocuspocus: Hocuspocus<AuthContext>;
  getSession: SessionFetcher;
  checkNoteToken: NoteTokenChecker;
  allowedOrigin: string;
  /** Authors seen on a live document since its last version (shared with the change hook). */
  takeAuthors: (documentName: string) => string[];
}

/** WebSocket close event for a connection whose session was ended by an administrator. */
const SESSION_ENDED = { code: 4401, reason: "Unauthorized" };

/**
 * Write operations that need the live document: saving a manual version and restoring one, and the
 * text an AI client adds to a note (`handleAppend`, which shows a token). For versions the web app
 * forwards the user's session cookie, so access is checked exactly like a WebSocket connection.
 * Also the request that closes the connections of a signed-out person (`handleDisconnect`).
 * Returns false when the request is not one of these routes.
 */
export async function handleInternalRequest(
  req: IncomingMessage,
  res: ServerResponse,
  deps: Dependencies,
): Promise<boolean> {
  const url = new URL(req.url ?? "/", "http://internal");
  const disconnect = DISCONNECT_ROUTE.exec(url.pathname);
  if (disconnect) {
    try {
      await handleDisconnect(req, res, decodeURIComponent(disconnect[1]!), deps);
    } catch (error) {
      if (error instanceof RequestError) send(res, error.status, { error: error.message });
      else {
        console.error(error);
        send(res, 500, { error: "Internal error" });
      }
    }
    return true;
  }
  const append = APPEND_ROUTE.exec(url.pathname);
  if (append) {
    try {
      await handleAppend(req, res, append[1]!, deps);
    } catch (error) {
      if (error instanceof RequestError) send(res, error.status, { error: error.message });
      else if (error instanceof NoteMarkdownError || error instanceof PlaceError) {
        send(res, 400, { error: error.message });
      } else if (error instanceof ZodError) {
        const issues = error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ");
        send(res, 400, { error: `Invalid input: ${issues}` });
      } else {
        console.error(error);
        send(res, 500, { error: "Internal error" });
      }
    }
    return true;
  }
  const match = ROUTE.exec(url.pathname);
  if (!match) return false;

  try {
    if (req.method !== "POST") throw new RequestError(405, "Method not allowed");
    const [, projectId, versionId] = match as unknown as [string, string, string | undefined];
    const documentName = noteDocumentName(projectId);
    const auth = await authenticate({
      documentName,
      cookie: req.headers.cookie ?? null,
      origin: null,
      clientIp: firstHeader(req.headers["x-forwarded-for"]),
      allowedOrigin: deps.allowedOrigin,
      db: deps.db,
      getSession: deps.getSession,
    }).catch(() => {
      throw new RequestError(401, "Unauthorized");
    });
    const body = await readJson(req);

    const connection = await deps.hocuspocus.openDirectConnection(documentName, auth);
    try {
      const doc = connection.document;
      if (!doc) throw new RequestError(500, "Document unavailable");

      if (!versionId) {
        const { label } = versionCreateSchema.parse(body);
        const created = await createVersion(deps.db, {
          projectId,
          doc,
          reason: "manual",
          authors: deps.takeAuthors(documentName),
          userId: auth.user.id,
          label,
        });
        send(res, 201, created);
        return true;
      }

      const version = await deps.db.noteVersion.findFirst({
        where: { id: versionId, projectId },
        select: { json: true },
      });
      if (!version) throw new RequestError(404, "Version not found");

      // Non-destructive: the current content is kept as a version before it is replaced.
      const safety = await createVersion(deps.db, {
        projectId,
        doc,
        reason: "pre_restore",
        authors: deps.takeAuthors(documentName),
        userId: auth.user.id,
      });
      await connection.transact((live) => {
        replaceNoteContent(live, version.json as Parameters<typeof replaceNoteContent>[1]);
      });
      await deps.db.activity.create({
        data: {
          projectId,
          userId: auth.user.id,
          type: "version.restored",
          payload: { versionId, preRestoreVersionId: safety.id },
        },
      });
      send(res, 200, { preRestoreVersionId: safety.id });
    } finally {
      await connection.disconnect();
    }
  } catch (error) {
    if (error instanceof RequestError) send(res, error.status, { error: error.message });
    else if (error instanceof ZodError) send(res, 400, { error: "Invalid input" });
    else {
      console.error(error);
      send(res, 500, { error: "Internal error" });
    }
  }
  return true;
}
