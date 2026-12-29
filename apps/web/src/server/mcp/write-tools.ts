import type { PrismaClient } from "@jakab/db";
import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import type { TokenActor } from "../api-tokens";
import { LIMITS } from "../rate-limit";
import { id, projectRef, when } from "./inputs";
import { limitedAnswer } from "./tool";
import {
  createCardForClient,
  createProjectForClient,
  SHIFT_MAX,
  shiftCardsForClient,
  updateCardForClient,
  updateProjectForClient,
} from "./write";

const ids = z.array(id).max(50);
const progress = z.number().int().min(0).max(100);
const newName = z.string().trim().min(1).max(120);

/** Adds something without touching what is there. */
const ADDS = {
  readOnlyHint: false,
  destructiveHint: false,
  idempotentHint: false,
  openWorldHint: false,
};
/** Overwrites values: a client may ask the person before running it. */
const CHANGES = { ...ADDS, destructiveHint: true, idempotentHint: true };

/** The tools of the `write` scope, on the server of one request. */
export function registerWriteTools(server: McpServer, db: PrismaClient, actor: TokenActor) {
  const limited = limitedAnswer(actor.tokenId, LIMITS.mcpTool, LIMITS.mcpWrite);
  const writer = (tool: string) => ({
    userId: actor.id,
    via: { tokenName: actor.tokenName, tool },
  });

  server.registerTool(
    "create_card",
    {
      description:
        "Puts a card on the calendar, for an existing project (project) or a new one (newProjectName). Days make an all-day card (the end day is included); times make a timed one, one hour long when no end is given. labelIds and personIds left out or empty are taken from the project or template. Search with find_projects before creating a project.",
      inputSchema: z.object({
        project: projectRef.optional(),
        newProjectName: newName.optional(),
        title: z.string().trim().max(120).optional(),
        start: when,
        end: when.optional(),
        shortNotes: z.string().max(2000).optional(),
        calendarId: id.optional(),
        statusId: id.optional(),
        labelIds: ids.optional(),
        personIds: ids.optional(),
        templateId: id.optional().describe("New projects only"),
      }),
      annotations: ADDS,
    },
    (args) =>
      limited(async () => {
        const data = await createCardForClient(db, writer("create_card"), args);
        return [data.createdProject ? "Card and project created." : "Card created.", data];
      }),
  );

  server.registerTool(
    "create_project",
    {
      description:
        "Creates a project with its note and no card: it is listed as still to schedule. Search with find_projects first.",
      inputSchema: z.object({
        name: newName,
        templateId: id.optional(),
        folderId: id.optional(),
      }),
      annotations: ADDS,
    },
    (args) =>
      limited(async () => {
        const data = await createProjectForClient(db, writer("create_project"), args);
        return ["Project created.", data];
      }),
  );

  server.registerTool(
    "update_card",
    {
      description:
        "Changes one card; only what is given changes. A new start alone moves it keeping its length, a new end alone resizes it; to switch between all-day and timed give both. labelIds and personIds replace the whole list. An empty title or shortNotes clears it. Changing status, progress, labels or people also makes this card's values the ones of its project.",
      inputSchema: z.object({
        cardId: id,
        title: z.string().trim().max(120).optional(),
        start: when.optional(),
        end: when.optional(),
        shortNotes: z.string().max(2000).optional(),
        calendarId: id.optional(),
        statusId: id.optional(),
        progress: progress.optional(),
        labelIds: ids.optional(),
        personIds: ids.optional(),
      }),
      annotations: CHANGES,
    },
    (args) =>
      limited(async () => {
        const data = await updateCardForClient(db, writer("update_card"), args);
        return ["Card changed.", data];
      }),
  );

  server.registerTool(
    "shift_project_cards",
    {
      description: `Moves the cards of a project that start on or after "from" (today when not given), up to "to" included when given, by a number of days, negative to move earlier. Times of day stay the same. At most ${SHIFT_MAX} cards, all or none.`,
      inputSchema: z.object({
        project: projectRef,
        days: z.number().int().min(-3650).max(3650),
        from: when.optional(),
        to: when.optional(),
      }),
      annotations: { ...CHANGES, idempotentHint: false },
    },
    (args) =>
      limited(async () => {
        const data = await shiftCardsForClient(db, writer("shift_project_cards"), args);
        return [`${data.moved.length} cards moved by ${data.days} days.`, data];
      }),
  );

  server.registerTool(
    "update_project",
    {
      description:
        "Changes the status, progress, labels, people or folder of a project; only what is given changes. These are the values its next card starts from: existing cards keep their own (use update_card). labelIds and personIds replace the whole list; folderId null takes it out of its folder.",
      inputSchema: z.object({
        project: projectRef,
        statusId: id.optional(),
        progress: progress.optional(),
        labelIds: ids.optional(),
        personIds: ids.optional(),
        folderId: id.nullable().optional(),
      }),
      annotations: CHANGES,
    },
    (args) =>
      limited(async () => {
        const data = await updateProjectForClient(db, writer("update_project"), args);
        return ["Project changed.", data];
      }),
  );
}
