import type { PrismaClient } from "@jakab/db";
import { parseNoteDocumentName } from "@jakab/editor";

interface CollabUser {
  id: string;
  name: string;
  color: string;
}

export interface AuthContext {
  user: CollabUser;
  projectId: string;
}

/** `clientIp` is the caller's address as the reverse proxy reported it (`x-forwarded-for`). */
export type SessionFetcher = (
  cookie: string,
  clientIp?: string | null,
) => Promise<{
  user?: {
    id: string;
    name: string;
    avatarColor?: string;
    role?: string;
    deactivatedAt?: string | null;
    mustChangePassword?: boolean;
  };
} | null>;

/** How long the web app may take to answer a session check before the connection is refused. */
const SESSION_CHECK_TIMEOUT_MS = 10_000;

/**
 * Validates the browser session by asking the web app (single source of truth for auth). The
 * caller's address is passed along: without it the web app cannot tell callers apart and counts
 * every check in one shared rate-limit bucket, which anybody could then exhaust.
 */
export const fetchSessionFromWeb =
  (webUrl: string): SessionFetcher =>
  async (cookie, clientIp) => {
    const res = await fetch(`${webUrl}/api/auth/get-session`, {
      headers: { cookie, ...(clientIp ? { "x-forwarded-for": clientIp } : {}) },
      // A web app that hangs must not keep the connection (and its socket) waiting forever.
      signal: AbortSignal.timeout(SESSION_CHECK_TIMEOUT_MS),
    });
    if (!res.ok) return null;
    return (await res.json()) as Awaited<ReturnType<SessionFetcher>>;
  };

export type NoteTokenCheck =
  { ok: true; user: CollabUser; tokenName: string } | { ok: false; status: number; error: string };
export type NoteTokenChecker = (authorization: string) => Promise<NoteTokenCheck>;

/**
 * Asks the web app whether an AI client's token may add text to notes. Like sessions, tokens are
 * judged by the web app alone, so that revoking one works at once.
 */
export const checkNoteTokenWithWeb =
  (webUrl: string): NoteTokenChecker =>
  async (authorization) => {
    const res = await fetch(`${webUrl}/api/internal/note-access`, {
      headers: { authorization },
      signal: AbortSignal.timeout(SESSION_CHECK_TIMEOUT_MS),
    });
    const body = (await res.json()) as {
      user?: CollabUser;
      tokenName?: string;
      error?: string;
    };
    if (res.ok && body.user?.id && body.tokenName) {
      return { ok: true, user: body.user, tokenName: body.tokenName };
    }
    return { ok: false, status: res.ok ? 502 : res.status, error: body.error ?? "Refused" };
  };

export async function authenticate(params: {
  documentName: string;
  cookie: string | null;
  origin: string | null;
  /** `x-forwarded-for` of the request, as set by the reverse proxy. */
  clientIp?: string | null;
  allowedOrigin: string;
  db: PrismaClient;
  getSession: SessionFetcher;
}): Promise<AuthContext> {
  const { documentName, cookie, origin, clientIp, allowedOrigin, db, getSession } = params;

  if (origin !== null && origin !== allowedOrigin) throw new Error("Origin not allowed");

  const projectId = parseNoteDocumentName(documentName);
  if (!projectId) throw new Error("Unknown document");
  if (!cookie) throw new Error("Not authenticated");

  const session = await getSession(cookie, clientIp);
  if (!session?.user) throw new Error("Not authenticated");
  // Deactivating deletes the sessions; one created at that very moment stops here.
  if (session.user.deactivatedAt) throw new Error("Account deactivated");
  // A temporary password (set by an administrator) opens nothing until it is replaced.
  if (session.user.mustChangePassword) throw new Error("Password change required");

  const project = await db.project.findUnique({ where: { id: projectId }, select: { id: true } });
  if (!project) throw new Error("Project not found");

  const { id, name, avatarColor } = session.user;
  return { projectId, user: { id, name, color: avatarColor ?? "#6366f1" } };
}
