import { createPrismaClient, type PrismaClient } from "@jakab/db";
import { apiTokenCreateSchema } from "@jakab/shared";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createApiToken } from "../api-tokens";
import { updateCard } from "../cards";
import { handleMcpRequest } from "./handler";

const prisma = createPrismaClient();
// Like `handler.test.ts`: the settings this client needs, without writing them.
const settings = { aiAccessEnabled: true, timeZone: "Europe/Rome" };
const db = prisma.$extends({
  query: {
    workspace: {
      findUnique: async ({ args, query }) => ({ ...(await query(args)), ...settings }),
    },
  },
}) as unknown as PrismaClient; // An extended client has the same models, only another type.

const run = `mcpw${Date.now().toString(36)}`;
const ORIGIN = "http://localhost:3000";
let adminId: string;
let statusId: string;
let token: string;
let readToken: string;

const newToken = async (scopes: ("write" | "notes")[]) =>
  (
    await createApiToken(
      prisma,
      adminId,
      apiTokenCreateSchema.parse({ name: `Client ${run}`, scopes }),
    )
  ).token;

async function connect(bearer: string) {
  const client = new Client({ name: "test", version: "1.0.0" });
  await client.connect(
    new StreamableHTTPClientTransport(new URL(`${ORIGIN}/api/mcp`), {
      fetch: (input, init) => handleMcpRequest(db, new Request(input, init), { origin: ORIGIN }),
      requestInit: { headers: { authorization: `Bearer ${bearer}` } },
    }),
  );
  return client;
}

async function call(name: string, args: Record<string, unknown>, bearer = token) {
  const client = await connect(bearer);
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

/** A card of a new project; the name is made unique. */
async function newCard(name: string, start: string, end?: string) {
  const made = await call("create_card", {
    newProjectName: `${name} ${run}`,
    statusId,
    start,
    ...(end && { end }),
  });
  expect(made.text).not.toContain("Invalid");
  return made.data.card as { id: string; projectId: string };
}

beforeAll(async () => {
  await prisma.workspace.upsert({ where: { id: "default" }, update: {}, create: {} });
  adminId = (
    await prisma.user.create({
      data: { id: `u-${run}`, name: `Ada ${run}`, email: `ada.${run}@example.com`, role: "admin" },
    })
  ).id;
  statusId = (
    await prisma.status.create({ data: { name: `Write ${run}`, color: "#123456", order: 96 } })
  ).id;
  readToken = await newToken([]);
});

// A token of its own for each test: together they would pass the requests of a minute.
beforeEach(async () => {
  token = await newToken(["write"]);
});

afterAll(async () => {
  await prisma.project.deleteMany({ where: { name: { contains: run } } });
  await prisma.template.deleteMany({ where: { name: { contains: run } } });
  await prisma.status.deleteMany({ where: { id: statusId } });
  await prisma.user.deleteMany({ where: { id: { contains: run } } });
  await prisma.$disconnect();
});

describe("MCP writes", () => {
  it("offers the writing tools only to tokens that may write", async () => {
    const writer = await connect(token);
    const { tools } = await writer.listTools();
    const writing = tools.filter((t) => !t.annotations?.readOnlyHint).map((t) => t.name);
    expect(writing.sort()).toEqual([
      "create_card",
      "create_project",
      "shift_project_cards",
      "update_card",
      "update_project",
    ]);
    expect(writer.getInstructions()).toContain("never deleted");
    await writer.close();

    const reader = await connect(readToken);
    expect((await reader.listTools()).tools.every((t) => t.annotations?.readOnlyHint)).toBe(true);
    expect(reader.getInstructions()).toContain("only read");
    await reader.close();
    const refused = await call("create_project", { name: `Sneaky ${run}` }, readToken).catch(
      (error: Error) => ({ isError: true, text: error.message }),
    );
    expect(refused.isError).toBe(true);
    expect(await prisma.project.count({ where: { name: `Sneaky ${run}` } })).toBe(0);
  });

  it("creates a timed card with its project, marked and logged as coming from a client", async () => {
    const made = await call("create_card", {
      newProjectName: `Bakery ${run}`,
      start: "2032-03-10T09:30",
      personIds: [adminId],
      statusId,
    });
    expect(made.data).toMatchObject({
      createdProject: true,
      card: {
        start: "2032-03-10T09:30",
        end: "2032-03-10T10:30",
        startUtc: "2032-03-10T08:30:00.000Z",
      },
    });
    const { id, projectId } = made.data.card;
    expect((await prisma.card.findUniqueOrThrow({ where: { id } })).editedViaAi).toBe(true);
    const log = await prisma.activity.findMany({ where: { projectId } });
    expect(log).toHaveLength(2);
    for (const entry of log) {
      expect(entry.userId).toBe(adminId);
      expect(entry.payload).toMatchObject({
        via: "mcp",
        token: `Client ${run}`,
        tool: "create_card",
      });
    }

    // A change made by hand takes the mark away.
    await updateCard(prisma, id, { title: "By hand" }, adminId);
    expect((await prisma.card.findUniqueOrThrow({ where: { id } })).editedViaAi).toBe(false);
  });

  it("adds all-day cards to an existing project, the end day included", async () => {
    const first = await newCard("Fair", "2032-04-01", "2032-04-03");
    const stored = await prisma.card.findUniqueOrThrow({ where: { id: first.id } });
    expect(stored.allDay).toBe(true);
    expect(stored.end.toISOString()).toBe("2032-04-04T00:00:00.000Z");

    const second = await call("create_card", { project: `fair ${run}`, start: "2032-04-08" });
    expect(second.data).toMatchObject({
      createdProject: false,
      card: { projectId: first.projectId, start: "2032-04-08", end: "2032-04-08" },
    });
  });

  it("refuses what it cannot do, without creating anything", async () => {
    const base = { newProjectName: `Nothing ${run}`, start: "2032-05-10" };
    const cases: [Record<string, unknown>, string][] = [
      [{ ...base, end: "2032-05-09" }, "before the start"],
      [{ ...base, end: "2032-05-10T10:00" }, "both be days"],
      [{ ...base, start: "2032-05-10T10:00", end: "2032-05-10T10:00" }, "after the start"],
      [{ ...base, start: "2032-02-30" }, "Invalid date"],
      [{ ...base, start: "9999-12-31" }, "Invalid date"],
      [{ ...base, project: "x" }, "not both"],
      [{ start: "2032-05-10" }, "not both"],
      [{ ...base, statusId: "nope" }, "Unknown status"],
      [{ ...base, labelIds: ["nope"] }, "Unknown label"],
      [{ ...base, personIds: ["nope"] }, "Unknown person"],
      [{ ...base, calendarId: "nope" }, "Unknown calendar"],
    ];
    for (const [args, message] of cases) {
      const answer = await call("create_card", args);
      expect(answer.isError, message).toBe(true);
      expect(answer.text).toContain(message);
    }
    expect(await prisma.project.count({ where: { name: `Nothing ${run}` } })).toBe(0);
  });

  it("never guesses which project is meant, and never creates a second one with a name", async () => {
    const { projectId } = await newCard("Harbor", "2032-05-10");
    const vague = await call("create_card", { project: `Harbot ${run}`, start: "2032-05-11" });
    expect(vague.isError).toBe(true);
    expect(vague.text).toContain(projectId);
    const twice = await call("create_project", { name: `  harbor ${run}` });
    expect(twice.isError).toBe(true);
    expect(twice.text).toContain("already exists");
  });

  it("keeps deactivated people and archived projects out", async () => {
    const gone = await prisma.user.create({
      data: {
        id: `gone-${run}`,
        name: "Gone",
        email: `gone.${run}@example.com`,
        deactivatedAt: new Date(),
      },
    });
    const card = await newCard("Attic", "2032-05-10");
    const added = await call("update_card", { cardId: card.id, personIds: [gone.id] });
    expect(added.text).toContain("Unknown person");
    // Somebody already on the card may stay.
    await prisma.cardMember.create({ data: { cardId: card.id, userId: gone.id } });
    const kept = await call("update_card", { cardId: card.id, personIds: [gone.id, adminId] });
    expect(kept.isError).toBe(false);

    await prisma.project.update({
      where: { id: card.projectId },
      data: { archivedAt: new Date() },
    });
    for (const [tool, args] of [
      ["create_card", { project: card.projectId, start: "2032-05-11" }],
      ["update_card", { cardId: card.id, title: "Changed" }],
      ["shift_project_cards", { project: card.projectId, days: 1, from: "2032-05-10" }],
      ["update_project", { project: card.projectId, progress: 50 }],
    ] as const) {
      const refused = await call(tool, args);
      expect(refused.isError, tool).toBe(true);
      expect(refused.text, tool).toContain("archived");
    }
    const after = await prisma.card.findUniqueOrThrow({
      where: { id: card.id },
      include: { project: true },
    });
    expect(after.start.toISOString().slice(0, 10)).toBe("2032-05-10");
    expect(after.title).not.toBe("Changed");
    expect(after.project.progress).not.toBe(50);
  });

  it("moves and resizes a card, answering with before and after", async () => {
    const card = await newCard("Studio", "2032-06-01T10:00", "2032-06-01T12:00");
    const otherDay = await call("update_card", { cardId: card.id, start: "2032-06-03" });
    expect(otherDay.data.before).toMatchObject({ start: "2032-06-01T10:00" });
    expect(otherDay.data.after).toMatchObject({
      start: "2032-06-03T10:00",
      end: "2032-06-03T12:00",
    });
    const moved = await call("update_card", { cardId: card.id, start: "2032-06-03T15:00" });
    expect(moved.data.after).toMatchObject({ end: "2032-06-03T17:00" });
    const resized = await call("update_card", { cardId: card.id, end: "2032-06-03T16:00" });
    expect(resized.data.after).toMatchObject({
      start: "2032-06-03T15:00",
      end: "2032-06-03T16:00",
    });
    const backwards = await call("update_card", { cardId: card.id, end: "2032-06-03T14:00" });
    expect(backwards.text).toContain("after the start");
    const allDay = await call("update_card", {
      cardId: card.id,
      start: "2032-06-07",
      end: "2032-06-08",
    });
    expect(allDay.data.after).toMatchObject({ allDay: true, end: "2032-06-08" });
    const later = await call("update_card", { cardId: card.id, start: "2032-06-14" });
    expect(later.data.after).toMatchObject({ start: "2032-06-14", end: "2032-06-15" });
    const timed = await call("update_card", { cardId: card.id, start: "2032-06-14T09:00" });
    expect(timed.text).toContain("both start and end");
    expect((await call("update_card", { cardId: card.id })).text).toContain("Nothing to change");
    expect((await call("update_card", { cardId: "nope", title: "x" })).text).toContain("not found");
  });

  it("shifts the cards of a project from a date on, keeping the times across a clock change", async () => {
    // Europe/Rome moves the clocks forward on 28 March 2032.
    const first = await newCard("Tour", "2032-03-20T09:00");
    const add = (start: string) => call("create_card", { project: first.projectId, start });
    await add("2032-03-26T09:00");
    await add("2032-03-27");

    const shifted = await call("shift_project_cards", {
      project: first.projectId,
      days: 7,
      from: "2032-03-26",
    });
    expect(shifted.data.moved).toMatchObject([
      { before: { start: "2032-03-26T09:00" }, after: { start: "2032-04-02T09:00" } },
      { before: { start: "2032-03-27" }, after: { start: "2032-04-03", end: "2032-04-03" } },
    ]);
    const untouched = await prisma.card.findUniqueOrThrow({ where: { id: first.id } });
    expect(untouched.start.toISOString()).toBe("2032-03-20T08:00:00.000Z");
  });

  it("shifts a part of a project, keeping both times of day", async () => {
    // From before the clock change to after it: the length changes, the times do not.
    const first = await newCard("Fieldwork", "2032-03-26T09:00", "2032-03-29T18:00");
    await call("create_card", { project: first.projectId, start: "2032-04-20T09:00" });
    const shifted = await call("shift_project_cards", {
      project: first.projectId,
      days: 7,
      from: "2032-03-26",
      to: "2032-03-26",
    });
    expect(shifted.data.moved).toMatchObject([
      { after: { start: "2032-04-02T09:00", end: "2032-04-05T18:00" } },
    ]);
    expect(shifted.data.moved).toHaveLength(1);
  });

  it(`moves no card when more than 50 would move`, async () => {
    const card = await newCard("Crowd", "2032-07-01");
    const stored = await prisma.card.findUniqueOrThrow({ where: { id: card.id } });
    const { projectId, calendarId, start, end, allDay, createdById } = stored;
    const copy = { projectId, calendarId, start, end, allDay, createdById, statusId };
    await prisma.card.createMany({ data: Array.from({ length: 50 }, () => copy) });
    const refused = await call("shift_project_cards", {
      project: card.projectId,
      days: 1,
      from: "2032-07-01",
    });
    expect(refused.text).toContain("More than 50");
    expect(
      await prisma.card.count({ where: { projectId: card.projectId, start: stored.start } }),
    ).toBe(51);
  });

  it("creates a project to schedule and changes its values", async () => {
    const reference = await call("list_reference", {});
    expect(reference.data).toHaveProperty("templates");
    expect(reference.data).toHaveProperty("folders");

    const made = await call("create_project", { name: `Garden ${run}` });
    const projectId = made.data.project.id;
    expect(await prisma.card.count({ where: { projectId } })).toBe(0);

    const changed = await call("update_project", {
      project: `garden ${run}`,
      statusId,
      progress: 40,
    });
    expect(changed.data).toMatchObject({
      before: { progress: 0 },
      after: { progress: 40, status: { id: statusId } },
    });
    const over = await call("update_project", { project: projectId, progress: 140 });
    expect(over.isError).toBe(true);
    const folder = await call("update_project", { project: projectId, folderId: "nope" });
    expect(folder.text).toContain("Folder not found");
  });

  it("uses a template's duration for a new project's first card", async () => {
    const template = await prisma.template.create({
      data: {
        name: `Visit ${run}`,
        createdBy: adminId,
        defaults: { statusId, labelIds: [], memberIds: [], durationMin: 90, checklist: [] },
      },
    });
    const made = await call("create_card", {
      newProjectName: `Templated ${run}`,
      templateId: template.id,
      start: "2032-08-01T09:00",
    });
    expect(made.data.card).toMatchObject({ end: "2032-08-01T10:30" });
  });
});
