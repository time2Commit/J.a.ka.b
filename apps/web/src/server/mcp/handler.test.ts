import { createPrismaClient, type PrismaClient } from "@jakab/db";
import { DEFAULT_CALENDAR_ID } from "@jakab/db/defaults";
import { apiTokenCreateSchema, cardCreateSchema } from "@jakab/shared";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApiToken, revokeApiToken } from "../api-tokens";
import { createCard } from "../cards";
import { createProject } from "../projects";
import { handleMcpRequest, handleNoteAccess } from "./handler";

const prisma = createPrismaClient();
// Test files share the database and `api-tokens.test.ts` turns the workspace switch on and off:
// this client sees the settings it needs without writing them.
const settings = { aiAccessEnabled: true, timeZone: "Europe/Rome" };
const db = prisma.$extends({
  query: {
    workspace: {
      findUnique: async ({ args, query }) => ({ ...(await query(args)), ...settings }),
    },
  },
}) as unknown as PrismaClient; // An extended client has the same models, only another type.

const run = `mcp${Date.now().toString(36)}`;
const ORIGIN = "http://localhost:3000";
const URL_ = new URL(`${ORIGIN}/api/mcp`);
let adminId: string;
let statusId: string;
let token: string;
let projectId: string;

const newToken = () =>
  createApiToken(prisma, adminId, apiTokenCreateSchema.parse({ name: `Client ${run}` }));

async function connect(
  bearer = token,
  options: ConstructorParameters<typeof Client>[1] = undefined,
) {
  const client = new Client({ name: "test", version: "1.0.0" }, options);
  await client.connect(
    new StreamableHTTPClientTransport(URL_, {
      fetch: (input, init) => handleMcpRequest(db, new Request(input, init), { origin: ORIGIN }),
      requestInit: { headers: { authorization: `Bearer ${bearer}` } },
    }),
  );
  return client;
}

async function call(name: string, args: Record<string, unknown> = {}) {
  const client = await connect();
  const result = await client.callTool({ name, arguments: args });
  await client.close();
  const [first] = result.content;
  return {
    isError: result.isError === true,
    text: first?.type === "text" ? first.text : "",
    // Test data: the shape is checked by the assertions.
    data: result.structuredContent as any, // eslint-disable-line @typescript-eslint/no-explicit-any
  };
}

beforeAll(async () => {
  await prisma.workspace.upsert({ where: { id: "default" }, update: {}, create: {} });
  adminId = (
    await prisma.user.create({
      data: { id: `u-${run}`, name: `Ada ${run}`, email: `ada.${run}@example.com`, role: "admin" },
    })
  ).id;
  statusId = (
    await prisma.status.create({ data: { name: `Mcp ${run}`, color: "#123456", order: 97 } })
  ).id;
  ({ token } = await newToken());

  const { card } = await createCard(
    prisma,
    cardCreateSchema.parse({
      projectName: `Orchard ${run}`,
      statusId,
      start: "2031-05-10T07:00:00.000Z",
      end: "2031-05-10T09:00:00.000Z",
      allDay: false,
    }),
    adminId,
  );
  projectId = card.projectId;
  await createCard(
    prisma,
    cardCreateSchema.parse({
      projectId,
      start: "2031-05-12T00:00:00.000Z",
      end: "2031-05-13T00:00:00.000Z",
      allDay: true,
    }),
    adminId,
  );
  await prisma.noteDocument.update({
    where: { projectId },
    data: {
      json: {
        type: "doc",
        content: [
          { type: "paragraph", content: [{ type: "text", text: "Prune the apple trees" }] },
          {
            type: "paragraph",
            content: [{ type: "text", text: "x".repeat(25_000) }],
          },
          { type: "fileEmbed", attrs: { attachmentId: "a1", name: "map.pdf" } },
        ],
      },
    },
  });
});

afterAll(async () => {
  await prisma.project.deleteMany({ where: { name: { contains: run } } });
  await prisma.status.deleteMany({ where: { id: statusId } });
  await prisma.user.deleteMany({ where: { id: adminId } });
  await prisma.$disconnect();
});

describe("MCP endpoint", () => {
  it("lists only tools that read, to clients of both protocol generations", async () => {
    for (const options of [undefined, { versionNegotiation: { mode: "auto" as const } }]) {
      const client = await connect(token, options);
      const { tools } = await client.listTools();
      expect(tools.map((t) => t.name).sort()).toEqual([
        "find_projects",
        "get_project",
        "get_workspace",
        "list_cards",
        "list_external_events",
        "list_reference",
        "list_unscheduled",
        "read_note",
      ]);
      expect(tools.every((t) => t.annotations?.readOnlyHint === true)).toBe(true);
      expect(client.getNegotiatedProtocolVersion()).toBe(options ? "2026-07-28" : "2025-11-25");
      await client.close();
    }
  });

  it("answers about the workspace and its reference data", async () => {
    const info = await call("get_workspace");
    expect(info.data).toMatchObject({ timeZone: "Europe/Rome" });
    expect(info.text).toContain(info.data.today);
    const reference = await call("list_reference");
    expect(reference.data.people).toContainEqual({ id: adminId, name: `Ada ${run}` });
    expect(reference.data.calendars.map((c: { id: string }) => c.id)).toContain(
      DEFAULT_CALENDAR_ID,
    );
    expect(JSON.stringify(reference.data)).not.toContain("@example.com");
  });

  it("lists cards of a range in workspace time, filtered and paginated", async () => {
    const all = await call("list_cards", {
      from: "2031-05-10",
      to: "2031-05-12",
      project: `orchard ${run}`,
    });
    expect(all.data.total).toBe(2);
    expect(all.data.cards[0]).toMatchObject({
      projectId,
      start: "2031-05-10T09:00",
      end: "2031-05-10T11:00",
      startUtc: "2031-05-10T07:00:00.000Z",
    });
    expect(all.data.cards[1]).toMatchObject({
      allDay: true,
      start: "2031-05-12",
      end: "2031-05-12",
    });

    const page = await call("list_cards", {
      from: "2031-05-10",
      to: "2031-05-12",
      statusId,
      limit: 1,
    });
    expect(page.data).toMatchObject({ total: 2, nextOffset: 1 });

    const none = await call("list_cards", {
      from: "2031-05-11",
      to: "2031-05-11",
      project: projectId,
    });
    expect(none.data.total).toBe(0);
  });

  it("says what is wrong with a range or an argument", async () => {
    const backwards = await call("list_cards", { from: "2031-05-12", to: "2031-05-10" });
    expect(backwards).toMatchObject({ isError: true });
    expect(backwards.text).toContain("Invalid range");
    const invalid = await call("list_external_events", { from: "soon", to: "2031-05-10" });
    expect(invalid.isError).toBe(true);
  });

  it("finds and describes a project, and never guesses its name", async () => {
    const found = await call("find_projects", { query: `orchard ${run}` });
    expect(found.data.byName[0]).toMatchObject({ id: projectId });

    const project = await call("get_project", { project: projectId });
    expect(project.data).toMatchObject({ name: `Orchard ${run}`, totalCards: 2, archived: false });
    expect(project.data.note).toMatchObject({ truncated: true, files: ["map.pdf"] });
    expect(project.data.note.markdown).toHaveLength(4_000);

    const vague = await call("get_project", { project: `Orcharb ${run}` });
    expect(vague.isError).toBe(true);
    expect(vague.text).toContain(projectId);
  });

  it("reads a long note in parts", async () => {
    const first = await call("read_note", { project: projectId });
    expect(first.data.markdown.startsWith("Prune the apple trees")).toBe(true);
    expect(first.data.nextOffset).toBe(20_000);
    const rest = await call("read_note", { project: projectId, offset: first.data.nextOffset });
    expect(rest.data.nextOffset).toBeUndefined();
    expect(first.data.markdown.length + rest.data.markdown.length).toBe(first.data.length);
  });

  it("lists the events of external sources, marked by their calendar", async () => {
    const calendar = await prisma.calendar.create({
      data: {
        name: `Feed ${run}`,
        color: "#123456",
        kind: "source",
        order: 90,
        externalEvents: {
          create: {
            externalId: "one",
            title: "An arrival",
            start: new Date("2031-06-01T00:00:00Z"),
            end: new Date("2031-06-02T00:00:00Z"),
            allDay: true,
          },
        },
      },
    });
    const events = await call("list_external_events", {
      from: "2031-06-01",
      to: "2031-06-01",
      calendarId: calendar.id,
    });
    await prisma.calendar.delete({ where: { id: calendar.id } });
    expect(events.data).toMatchObject({
      total: 1,
      events: [{ title: "An arrival", start: "2031-06-01", end: "2031-06-01" }],
    });
  });

  it("lists projects still to schedule", async () => {
    const idle = await createProject(
      prisma,
      { name: `Idle ${run}`, folderId: null, templateId: null },
      adminId,
    );
    const { card } = await createCard(
      prisma,
      cardCreateSchema.parse({
        projectName: `Done ${run}`,
        statusId,
        start: "2020-05-12T00:00:00.000Z",
        end: "2020-05-13T00:00:00.000Z",
        allDay: true,
      }),
      adminId,
    );
    const names: string[] = [];
    const ends = new Map<string, string>();
    for (let offset: number | undefined = 0; offset !== undefined;) {
      const page = await call("list_unscheduled", { limit: 100, offset });
      for (const p of page.data.projects) {
        names.push(p.id);
        ends.set(p.id, p.lastCardEnd);
      }
      offset = page.data.nextOffset;
    }
    expect(names).toContain(idle.id);
    expect(ends.get(card.projectId)).toBe("2020-05-12");
  });
});

describe("MCP access", () => {
  const post = (headers: Record<string, string>, origin = ORIGIN) =>
    handleMcpRequest(
      db,
      new Request(URL_, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
          ...headers,
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
      }),
      { origin },
    );

  it("refuses requests without a token, with a cookie only, or from another origin", async () => {
    const anonymous = await post({ cookie: "better-auth.session_token=x" });
    expect(anonymous.status).toBe(401);
    expect(anonymous.headers.get("www-authenticate")).toBe("Bearer");
    const foreign = await post({
      authorization: `Bearer ${token}`,
      origin: "http://evil.example",
    });
    expect(foreign.status).toBe(403);
  });

  it("refuses a token that may not read, and one that was revoked", async () => {
    const mute = await newToken();
    await prisma.apiToken.update({ where: { id: mute.id }, data: { scopes: ["notes"] } });
    expect((await post({ authorization: `Bearer ${mute.token}` })).status).toBe(403);

    const gone = await newToken();
    await revokeApiToken(prisma, adminId, gone.id);
    expect((await post({ authorization: `Bearer ${gone.token}` })).status).toBe(401);
  });

  it("offers adding to notes only to tokens allowed to, and says who they are", async () => {
    const writer = await createApiToken(
      prisma,
      adminId,
      apiTokenCreateSchema.parse({ name: `Notes ${run}`, scopes: ["notes"] }),
    );
    const client = await connect(writer.token);
    const names = (await client.listTools()).tools.map((t) => t.name);
    expect(names).toContain("append_to_note");
    expect(names).not.toContain("create_card");
    await client.close();

    const ask = (bearer: string) =>
      handleNoteAccess(
        db,
        new Request(`${ORIGIN}/api/internal/note-access`, {
          headers: { authorization: `Bearer ${bearer}` },
        }),
        { origin: ORIGIN },
      );
    const allowed = await ask(writer.token);
    expect(allowed.status).toBe(200);
    expect(await allowed.json()).toMatchObject({
      user: { id: adminId, name: `Ada ${run}` },
      tokenName: `Notes ${run}`,
    });
    expect((await ask(token)).status).toBe(403);
    expect((await ask("jkb_nope")).status).toBe(401);
  });

  it("lets a very long addition through, however the client escapes it", async () => {
    const writer = await createApiToken(
      prisma,
      adminId,
      apiTokenCreateSchema.parse({ name: `Long ${run}`, scopes: ["notes"] }),
    );
    // Every character as a six byte escape, as some clients send what is not ASCII.
    const append = async (bearer: string, length: number) => {
      const response = await handleMcpRequest(
        db,
        new Request(URL_, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            accept: "application/json, text/event-stream",
            authorization: `Bearer ${bearer}`,
          },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            method: "tools/call",
            params: {
              name: "append_to_note",
              arguments: { project: `missing ${run}`, markdown: "MARK" },
            },
          }).replace("MARK", "\\u00e0".repeat(length)),
        }),
        { origin: ORIGIN },
      );
      return { status: response.status, text: await response.text() };
    };
    // The tool runs: only the project is not there.
    const accepted = await append(writer.token, 500_000);
    expect(accepted.status).toBe(200);
    expect(accepted.text).toContain("No project has");
    const tooLong = await append(writer.token, 500_001);
    expect(tooLong.text).toContain("500000");
    // Tokens that cannot write in notes keep the small limit.
    expect((await append(token, 20_000)).status).toBe(413);
  });

  it("limits the requests of one token", async () => {
    const busy = await newToken();
    const headers = { authorization: `Bearer ${busy.token}` };
    let last = await post(headers);
    for (let i = 0; i < 120; i++) last = await post(headers);
    expect(last.status).toBe(429);
    expect(Number(last.headers.get("retry-after"))).toBeGreaterThan(0);
    expect((await post({ authorization: `Bearer ${token}` })).status).not.toBe(429);
  });

  it("counts every tool call of a batch", async () => {
    const batched = await newToken();
    const message = (id: number) => ({
      jsonrpc: "2.0",
      id,
      method: "tools/call",
      params: { name: "get_workspace", arguments: {} },
    });
    const send = async (count: number) => {
      const response = await handleMcpRequest(
        db,
        new Request(URL_, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            accept: "application/json, text/event-stream",
            authorization: `Bearer ${batched.token}`,
          },
          body: JSON.stringify(Array.from({ length: count }, (_, i) => message(i + 1))),
        }),
        { origin: ORIGIN },
      );
      return response.text();
    };
    expect(await send(100)).not.toContain("Too many requests");
    expect(await send(100)).toContain("Too many requests");
  });

  it("opens no stream that would outlive the token", async () => {
    const stream = await handleMcpRequest(
      db,
      new Request(URL_, {
        headers: { authorization: `Bearer ${token}`, accept: "text/event-stream" },
      }),
      { origin: ORIGIN },
    );
    expect(stream.status).toBe(405);
  });
});
