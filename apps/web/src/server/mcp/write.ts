/**
 * What the writing tools do. Every change goes through the same functions as the interface, after
 * the same zod schemas, so the board updates live and the rules are the same. What a tool gets
 * that the interface never sends (an unknown id, a date in a model's own words) is refused here
 * with a message the model can act on. Nothing here deletes anything.
 */
import type { PrismaClient } from "@jakab/db";
import {
  cardCreateSchema,
  cardUpdateSchema,
  projectCreateSchema,
  projectUpdateSchema,
} from "@jakab/shared";
import { createCard, getCard, shiftProjectCards, updateCard, type CardDto } from "../cards";
import { badRequest, conflict, notFound } from "../errors";
import { createProject, getProject, updateProject } from "../projects";
import { parseDefaults } from "../templates";
import type { Via } from "../via";
import { cardOut, cut, namesById, resolveProject, timeZoneOf } from "./read";
import { addDays, addLocalDays, parseLocal, spanOut, toLocal, type LocalInput } from "./time";

/** Cards that one `shift_project_cards` moves at most. */
export const SHIFT_MAX = 50;
/** Length of a timed card when no end is given, in minutes. */
const DEFAULT_MINUTES = 60;
const MINUTE = 60_000;
const FIRST_YEAR = 1970;
const LAST_YEAR = 2999;

export interface Writer {
  userId: string;
  via: Via;
}

function readDate(value: string, timeZone: string): LocalInput {
  const parsed = parseLocal(value, timeZone);
  const year = Number(parsed?.date.slice(0, 4));
  if (!parsed || year < FIRST_YEAR || year > LAST_YEAR) {
    throw badRequest(`Invalid date "${cut(value, 40)}": give YYYY-MM-DD or YYYY-MM-DDTHH:mm`);
  }
  return parsed;
}

/** All-day cards are stored as UTC midnights, the end being the day after the last one. */
const midnight = (date: string) => new Date(`${date}T00:00:00Z`);
const daysBetween = (from: Date, to: Date) =>
  Math.round((to.getTime() - from.getTime()) / 86_400_000);

function allDaySpan(first: string, last: string) {
  if (last < first) throw badRequest("The end is before the start");
  return { start: midnight(first), end: midnight(addDays(last, 1)), allDay: true };
}

function timedSpan(start: Date, end: Date) {
  if (end <= start) throw badRequest("The end must be after the start");
  return { start, end, allDay: false };
}

const sameKind = () =>
  badRequest(
    "Start and end must both be days (all-day card) or both be times (YYYY-MM-DDTHH:mm, timed card)",
  );

/** The span of a new card: days make it all-day, times make it timed. */
function newSpan(
  input: { start: string; end?: string },
  timeZone: string,
  minutes = DEFAULT_MINUTES,
) {
  const start = readDate(input.start, timeZone);
  const end = input.end === undefined ? null : readDate(input.end, timeZone);
  if (end && end.dayOnly !== start.dayOnly) throw sameKind();
  if (start.dayOnly) return allDaySpan(start.date, end?.date ?? start.date);
  return timedSpan(
    start.instant,
    end?.instant ?? new Date(start.instant.getTime() + minutes * MINUTE),
  );
}

/**
 * The span of a card being changed. A new start alone moves the card keeping its length (a day
 * alone also keeps its time of day); a new end alone resizes it. Turning an all-day card into a
 * timed one, or back, takes both.
 */
function changedSpan(
  card: CardDto,
  input: { start?: string; end?: string },
  timeZone: string,
): { start: Date; end: Date; allDay: boolean } | null {
  if (input.start === undefined && input.end === undefined) return null;
  const start = input.start === undefined ? null : readDate(input.start, timeZone);
  const end = input.end === undefined ? null : readDate(input.end, timeZone);
  if (start && end) return newSpan({ start: input.start!, end: input.end }, timeZone);

  const from = new Date(card.start);
  const to = new Date(card.end);
  if (card.allDay) {
    if (!(start ?? end)!.dayOnly) {
      throw badRequest("This card lasts all day: to give it times, send both start and end");
    }
    if (end) return allDaySpan(card.start.slice(0, 10), end.date);
    return allDaySpan(start!.date, addDays(start!.date, Math.max(0, daysBetween(from, to) - 1)));
  }
  if (end) {
    if (end.dayOnly) {
      throw badRequest("This card has times: give the end as YYYY-MM-DDTHH:mm, or send both");
    }
    return timedSpan(from, end.instant);
  }
  const moved = start!.dayOnly
    ? readDate(start!.date + toLocal(from, timeZone).slice(10), timeZone).instant
    : start!.instant;
  return {
    start: moved,
    end: new Date(moved.getTime() + to.getTime() - from.getTime()),
    allDay: false,
  };
}

interface References {
  statusId?: string;
  labelIds?: string[];
  personIds?: string[];
  calendarId?: string;
  templateId?: string;
}

/**
 * Ids must exist, and people must have an active account (those already on the item may stay),
 * like in the pickers of the interface.
 */
async function assertKnown(db: PrismaClient, refs: References, alreadyAssigned: string[] = []) {
  const unknown = (what: string) => badRequest(`Unknown ${what}: take the ids from list_reference`);
  if (refs.statusId && !(await db.status.findUnique({ where: { id: refs.statusId } }))) {
    throw unknown("status");
  }
  if (refs.calendarId && !(await db.calendar.findUnique({ where: { id: refs.calendarId } }))) {
    throw unknown("calendar");
  }
  if (refs.templateId && !(await db.template.findUnique({ where: { id: refs.templateId } }))) {
    throw unknown("template");
  }
  const labelIds = [...new Set(refs.labelIds)];
  if (
    labelIds.length > 0 &&
    (await db.label.count({ where: { id: { in: labelIds } } })) !== labelIds.length
  ) {
    throw unknown("label");
  }
  const added = [...new Set(refs.personIds)].filter((id) => !alreadyAssigned.includes(id));
  if (
    added.length > 0 &&
    (await db.user.count({ where: { id: { in: added }, deactivatedAt: null } })) !== added.length
  ) {
    throw unknown("person");
  }
}

const unique = (ids: string[] | undefined) => ids && [...new Set(ids)];

/** Archived projects do not show in the interface: a client may read them, never change them. */
async function assertNotArchived(db: PrismaClient, projectId: string) {
  const { archivedAt } = await db.project.findUniqueOrThrow({
    where: { id: projectId },
    select: { archivedAt: true },
  });
  if (archivedAt) throw conflict("This project is archived: it can be read but not changed");
}

/** A project named by id or exact name that may be changed. */
async function openProject(db: PrismaClient, reference: string) {
  const found = await resolveProject(db, reference);
  await assertNotArchived(db, found.id);
  return found;
}

const view = async (db: PrismaClient, card: CardDto, timeZone: string) =>
  cardOut(card, timeZone, await namesById(db));

export async function createCardForClient(
  db: PrismaClient,
  writer: Writer,
  args: References & {
    project?: string;
    newProjectName?: string;
    title?: string;
    start: string;
    end?: string;
    shortNotes?: string;
  },
) {
  if (Boolean(args.project) === Boolean(args.newProjectName)) {
    throw badRequest(
      "Give either project (an existing one) or newProjectName (to create it), not both",
    );
  }
  if (args.project && args.templateId) throw badRequest("A template applies to new projects only");
  await assertKnown(db, args);
  const timeZone = await timeZoneOf(db);
  const template = args.templateId
    ? await db.template.findUnique({ where: { id: args.templateId } })
    : null;
  const span = newSpan(
    args,
    timeZone,
    template ? parseDefaults(template.defaults).durationMin : DEFAULT_MINUTES,
  );
  const projectId = args.project ? (await openProject(db, args.project)).id : undefined;
  const input = cardCreateSchema.parse({
    projectId,
    projectName: args.newProjectName,
    title: args.title,
    ...span,
    shortNotes: args.shortNotes,
    statusId: args.statusId,
    calendarId: args.calendarId,
    labelIds: unique(args.labelIds),
    memberIds: unique(args.personIds),
    templateId: args.templateId,
  });
  const { card, createdProject } = await createCard(db, input, writer.userId, { via: writer.via });
  return { timeZone, createdProject, card: await view(db, card, timeZone) };
}

export async function updateCardForClient(
  db: PrismaClient,
  writer: Writer,
  args: References & {
    cardId: string;
    title?: string;
    start?: string;
    end?: string;
    progress?: number;
    shortNotes?: string;
  },
) {
  const current = await getCard(db, args.cardId);
  await assertNotArchived(db, current.projectId);
  await assertKnown(db, args, current.memberIds);
  const timeZone = await timeZoneOf(db);
  const changes = {
    ...changedSpan(current, args, timeZone),
    ...(args.title !== undefined && { title: args.title.trim() || null }),
    ...(args.shortNotes !== undefined && { shortNotes: args.shortNotes || null }),
    ...(args.statusId && { statusId: args.statusId }),
    ...(args.calendarId && { calendarId: args.calendarId }),
    ...(args.progress !== undefined && { progress: args.progress }),
    ...(args.labelIds && { labelIds: unique(args.labelIds) }),
    ...(args.personIds && { memberIds: unique(args.personIds) }),
  };
  if (Object.keys(changes).length === 0) throw badRequest("Nothing to change was given");
  const card = await updateCard(
    db,
    args.cardId,
    cardUpdateSchema.parse(changes),
    writer.userId,
    writer.via,
  );
  return {
    timeZone,
    before: await view(db, current, timeZone),
    after: await view(db, card, timeZone),
  };
}

export async function shiftCardsForClient(
  db: PrismaClient,
  writer: Writer,
  args: { project: string; days: number; from?: string; to?: string },
  now = new Date(),
) {
  if (args.days === 0) throw badRequest("days must not be 0");
  const { id, name } = await openProject(db, args.project);
  const timeZone = await timeZoneOf(db);
  const from = readDate(args.from ?? toLocal(now, timeZone).slice(0, 10), timeZone);
  const to = args.to === undefined ? null : readDate(args.to, timeZone);
  if (to && to.date < from.date) throw badRequest("The end is before the start");
  // A day given as `to` is included.
  const until = to && {
    day: midnight(addDays(to.date, 1)),
    instant: to.dayOnly ? readDate(addDays(to.date, 1), timeZone).instant : to.instant,
  };
  const later = (instant: Date) => {
    const moved = addLocalDays(instant, args.days, timeZone);
    if (!moved) throw badRequest("A card would move out of the supported dates");
    return moved;
  };
  const moved = await shiftProjectCards(
    db,
    id,
    {
      from: from.instant,
      // An all-day card of the day `from` moves even when `from` carries a time.
      fromDay: midnight(from.date),
      ...(until && { until }),
      max: SHIFT_MAX,
      move: ({ start, end, allDay }) => {
        if (allDay) {
          const shift = (d: Date) => midnight(addDays(d.toISOString().slice(0, 10), args.days));
          return { start: shift(start), end: shift(end) };
        }
        // Both ends keep their time of day, even across a change of the clocks. Where that would
        // leave nothing of the card (the skipped hour), it keeps its length instead.
        const next = later(start);
        const last = later(end);
        return {
          start: next,
          end: last > next ? last : new Date(next.getTime() + end.getTime() - start.getTime()),
        };
      },
    },
    writer.userId,
    writer.via,
  );
  const span = (card: CardDto) => {
    const { start, end } = spanOut(card, timeZone);
    return { start, end };
  };
  return {
    timeZone,
    projectId: id,
    projectName: cut(name),
    from: from.date,
    days: args.days,
    moved: moved.map(({ before, after }) => ({
      id: after.id,
      title: cut(after.title || name),
      before: span(before),
      after: span(after),
    })),
  };
}

async function projectView(db: PrismaClient, id: string, timeZone: string) {
  const found = await db.project.findUniqueOrThrow({
    where: { id },
    include: {
      status: true,
      folder: { select: { id: true, name: true } },
      labels: { include: { label: true } },
      members: true,
    },
  });
  const names = await namesById(db);
  return {
    id,
    name: cut(found.name),
    status: { id: found.status.id, name: found.status.name },
    progress: found.progress,
    folder: found.folder && { id: found.folder.id, name: cut(found.folder.name) },
    labels: found.labels.map((l) => l.label.name),
    people: found.members.map((m) => ({ id: m.userId, name: names.get(m.userId) ?? "" })),
    updatedAt: toLocal(found.updatedAt, timeZone),
  };
}

export async function createProjectForClient(
  db: PrismaClient,
  writer: Writer,
  args: { name: string; templateId?: string; folderId?: string },
) {
  await assertKnown(db, args);
  const input = projectCreateSchema.parse(args);
  const { id } = await createProject(db, input, writer.userId, writer.via);
  return { project: await projectView(db, id, await timeZoneOf(db)) };
}

export async function updateProjectForClient(
  db: PrismaClient,
  writer: Writer,
  args: References & { project: string; progress?: number; folderId?: string | null },
) {
  const { id } = await openProject(db, args.project);
  const current = await getProject(db, id);
  await assertKnown(db, args, current.memberIds);
  if (args.folderId && !(await db.projectFolder.findUnique({ where: { id: args.folderId } }))) {
    throw notFound("Folder");
  }
  const changes = {
    ...(args.statusId && { statusId: args.statusId }),
    ...(args.progress !== undefined && { progress: args.progress }),
    ...(args.labelIds && { labelIds: unique(args.labelIds) }),
    ...(args.personIds && { memberIds: unique(args.personIds) }),
    ...(args.folderId !== undefined && { folderId: args.folderId }),
  };
  if (Object.keys(changes).length === 0) throw badRequest("Nothing to change was given");
  const timeZone = await timeZoneOf(db);
  const before = await projectView(db, id, timeZone);
  await updateProject(db, id, projectUpdateSchema.parse(changes), writer.userId, writer.via);
  return { before, after: await projectView(db, id, timeZone) };
}
