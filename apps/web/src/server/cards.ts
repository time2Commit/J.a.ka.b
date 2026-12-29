import type { Prisma, PrismaClient } from "@jakab/db";
import type { CardCreateInput, CardUpdateInput } from "@jakab/shared";
import { randomUUID } from "node:crypto";
import { prepareClone, type PreparedClone } from "./clone";
import { getDefaultCalendar } from "./calendars";
import { conflict, notFound } from "./errors";
import { existingIds } from "./ids";
import { insertProject } from "./projects";
import { replaceRelations } from "./relations";
import type { StorageDriver } from "./storage";
import { notifyBoardChanged } from "./notify";
import { viaPayload, type Via } from "./via";

/** A source calendar holds the read-only events of its source, never cards. */
function assertHoldsCards(calendar: { kind: string }) {
  if (calendar.kind !== "local") throw conflict("Cards cannot be placed in a source calendar");
}

const cardInclude = {
  project: { select: { name: true } },
  status: true,
  calendar: { select: { id: true, name: true, color: true } },
  labels: { include: { label: true } },
  members: true,
} satisfies Prisma.CardInclude;

type CardRecord = Prisma.CardGetPayload<{ include: typeof cardInclude }>;

export type CardDto = ReturnType<typeof toCardDto>;

/** What the calendar and the card panel show: everything here belongs to the card itself. */
function toCardDto(card: CardRecord) {
  return {
    id: card.id,
    projectId: card.projectId,
    projectName: card.project.name,
    title: card.title,
    start: card.start.toISOString(),
    end: card.end.toISOString(),
    allDay: card.allDay,
    shortNotes: card.shortNotes,
    status: {
      id: card.status.id,
      name: card.status.name,
      color: card.status.color,
      isDone: card.status.isDone,
    },
    calendar: card.calendar,
    progress: card.progress,
    editedViaAi: card.editedViaAi,
    labels: card.labels.map(({ label }) => ({
      id: label.id,
      name: label.name,
      color: label.color,
    })),
    memberIds: card.members.map((m) => m.userId),
  };
}

/** Cards overlapping [from, to). */
export async function listCards(db: PrismaClient, from: Date, to: Date) {
  const cards = await db.card.findMany({
    where: { start: { lt: to }, end: { gt: from } },
    include: cardInclude,
    orderBy: { start: "asc" },
  });
  return cards.map(toCardDto);
}

export async function getCard(db: PrismaClient, id: string) {
  const card = await db.card.findUnique({ where: { id }, include: cardInclude });
  if (!card) throw notFound("Card");
  return toCardDto(card);
}

/**
 * Creates the card and, when needed, its project and note, in a single transaction. A new project
 * can start empty, from a template, or as a copy of another project (`storage` is needed to
 * duplicate the files of the copied note).
 */
export async function createCard(
  db: PrismaClient,
  input: CardCreateInput,
  userId: string,
  deps: { storage?: StorageDriver; via?: Via } = {},
) {
  const newProjectId = randomUUID();
  let clone: PreparedClone | null = null;
  if (!input.projectId && input.cloneFromProjectId) {
    if (!deps.storage) throw new Error("Cloning needs a storage driver");
    clone = await prepareClone(db, deps.storage, {
      sourceId: input.cloneFromProjectId,
      newProjectId,
      userId,
      includeNote: input.cloneNote ?? true,
    });
  }

  try {
    return await db.$transaction(async (tx) => {
      let projectId = input.projectId;
      let createdProject = false;
      // What the new card starts with: the project's latest values, or what was chosen.
      let start: { statusId: string; progress: number; labelIds: string[]; memberIds: string[] };

      if (projectId) {
        const project = await tx.project.findUnique({
          where: { id: projectId },
          include: { labels: true, members: true },
        });
        if (!project) throw notFound("Project");
        const chosenStatus = input.statusId
          ? await tx.status.findUnique({ where: { id: input.statusId }, select: { id: true } })
          : null;
        if (input.statusId && !chosenStatus) throw notFound("Status");
        start = {
          statusId: chosenStatus?.id ?? project.statusId,
          progress: project.progress,
          labelIds: await existingIds(
            (args) => tx.label.findMany(args),
            input.labelIds.length > 0 ? input.labelIds : project.labels.map((l) => l.labelId),
          ),
          memberIds: await existingIds(
            (args) => tx.user.findMany(args),
            input.memberIds.length > 0 ? input.memberIds : project.members.map((m) => m.userId),
          ),
        };
      } else {
        const made = await insertProject(
          tx,
          {
            id: newProjectId,
            name: input.projectName!,
            statusId: input.statusId,
            labelIds: input.labelIds,
            memberIds: input.memberIds,
            templateId: input.templateId,
            cloneFromProjectId: input.cloneFromProjectId,
            folderId: null,
          },
          userId,
          clone,
          deps.via,
        );
        projectId = made.projectId;
        createdProject = true;
        start = {
          statusId: made.statusId,
          progress: 0,
          labelIds: made.labelIds,
          memberIds: made.memberIds,
        };
      }

      const calendar = input.calendarId
        ? await tx.calendar.findUnique({
            where: { id: input.calendarId },
            select: { id: true, kind: true },
          })
        : await getDefaultCalendar(tx);
      if (!calendar) throw notFound("Calendar");
      assertHoldsCards(calendar);

      const card = await tx.card.create({
        data: {
          projectId,
          calendarId: calendar.id,
          title: input.title || null,
          start: input.start,
          end: input.end,
          allDay: input.allDay,
          shortNotes: input.shortNotes ?? null,
          createdById: userId,
          editedViaAi: Boolean(deps.via),
          statusId: start.statusId,
          progress: start.progress,
          labels: { create: start.labelIds.map((labelId) => ({ labelId })) },
          members: { create: start.memberIds.map((uid) => ({ userId: uid })) },
        },
        include: cardInclude,
      });
      await tx.activity.create({
        data: {
          projectId,
          userId,
          type: "card.created",
          payload: { cardId: card.id, ...viaPayload(deps.via) },
        },
      });
      await notifyBoardChanged(tx, "card", card.id);
      return { card: toCardDto(card), createdProject };
    });
  } catch (error) {
    // The copied files belong to a project that was never created.
    if (clone && deps.storage) {
      await Promise.all(
        clone.storedKeys.map((key) => deps.storage!.remove(key).catch(() => undefined)),
      );
    }
    throw error;
  }
}

/**
 * The project remembers the status, progress, labels and people of the card edited last: lists
 * of projects show them, and the project's next card starts from them.
 */
async function rememberOnProject(tx: Prisma.TransactionClient, card: CardRecord) {
  await tx.project.update({
    where: { id: card.projectId },
    data: {
      statusId: card.statusId,
      progress: card.progress,
      labels: { deleteMany: {}, create: card.labels.map((l) => ({ labelId: l.labelId })) },
      members: { deleteMany: {}, create: card.members.map((m) => ({ userId: m.userId })) },
    },
  });
}

export async function updateCard(
  db: PrismaClient,
  id: string,
  input: CardUpdateInput,
  userId: string,
  via?: Via,
) {
  return db.$transaction(async (tx) => {
    const existing = await tx.card.findUnique({ where: { id } });
    if (!existing) throw notFound("Card");

    const start = input.start ?? existing.start;
    const end = input.end ?? existing.end;
    if (end < start) throw conflict("end must not be before start");

    if (input.calendarId) {
      const calendar = await tx.calendar.findUnique({
        where: { id: input.calendarId },
        select: { id: true, kind: true },
      });
      if (!calendar) throw notFound("Calendar");
      assertHoldsCards(calendar);
    }

    const { labelIds, memberIds, ...fields } = input;
    const card = await tx.card.update({
      where: { id },
      data: {
        ...fields,
        // The mark says who made the latest change: a change by hand takes it away.
        editedViaAi: Boolean(via),
        ...replaceRelations({ labelIds, memberIds }),
      },
      include: cardInclude,
    });
    if (input.statusId || input.progress !== undefined || labelIds || memberIds) {
      await rememberOnProject(tx, card);
    }
    await tx.activity.create({
      data: {
        projectId: card.projectId,
        userId,
        type: "card.updated",
        payload: { cardId: id, fields: Object.keys(input), ...viaPayload(via) },
      },
    });
    await notifyBoardChanged(tx, "card", id);
    return toCardDto(card);
  });
}

type CardSpan = { start: Date; end: Date; allDay: boolean };

/**
 * Moves together the cards of a project that start from a given moment on: all of them or none.
 * All-day cards are calendar days, so they are compared with `fromDay` (a UTC midnight).
 */
export async function shiftProjectCards(
  db: PrismaClient,
  projectId: string,
  options: {
    from: Date;
    fromDay: Date;
    /** Cards that start from here on stay where they are (exclusive, same two forms). */
    until?: { instant: Date; day: Date };
    max: number;
    move: (card: CardSpan) => { start: Date; end: Date };
  },
  userId: string,
  via?: Via,
) {
  return db.$transaction(async (tx) => {
    const found = await tx.card.findMany({
      where: {
        projectId,
        OR: [
          { allDay: true, start: { gte: options.fromDay, lt: options.until?.day } },
          { allDay: false, start: { gte: options.from, lt: options.until?.instant } },
        ],
      },
      include: cardInclude,
      orderBy: { start: "asc" },
      take: options.max + 1,
    });
    if (found.length > options.max) {
      throw conflict(
        `More than ${options.max} cards would move: move them in parts with "from" and "to", starting from the latest part when moving later and from the earliest when moving earlier`,
      );
    }
    const moved: { before: CardDto; after: CardDto }[] = [];
    for (const card of found) {
      const after = await tx.card.update({
        where: { id: card.id },
        data: { ...options.move(card), editedViaAi: Boolean(via) },
        include: cardInclude,
      });
      await tx.activity.create({
        data: {
          projectId,
          userId,
          type: "card.updated",
          payload: { cardId: card.id, fields: ["start", "end"], ...viaPayload(via) },
        },
      });
      moved.push({ before: toCardDto(card), after: toCardDto(after) });
    }
    if (moved.length > 0) await notifyBoardChanged(tx, "project", projectId);
    return moved;
  });
}

export async function deleteCard(db: PrismaClient, id: string, userId: string) {
  await db.$transaction(async (tx) => {
    const card = await tx.card.findUnique({ where: { id } });
    if (!card) throw notFound("Card");
    await tx.card.delete({ where: { id } });
    await tx.activity.create({
      data: { projectId: card.projectId, userId, type: "card.deleted", payload: { cardId: id } },
    });
    await notifyBoardChanged(tx, "card", id);
  });
}
