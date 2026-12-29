import type { PrismaClient } from "@jakab/db";
import { NOTE_APPEND_MAX_BODY } from "@jakab/shared";
import { createMcpHandler } from "@modelcontextprotocol/server";
import { authenticateApiToken } from "../api-tokens";
import { HttpError, TooManyRequests } from "../errors";
import { limiterFor, LIMITS } from "../rate-limit";
import { createJakabServer } from "./server";

/** The tools take a few short arguments, apart from the text added to a note. */
const MAX_BODY = 64 * 1024;

export function refusal(error: unknown) {
  const known = error instanceof HttpError ? error : null;
  if (!known) console.error(error);
  const headers: Record<string, string> = { "Cache-Control": "no-store" };
  if (known?.status === 401) headers["WWW-Authenticate"] = "Bearer";
  if (known instanceof TooManyRequests) headers["Retry-After"] = String(known.retryAfterSeconds);
  return Response.json(
    { error: known?.message ?? "Internal error", ...(known?.code && { code: known.code }) },
    { status: known?.status ?? 500, headers },
  );
}

/**
 * Serves one MCP request (Streamable HTTP, stateless): every request shows its token and is
 * checked against the database, so a revoked token stops working at once. Nothing stays open:
 * no sessions, no subscriptions.
 */
export async function handleMcpRequest(
  db: PrismaClient,
  req: Request,
  { origin }: { origin: string },
): Promise<Response> {
  try {
    const actor = await authenticateApiToken(db, req, { origin });
    const { allowed, retryAfterMs } = limiterFor(LIMITS.mcp).hit(actor.tokenId);
    if (!allowed) throw new TooManyRequests(Math.max(1, Math.ceil(retryAfterMs / 1000)));
    if (!actor.scopes.includes("read")) throw new HttpError(403, "This token cannot read");

    const handler = createMcpHandler(() => createJakabServer(db, actor, req), {
      maxSubscriptions: 0,
      maxRequestBodySize: actor.scopes.includes("notes") ? NOTE_APPEND_MAX_BODY : MAX_BODY,
      // 2025-era clients are served too, one request at a time.
      legacy: "stateless",
      onerror: (error) => console.warn("MCP:", error.message),
    });
    const response = await handler.fetch(req);
    response.headers.set("Cache-Control", "no-store");
    return response;
  } catch (error) {
    return refusal(error);
  }
}

/**
 * Tells the collab server who a token is, when it is asked to add text to a note with it: the same
 * checks as the MCP endpoint, plus the permission to write in notes.
 */
export async function handleNoteAccess(
  db: PrismaClient,
  req: Request,
  { origin }: { origin: string },
): Promise<Response> {
  try {
    const actor = await authenticateApiToken(db, req, { origin });
    if (!actor.scopes.includes("notes")) {
      throw new HttpError(403, "This token cannot add to notes");
    }
    const { allowed, retryAfterMs } = limiterFor(LIMITS.noteAccess).hit(actor.tokenId);
    if (!allowed) throw new TooManyRequests(Math.max(1, Math.ceil(retryAfterMs / 1000)));
    const { name, avatarColor } = await db.user.findUniqueOrThrow({
      where: { id: actor.id },
      select: { name: true, avatarColor: true },
    });
    return Response.json(
      { user: { id: actor.id, name, color: avatarColor }, tokenName: actor.tokenName },
      { headers: { "Cache-Control": "no-store" } },
    );
  } catch (error) {
    return refusal(error);
  }
}
