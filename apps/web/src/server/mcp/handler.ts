import type { PrismaClient } from "@jakab/db";
import { createMcpHandler } from "@modelcontextprotocol/server";
import { authenticateApiToken } from "../api-tokens";
import { HttpError, TooManyRequests } from "../errors";
import { limiterFor, LIMITS } from "../rate-limit";
import { createJakabServer } from "./server";

/** The tools take a few short arguments. */
const MAX_BODY = 64 * 1024;

function refusal(error: unknown) {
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

    const handler = createMcpHandler(() => createJakabServer(db, actor.tokenId), {
      maxSubscriptions: 0,
      maxRequestBodySize: MAX_BODY,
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
