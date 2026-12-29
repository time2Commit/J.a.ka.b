import { createPrismaClient } from "@jakab/db";
import { apiTokenCreateSchema } from "@jakab/shared";
import { createHash } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  authenticateApiToken,
  createApiToken,
  hashApiToken,
  listApiTokens,
  revokeApiToken,
} from "./api-tokens";
import { createUser, resetUserPassword, updateUser } from "./users";

const prisma = createPrismaClient();
const run = `t${Date.now().toString(36)}`;
const fakeHash = async (password: string) => `hashed:${password}`;
const ORIGIN = "http://localhost:3000";
let actingAdmin: string;
let switchBefore = false;

let people = 0;
const person = async (role: "admin" | "member") =>
  (
    await createUser(
      prisma,
      {
        name: "Owner",
        email: `owner${++people}.${run}@example.com`,
        password: "password456",
        role,
      },
      fakeHash,
    )
  ).id;

const input = (over: object = {}) => apiTokenCreateSchema.parse({ name: "Laptop", ...over });
const setSwitch = (aiAccessEnabled: boolean) =>
  prisma.workspace.upsert({
    where: { id: "default" },
    update: { aiAccessEnabled },
    create: { aiAccessEnabled },
  });
const request = (headers: Record<string, string>) =>
  new Request(`${ORIGIN}/api/mcp`, { method: "POST", headers });
const authenticate = (token: string, headers: Record<string, string> = {}, now?: Date) =>
  authenticateApiToken(prisma, request({ authorization: `Bearer ${token}`, ...headers }), {
    origin: ORIGIN,
    ...(now && { now }),
  });

beforeAll(async () => {
  switchBefore =
    (await prisma.workspace.findUnique({ where: { id: "default" } }))?.aiAccessEnabled ?? false;
  actingAdmin = await person("admin");
});
beforeEach(async () => {
  await setSwitch(true);
});
afterAll(async () => {
  await setSwitch(switchBefore);
  await prisma.user.deleteMany({ where: { email: { endsWith: `.${run}@example.com` } } });
  await prisma.$disconnect();
});

describe("apiTokenCreateSchema", () => {
  it("always grants read, in a fixed order and once", () => {
    expect(input().scopes).toEqual(["read"]);
    expect(input({ scopes: ["notes", "write", "notes"] }).scopes).toEqual([
      "read",
      "write",
      "notes",
    ]);
    expect(input().expiresInDays).toBeNull();
  });

  it("refuses unknown permissions, lifetimes and empty names", () => {
    for (const over of [{ scopes: ["admin"] }, { expiresInDays: 7 }, { name: "  " }]) {
      expect(() => input(over)).toThrow();
    }
  });
});

describe("createApiToken", () => {
  it("stores only the SHA-256 of the secret and never lists it", async () => {
    const owner = await person("admin");
    const created = await createApiToken(prisma, owner, input({ expiresInDays: 30 }));
    expect(created.token).toMatch(/^jkb_[A-Za-z0-9_-]{43}$/);
    expect(created.token.startsWith(created.prefix)).toBe(true);
    expect(created.prefix).toHaveLength(10);

    const row = await prisma.apiToken.findUniqueOrThrow({ where: { id: created.id } });
    expect(row.tokenHash).toBe(createHash("sha256").update(created.token).digest("hex"));
    expect(row.tokenHash).toBe(hashApiToken(created.token));
    expect(JSON.stringify(row)).not.toContain(created.token);
    expect(created.expiresAt!.getTime()).toBeGreaterThan(Date.now() + 29 * 86_400_000);

    const listed = await listApiTokens(prisma, owner);
    expect(listed).toHaveLength(1);
    expect(JSON.stringify(listed)).not.toContain(created.token);
    expect(JSON.stringify(listed)).not.toContain(row.tokenHash);
  });

  it("is for active administrators without a temporary password", async () => {
    const member = await person("member");
    const temporary = await person("admin");
    await prisma.user.update({ where: { id: temporary }, data: { mustChangePassword: true } });
    const gone = await person("admin");
    await prisma.user.update({ where: { id: gone }, data: { deactivatedAt: new Date() } });
    for (const userId of [member, temporary, gone]) {
      await expect(createApiToken(prisma, userId, input())).rejects.toMatchObject({ status: 403 });
      expect(await listApiTokens(prisma, userId)).toEqual([]);
    }
  });
});

describe("authenticateApiToken", () => {
  it("acts as the owner with a member's rights and records the use", async () => {
    const owner = await person("admin");
    const { id, token } = await createApiToken(prisma, owner, input({ scopes: ["write"] }));
    const now = new Date();
    await expect(authenticate(token, {}, now)).resolves.toEqual({
      id: owner,
      role: "member",
      tokenId: id,
      tokenName: "Laptop",
      scopes: ["read", "write"],
    });
    const used = () => prisma.apiToken.findUniqueOrThrow({ where: { id } });
    expect((await used()).lastUsedAt).toEqual(now);
    // Calls close together do not write again.
    await authenticate(token, { origin: ORIGIN }, new Date(now.getTime() + 1000));
    expect((await used()).lastUsedAt).toEqual(now);
  });

  it("refuses a missing, malformed or unknown token", async () => {
    const owner = await person("admin");
    const { token } = await createApiToken(prisma, owner, input());
    const headers: Record<string, string>[] = [
      {},
      { authorization: token },
      { authorization: `Basic ${token}` },
      { authorization: `Bearer ${token}x` },
      { authorization: "Bearer jkb_" },
      { cookie: `better-auth.session_token=${token}` },
    ];
    for (const h of headers) {
      await expect(
        authenticateApiToken(prisma, request(h), { origin: ORIGIN }),
      ).rejects.toMatchObject({ status: 401 });
    }
  });

  it("refuses an expired or revoked token", async () => {
    const owner = await person("admin");
    const { id, token, expiresAt } = await createApiToken(
      prisma,
      owner,
      input({ expiresInDays: 30 }),
    );
    await expect(authenticate(token, {}, expiresAt!)).rejects.toMatchObject({ status: 401 });
    // Nobody revokes a token of somebody else.
    await expect(revokeApiToken(prisma, actingAdmin, id)).rejects.toMatchObject({ status: 404 });
    await expect(authenticate(token)).resolves.toMatchObject({ id: owner });
    await revokeApiToken(prisma, owner, id);
    await expect(authenticate(token)).rejects.toMatchObject({ status: 401 });
  });

  it("refuses a request from a web page of another origin", async () => {
    const { token } = await createApiToken(prisma, await person("admin"), input());
    await expect(authenticate(token, { origin: "http://evil.example" })).rejects.toMatchObject({
      status: 403,
    });
  });

  it("refuses everything while the workspace switch is off", async () => {
    const { token } = await createApiToken(prisma, await person("admin"), input());
    await setSwitch(false);
    await expect(authenticate(token)).rejects.toMatchObject({
      status: 403,
      code: "ai_access_disabled",
    });
    await setSwitch(true);
    await expect(authenticate(token)).resolves.toBeDefined();
  });

  it.each([
    ["deactivated", { deactivatedAt: new Date() }],
    ["holding a temporary password", { mustChangePassword: true }],
    ["no longer an administrator", { role: "member" as const }],
  ])("refuses an owner who is %s, even if the token survived", async (_label, data) => {
    const owner = await person("admin");
    const { token } = await createApiToken(prisma, owner, input());
    await prisma.user.update({ where: { id: owner }, data });
    await expect(authenticate(token)).rejects.toMatchObject({ status: 403 });
  });
});

describe("account changes revoke the tokens", () => {
  const owner = async () => {
    const id = await person("admin");
    const { token } = await createApiToken(prisma, id, input());
    return { id, token };
  };
  const tokensOf = async (userId: string) => (await listApiTokens(prisma, userId)).length;

  it("on demotion to member, and they do not come back with the role", async () => {
    const { id, token } = await owner();
    await updateUser(prisma, actingAdmin, id, { name: "Renamed" });
    expect(await tokensOf(id)).toBe(1);
    await updateUser(prisma, actingAdmin, id, { role: "member" });
    expect(await tokensOf(id)).toBe(0);
    await updateUser(prisma, actingAdmin, id, { role: "admin" });
    await expect(authenticate(token)).rejects.toMatchObject({ status: 401 });
  });

  it("on deactivation", async () => {
    const { id } = await owner();
    await updateUser(prisma, actingAdmin, id, { active: false });
    expect(await tokensOf(id)).toBe(0);
  });

  it("on a password reset", async () => {
    const { id } = await owner();
    await resetUserPassword(prisma, actingAdmin, id, "hashed:temporary-1");
    expect(await tokensOf(id)).toBe(0);
  });
});
