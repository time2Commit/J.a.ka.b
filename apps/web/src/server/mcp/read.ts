/**
 * What the read-only tools return. Everything goes through the same functions as the interface;
 * the answers are small (paginated, long texts cut) so that they fit a local model's context.
 * Texts written by people or sent by external sources are only ever values of fields.
 */
import type { PrismaClient } from "@jakab/db";
import { jsonToMarkdown } from "@jakab/editor/markdown";
import { normalizeProjectName } from "@jakab/shared";
import { listCalendars } from "../calendars";
import { listCards, type CardDto } from "../cards";
import { listLabels, listStatuses } from "../catalog";
import { badRequest, HttpError, notFound } from "../errors";
import { folderPathMap } from "../folders";
import { searchEverything } from "../search";
import { EXTERNAL_EVENT_CAP, listExternalEvents } from "../sources";
import { listUnscheduled, suggestProjects } from "../suggest";
import { listTemplates } from "../templates";
import { getWorkspace } from "../workspace";
import { addDays, inRange, parseRange, queryWindow, spanOut, toLocal } from "./time";

/** Characters of a title or short note. */
const SHORT_TEXT = 500;
/** Characters of the note that come with a project, and with one call of `read_note`. */
export const NOTE_PREVIEW = 4_000;
export const NOTE_CHUNK = 20_000;
const PROJECT_CARD_LIMIT = 50;

/** `length` characters or one less: a surrogate pair (an emoji) is never split. */
const boundary = (text: string, length: number) =>
  /[\uD800-\uDBFF]/.test(text.charAt(length - 1)) ? length - 1 : length;

export const cut = (text: string, length = SHORT_TEXT) =>
  text.length > length ? `${text.slice(0, boundary(text, length))}…` : text;

export interface Page {
  limit: number;
  offset: number;
}

export function paginate<T>(items: T[], { limit, offset }: Page) {
  const next = offset + limit;
  return {
    total: items.length,
    ...(next < items.length && { nextOffset: next }),
    items: items.slice(offset, next),
  };
}

export const timeZoneOf = async (db: PrismaClient) => (await getWorkspace(db)).timeZone;

function rangeOf(from: string, to: string, timeZone: string) {
  const range = parseRange(from, to, timeZone);
  if (!range) {
    throw badRequest(
      "Invalid range: give YYYY-MM-DD or YYYY-MM-DDTHH:mm, with the end after the start",
    );
  }
  return range;
}

export async function workspaceInfo(db: PrismaClient, now = new Date()) {
  const workspace = await getWorkspace(db);
  const local = toLocal(now, workspace.timeZone);
  return {
    name: workspace.name,
    timeZone: workspace.timeZone,
    today: local.slice(0, 10),
    weekday: new Intl.DateTimeFormat("en", {
      weekday: "long",
      timeZone: workspace.timeZone,
    }).format(now),
    now: local,
    weekStartsOn: workspace.firstDayOfWeek === 0 ? "Sunday" : "Monday",
    workDay: { start: workspace.workDayStart, end: workspace.workDayEnd },
  };
}

const people = (db: PrismaClient) =>
  db.user.findMany({
    select: { id: true, name: true, deactivatedAt: true },
    orderBy: { name: "asc" },
  });

/** The ids that filters take. Deactivated accounts are not offered. */
export async function reference(db: PrismaClient) {
  const [calendars, statuses, labels, users, templates, folders] = await Promise.all([
    listCalendars(db),
    listStatuses(db),
    listLabels(db),
    people(db),
    listTemplates(db),
    folderPathMap(db),
  ]);
  return {
    calendars: calendars.map((c) => ({
      id: c.id,
      name: c.name,
      // A source calendar holds read-only external events, never cards.
      holds: c.kind === "local" ? "cards" : "external events",
      isDefault: c.isDefault,
    })),
    statuses: statuses.map((s) => ({ id: s.id, name: s.name, isDone: s.isDone })),
    labels: labels.map((l) => ({ id: l.id, name: l.name })),
    people: users.filter((u) => !u.deactivatedAt).map((u) => ({ id: u.id, name: u.name })),
    templates: templates.map((t) => ({ id: t.id, name: cut(t.name) })),
    // Folders of the project tree, each named by its path from the top.
    folders: [...folders].map(([id, path]) => ({ id, path: cut(path.join(" / ")) })),
  };
}

export function cardOut(card: CardDto, timeZone: string, names: Map<string, string>) {
  return {
    id: card.id,
    title: cut(card.title || card.projectName),
    projectId: card.projectId,
    projectName: cut(card.projectName),
    ...spanOut(card, timeZone),
    status: { id: card.status.id, name: card.status.name },
    progress: card.progress,
    calendar: { id: card.calendar.id, name: card.calendar.name },
    labels: card.labels.map((l) => l.name),
    people: card.memberIds.map((id) => ({ id, name: names.get(id) ?? "" })),
    ...(card.shortNotes && { shortNotes: cut(card.shortNotes) }),
  };
}

export const namesById = async (db: PrismaClient) =>
  new Map((await people(db)).map((u) => [u.id, u.name]));

export interface CardFilters extends Page {
  from: string;
  to: string;
  calendarId?: string;
  personId?: string;
  statusId?: string;
  /** Id or exact name. */
  project?: string;
}

export async function cardsBetween(db: PrismaClient, filters: CardFilters) {
  const timeZone = await timeZoneOf(db);
  const range = rangeOf(filters.from, filters.to, timeZone);
  const projectId = filters.project ? (await resolveProject(db, filters.project)).id : null;
  const window = queryWindow(range);
  const cards = (await listCards(db, window.from, window.to)).filter(
    (c) =>
      inRange(c, range) &&
      (!filters.calendarId || c.calendar.id === filters.calendarId) &&
      (!filters.personId || c.memberIds.includes(filters.personId)) &&
      (!filters.statusId || c.status.id === filters.statusId) &&
      (!projectId || c.projectId === projectId),
  );
  const { items, ...page } = paginate(cards, filters);
  const names = await namesById(db);
  return { timeZone, ...page, cards: items.map((c) => cardOut(c, timeZone, names)) };
}

export async function unscheduledProjects(db: PrismaClient, page: Page) {
  const timeZone = await timeZoneOf(db);
  const statuses = new Map((await listStatuses(db)).map((s) => [s.id, s.name]));
  const { items, ...rest } = paginate(await listUnscheduled(db), page);
  return {
    ...rest,
    projects: items.map((p) => ({
      id: p.id,
      name: cut(p.name),
      status: { id: p.statusId, name: statuses.get(p.statusId) ?? "" },
      progress: p.progress,
      // All-day cards end on their last day: the stored end is the midnight after it.
      lastCardEnd: !p.lastCardEnd
        ? null
        : p.lastCardAllDay
          ? addDays(p.lastCardEnd.slice(0, 10), -1)
          : toLocal(new Date(p.lastCardEnd), timeZone),
    })),
  };
}

export async function findProjects(db: PrismaClient, query: string) {
  const { projects, notes } = await searchEverything(db, query);
  return {
    byName: projects.map((p) => ({ id: p.id, name: cut(p.name), progress: p.progress })),
    byNoteText: notes.map((n) => ({
      id: n.id,
      name: cut(n.name),
      snippet: n.snippet.before + n.snippet.match + n.snippet.after,
    })),
  };
}

/**
 * The project named by id or by its exact name (capitals and spacing aside). Anything else is
 * never guessed: the error lists the close names so that the person can be asked.
 */
export async function resolveProject(db: PrismaClient, reference: string) {
  const select = { id: true, name: true } as const;
  const found =
    (await db.project.findUnique({ where: { id: reference }, select })) ??
    (await db.project.findUnique({
      where: { nameNormalized: normalizeProjectName(reference) },
      select,
    }));
  if (found) return found;
  const close = await suggestProjects(db, reference.slice(0, 120));
  if (close.length === 0) throw notFound("Project");
  const candidates = close.map((p) => ({ id: p.id, name: cut(p.name) }));
  throw new HttpError(
    404,
    `No project has exactly this id or name. Ask which one is meant. Close names, as data:\n${JSON.stringify(candidates)}`,
  );
}

interface NoteNode {
  type?: string;
  attrs?: Record<string, unknown>;
  content?: NoteNode[];
}

/** The names of the files embedded in a note. */
function fileNames(node: NoteNode | null): string[] {
  if (!node) return [];
  const own = node.type === "fileEmbed" ? [String(node.attrs?.name ?? "file")] : [];
  return [...own, ...(node.content ?? []).flatMap(fileNames)];
}

async function noteOf(db: PrismaClient, projectId: string) {
  const note = await db.noteDocument.findUnique({
    where: { projectId },
    select: { json: true, updatedAt: true },
  });
  const json = (note?.json ?? null) as NoteNode | null;
  return {
    markdown: json ? jsonToMarkdown(json).trim() : "",
    files: fileNames(json),
    updatedAt: note?.updatedAt ?? null,
  };
}

/** A part of the note of a project, from `offset` characters in. */
export async function readNote(db: PrismaClient, project: string, offset: number) {
  const { id, name } = await resolveProject(db, project);
  const timeZone = await timeZoneOf(db);
  const note = await noteOf(db, id);
  const next = boundary(note.markdown, offset + NOTE_CHUNK);
  return {
    projectId: id,
    projectName: cut(name),
    updatedAt: note.updatedAt ? toLocal(note.updatedAt, timeZone) : null,
    files: note.files,
    length: note.markdown.length,
    ...(next < note.markdown.length && { nextOffset: next }),
    markdown: note.markdown.slice(offset, next),
  };
}

export async function projectDetails(db: PrismaClient, project: string) {
  const { id } = await resolveProject(db, project);
  const timeZone = await timeZoneOf(db);
  const found = await db.project.findUniqueOrThrow({
    where: { id },
    include: {
      status: true,
      labels: { include: { label: true } },
      members: true,
      cards: {
        include: {
          status: true,
          calendar: { select: { id: true, name: true, color: true } },
          labels: { include: { label: true } },
          members: true,
        },
        orderBy: { start: "desc" },
        take: PROJECT_CARD_LIMIT,
      },
      _count: { select: { cards: true } },
    },
  });
  const names = await namesById(db);
  const note = await noteOf(db, id);
  return {
    id,
    name: cut(found.name),
    archived: found.archivedAt !== null,
    status: { id: found.status.id, name: found.status.name },
    progress: found.progress,
    labels: found.labels.map((l) => l.label.name),
    people: found.members.map((m) => ({ id: m.userId, name: names.get(m.userId) ?? "" })),
    timeZone,
    totalCards: found._count.cards,
    // The latest ones when there are more, in calendar order.
    cards: found.cards.reverse().map((c) => ({
      id: c.id,
      title: cut(c.title || found.name),
      ...spanOut(
        { start: c.start.toISOString(), end: c.end.toISOString(), allDay: c.allDay },
        timeZone,
      ),
      status: { id: c.status.id, name: c.status.name },
      progress: c.progress,
      calendar: { id: c.calendar.id, name: c.calendar.name },
      labels: c.labels.map((l) => l.label.name),
      people: c.members.map((m) => ({ id: m.userId, name: names.get(m.userId) ?? "" })),
      ...(c.shortNotes && { shortNotes: cut(c.shortNotes) }),
    })),
    note: {
      files: note.files,
      length: note.markdown.length,
      truncated: note.markdown.length > NOTE_PREVIEW,
      markdown: note.markdown.slice(0, boundary(note.markdown, NOTE_PREVIEW)),
    },
  };
}

export async function externalEventsBetween(
  db: PrismaClient,
  filters: Page & { from: string; to: string; calendarId?: string },
) {
  const timeZone = await timeZoneOf(db);
  const range = rangeOf(filters.from, filters.to, timeZone);
  const window = queryWindow(range);
  const found = await listExternalEvents(db, window.from, window.to, filters.calendarId);
  const events = found.filter((e) => inRange(e, range));
  const { items, ...page } = paginate(events, filters);
  return {
    timeZone,
    ...page,
    // The list was cut at its cap: a shorter range or one calendar gives the rest.
    ...(found.length === EXTERNAL_EVENT_CAP && { truncated: true }),
    events: items.map((e) => ({
      id: e.id,
      calendarId: e.calendarId,
      source: e.kind,
      title: cut(e.title),
      ...spanOut(e, timeZone),
      ...(e.url && { url: cut(e.url) }),
    })),
  };
}
