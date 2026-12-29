import { createPrismaClient } from "@jakab/db";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createUser } from "./users";

let sessionUser: { id: string; role: string } = { id: "nobody", role: "member" };
vi.mock("../lib/session", () => ({
  getSession: async () => ({ user: sessionUser }),
}));

const prisma = createPrismaClient();
const run = `a${Date.now().toString(36)}`;
let adminId: string;
let memberId: string;
let switchBefore = false;

const request = (method: string, body?: unknown, headers: Record<string, string> = {}) =>
  new Request("http://localhost/api/ai-access", {
    method,
    headers: { ...(body !== undefined && { "content-type": "application/json" }), ...headers },
    ...(body !== undefined && { body: JSON.stringify(body) }),
  });
const params = (id: string) => ({ params: Promise.resolve({ id }) });
const none = { params: Promise.resolve({} as Record<string, never>) };
const routes = async () => ({
  access: await import("../app/api/ai-access/route"),
  tokens: await import("../app/api/ai-access/tokens/route"),
  token: await import("../app/api/ai-access/tokens/[id]/route"),
});

beforeAll(async () => {
  switchBefore =
    (await prisma.workspace.findUnique({ where: { id: "default" } }))?.aiAccessEnabled ?? false;
  const person = (name: string, role: "admin" | "member") =>
    createUser(
      prisma,
      { name, email: `${name.toLowerCase()}.${run}@example.com`, password: "password456", role },
      async (p) => `hashed:${p}`,
    );
  adminId = (await person("Carla", "admin")).id;
  memberId = (await person("Dario", "member")).id;
});

afterAll(async () => {
  await prisma.workspace.updateMany({ data: { aiAccessEnabled: switchBefore } });
  await prisma.user.deleteMany({ where: { email: { endsWith: `.${run}@example.com` } } });
  await prisma.$disconnect();
});

describe("AI access routes", () => {
  it("are for administrators only", async () => {
    sessionUser = { id: memberId, role: "member" };
    const { access, tokens, token } = await routes();
    const refused = await Promise.all([
      access.GET(request("GET"), none),
      access.PATCH(request("PATCH", { enabled: true }), none),
      tokens.POST(request("POST", { name: "Mine" }), none),
      token.DELETE(request("DELETE"), params("any")),
    ]);
    expect(refused.map((r) => r.status)).toEqual([403, 403, 403, 403]);
    expect(await prisma.apiToken.count({ where: { userId: memberId } })).toBe(0);
  });

  it("refuse a token in place of a session and a request from another origin", async () => {
    sessionUser = { id: adminId, role: "admin" };
    const { tokens } = await routes();
    const res = await tokens.POST(
      request("POST", { name: "Elsewhere" }, { origin: "http://evil.example" }),
      none,
    );
    expect(res.status).toBe(403);
    expect(await prisma.apiToken.count({ where: { userId: adminId } })).toBe(0);
  });

  it("turn the access on, create a token shown once, list it and revoke it", async () => {
    sessionUser = { id: adminId, role: "admin" };
    const { access, tokens, token } = await routes();
    expect((await access.PATCH(request("PATCH", { enabled: true }), none)).status).toBe(200);

    const res = await tokens.POST(request("POST", { name: "Laptop", scopes: ["notes"] }), none);
    expect(res.status).toBe(201);
    expect(res.headers.get("cache-control")).toBe("no-store");
    const created = (await res.json()) as { id: string; token: string; scopes: string[] };
    expect(created.scopes).toEqual(["read", "notes"]);

    const listed = await (await access.GET(request("GET"), none)).text();
    expect(listed).not.toContain(created.token);
    expect(JSON.parse(listed)).toMatchObject({ enabled: true, tokens: [{ id: created.id }] });

    expect((await token.DELETE(request("DELETE"), params(created.id))).status).toBe(200);
    expect((await token.DELETE(request("DELETE"), params(created.id))).status).toBe(404);
  });

  it("validate the input", async () => {
    sessionUser = { id: adminId, role: "admin" };
    const { access, tokens } = await routes();
    expect((await access.PATCH(request("PATCH", { enabled: "yes" }), none)).status).toBe(400);
    expect((await tokens.POST(request("POST", { name: "" }), none)).status).toBe(400);
  });
});
