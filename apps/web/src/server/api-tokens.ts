import type { PrismaClient } from "@jakab/db";
import { API_TOKEN_SCOPES, type ApiTokenCreateInput, type ApiTokenScope } from "@jakab/shared";
import { createHash, randomBytes } from "node:crypto";
import { HttpError, notFound } from "./errors";

/** Marks a string as one of ours, so a leaked one is recognisable (and secret scanners can). */
const TOKEN_PREFIX = "jkb_";
const SHOWN_CHARACTERS = TOKEN_PREFIX.length + 6;
const DAY = 86_400_000;
/** `lastUsedAt` is only precise to this: a busy client must not write on every call. */
const LAST_USED_PRECISION = 60_000;

/** The token is 256 random bits, so a plain fast hash is enough: there is nothing to guess. */
export const hashApiToken = (token: string) => createHash("sha256").update(token).digest("hex");

const tokenSelect = {
  id: true,
  name: true,
  prefix: true,
  scopes: true,
  expiresAt: true,
  lastUsedAt: true,
  createdAt: true,
} as const;

/** One person's own tokens, without anything that would let somebody use them. */
export const listApiTokens = (db: PrismaClient, userId: string) =>
  db.apiToken.findMany({ where: { userId }, select: tokenSelect, orderBy: { createdAt: "asc" } });

/**
 * Creates a token for an administrator. The returned `token` is the only copy of the secret there
 * will ever be.
 *
 * The account row is locked while its role is checked, so a demotion, deactivation or password
 * reset happening at the same moment cannot leave a token behind (they revoke inside their own
 * transaction, which locks the same row).
 */
export function createApiToken(db: PrismaClient, userId: string, input: ApiTokenCreateInput) {
  const token = TOKEN_PREFIX + randomBytes(32).toString("base64url");
  return db.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT id FROM "user" WHERE id = ${userId} FOR UPDATE`;
    const user = await tx.user.findUnique({
      where: { id: userId },
      select: { role: true, deactivatedAt: true, mustChangePassword: true },
    });
    if (!user || user.role !== "admin" || user.deactivatedAt || user.mustChangePassword) {
      throw new HttpError(403, "Forbidden");
    }
    const created = await tx.apiToken.create({
      data: {
        userId,
        name: input.name,
        scopes: input.scopes,
        tokenHash: hashApiToken(token),
        prefix: token.slice(0, SHOWN_CHARACTERS),
        expiresAt:
          input.expiresInDays === null ? null : new Date(Date.now() + input.expiresInDays * DAY),
      },
      select: tokenSelect,
    });
    return { ...created, token };
  });
}

/** Revokes one of a person's own tokens; it stops working with the very next request. */
export async function revokeApiToken(db: PrismaClient, userId: string, tokenId: string) {
  const { count } = await db.apiToken.deleteMany({ where: { id: tokenId, userId } });
  if (count === 0) throw notFound("Token");
}

/** Who a request with a valid token acts as. */
export interface TokenActor {
  /** The person the token belongs to. */
  id: string;
  /** Always "member": a token never carries administrator rights. */
  role: "member";
  tokenId: string;
  tokenName: string;
  scopes: ApiTokenScope[];
}

const invalidToken = () => new HttpError(401, "Invalid or expired token");

/**
 * Authenticates a request by its `Authorization: Bearer` token, with the same barriers as a
 * session (`route()`): the account must be active and past any forced password change. On top of
 * those, the workspace switch must be on and the owner must still be an administrator, and a
 * request from a web page of another origin is refused (DNS rebinding). Cookies are never read.
 */
export async function authenticateApiToken(
  db: PrismaClient,
  req: Request,
  { origin, now = new Date() }: { origin: string; now?: Date },
): Promise<TokenActor> {
  const sent = req.headers.get("origin");
  if (sent !== null && sent !== origin) throw new HttpError(403, "Cross-origin request refused");

  const token = /^Bearer +(\S+)$/i.exec(req.headers.get("authorization") ?? "")?.[1];
  if (!token?.startsWith(TOKEN_PREFIX)) throw invalidToken();

  const found = await db.apiToken.findUnique({
    where: { tokenHash: hashApiToken(token) },
    select: {
      id: true,
      name: true,
      scopes: true,
      expiresAt: true,
      lastUsedAt: true,
      user: { select: { id: true, role: true, deactivatedAt: true, mustChangePassword: true } },
    },
  });
  if (!found || (found.expiresAt && found.expiresAt <= now)) throw invalidToken();

  const { user } = found;
  if (user.deactivatedAt) throw new HttpError(403, "Account deactivated");
  if (user.mustChangePassword) {
    throw new HttpError(403, "Choose a new password first", "password_change_required");
  }
  if (user.role !== "admin") throw new HttpError(403, "Forbidden");
  const workspace = await db.workspace.findUnique({
    where: { id: "default" },
    select: { aiAccessEnabled: true },
  });
  if (!workspace?.aiAccessEnabled) {
    throw new HttpError(403, "AI access is turned off", "ai_access_disabled");
  }

  if (!found.lastUsedAt || now.getTime() - found.lastUsedAt.getTime() >= LAST_USED_PRECISION) {
    // `updateMany`: a token revoked in the meantime is simply not there any more.
    await db.apiToken.updateMany({ where: { id: found.id }, data: { lastUsedAt: now } });
  }

  return {
    id: user.id,
    role: "member",
    tokenId: found.id,
    tokenName: found.name,
    scopes: API_TOKEN_SCOPES.filter((s) => found.scopes.includes(s)),
  };
}
