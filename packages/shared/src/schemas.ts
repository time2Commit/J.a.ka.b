import { z } from "zod";

const hexColor = z.string().regex(/^#[0-9a-fA-F]{6}$/, "Expected a #rrggbb color");
const progress = z.number().int().min(0).max(100);
const id = z.string().min(1);

/**
 * Update schemas are declared from fields WITHOUT defaults. `.partial()` keeps a field's
 * `.default()`, so an update schema derived from an input schema would fill every field the caller
 * left out and overwrite the stored value with it.
 */
const statusFields = {
  name: z.string().trim().min(1).max(40),
  color: hexColor,
  isDone: z.boolean(),
};
export const statusInputSchema = z.object({
  ...statusFields,
  isDone: statusFields.isDone.default(false),
});
export const statusUpdateSchema = z.object(statusFields).partial();
/** Moves everything that uses a deleted status to another one (the nearest one when omitted). */
export const statusDeleteSchema = z.object({ replaceWith: id.optional() });
export const statusReorderSchema = z.object({ ids: z.array(id).min(1) });

/**
 * Kinds of calendar. Only local ones hold cards; a `source` calendar holds the read-only events of
 * a connected source. More kinds can be added without a migration.
 */
export const CALENDAR_KINDS = ["local", "source"] as const;
export const calendarInputSchema = z.object({
  name: z.string().trim().min(1).max(40),
  color: hexColor,
});
export const calendarUpdateSchema = calendarInputSchema.partial();
/** Moves the cards of a deleted calendar to another one (the default calendar when omitted). */
export const calendarDeleteSchema = z.object({ replaceWith: id.optional() });
export const calendarReorderSchema = z.object({ ids: z.array(id).min(1) });

export const labelInputSchema = z.object({
  name: z.string().trim().min(1).max(40),
  color: hexColor,
});
export const labelUpdateSchema = labelInputSchema.partial();

const userName = z.string().trim().min(1).max(80);
/** Same bounds as the auth library enforces (`minPasswordLength` in the web app's auth setup). */
export const PASSWORD_MIN_LENGTH = 8;
export const PASSWORD_MAX_LENGTH = 128;
const userPassword = z.string().min(PASSWORD_MIN_LENGTH).max(PASSWORD_MAX_LENGTH);

export const userCreateSchema = z.object({
  name: userName,
  email: z.string().trim().toLowerCase().email(),
  password: userPassword,
  role: z.enum(["admin", "member"]).default("member"),
});

/** What an administrator may change about somebody's account. `active: false` deactivates it. */
export const userUpdateSchema = z
  .object({ name: userName, role: z.enum(["admin", "member"]), active: z.boolean() })
  .partial();
/** The temporary password an administrator sets; the person must replace it at the next sign-in. */
export const passwordResetSchema = z.object({ password: userPassword });

/** What a person may change about their own account. The email is read-only for now. */
export const accountUpdateSchema = z.object({ name: userName }).partial();

/**
 * The change-password form. The auth library checks the current password and the length again on
 * the server; this schema gives the form its messages before anything is sent. Each issue carries
 * the field it belongs to in `path`.
 */
export const passwordChangeSchema = z
  .object({
    currentPassword: z.string().min(1).max(PASSWORD_MAX_LENGTH),
    newPassword: userPassword,
    confirmPassword: z.string(),
  })
  .refine((v) => v.newPassword === v.confirmPassword, {
    message: "The two passwords do not match",
    path: ["confirmPassword"],
  })
  .refine((v) => v.newPassword !== v.currentPassword, {
    message: "The new password must differ from the current one",
    path: ["newPassword"],
  });

const dateRange = (value: { start: Date; end: Date }) => value.end >= value.start;
const rangeMessage = { message: "end must not be before start", path: ["end"] };

export const cardCreateSchema = z
  .object({
    /** Existing project to link; when absent a new project is created from `projectName`. */
    projectId: id.optional(),
    projectName: z.string().trim().min(1).max(120).optional(),
    title: z.string().trim().max(120).optional(),
    start: z.coerce.date(),
    end: z.coerce.date(),
    allDay: z.boolean().default(false),
    shortNotes: z.string().max(2000).optional(),
    statusId: id.optional(),
    /** The calendar of the card; the default calendar when absent. */
    calendarId: id.optional(),
    labelIds: z.array(id).default([]),
    memberIds: z.array(id).default([]),
    /** New projects only: start from a template... */
    templateId: id.optional(),
    /** ...or from a copy of an existing project (settings, and the note with its files). */
    cloneFromProjectId: id.optional(),
    /** Copy the note (and its files) too; true when omitted. */
    cloneNote: z.boolean().optional(),
  })
  .refine((v) => Boolean(v.projectId) !== Boolean(v.projectName), {
    message: "Provide either projectId or projectName",
    path: ["projectName"],
  })
  .refine((v) => !(v.templateId && v.cloneFromProjectId), {
    message: "Choose either a template or a project to clone",
    path: ["cloneFromProjectId"],
  })
  .refine((v) => !(v.projectId && (v.templateId || v.cloneFromProjectId)), {
    message: "A template or clone source applies to new projects only",
    path: ["templateId"],
  })
  .refine(dateRange, rangeMessage);

export const cardUpdateSchema = z
  .object({
    title: z.string().trim().max(120).nullable(),
    start: z.coerce.date(),
    end: z.coerce.date(),
    allDay: z.boolean(),
    shortNotes: z.string().max(2000).nullable(),
    statusId: id,
    calendarId: id,
    progress,
    labelIds: z.array(id),
    memberIds: z.array(id),
  })
  .partial()
  .refine((v) => !v.start || !v.end || v.end >= v.start, rangeMessage);

export const projectUpdateSchema = z
  .object({
    statusId: id,
    progress,
    color: hexColor.nullable(),
    labelIds: z.array(id),
    memberIds: z.array(id),
    /** The folder of the project tree it sits in; null = uncategorized. */
    folderId: id.nullable(),
  })
  .partial();

/** A folder of the project tree. */
export const FOLDER_MAX_DEPTH = 8;
/** The two trees: the projects' and the templates'. */
export const FOLDER_KINDS = ["project", "template"] as const;
export type FolderKind = (typeof FOLDER_KINDS)[number];
export const folderCreateSchema = z.object({
  kind: z.enum(FOLDER_KINDS).default("project"),
  name: z.string().trim().min(1).max(80),
  parentId: id.nullable().default(null),
});
export const folderKindQuerySchema = z.object({ kind: z.enum(FOLDER_KINDS).default("project") });

/** A project made on its own, without a card: optionally from a template, in a folder. */
export const projectCreateSchema = z.object({
  name: z.string().trim().min(1).max(120),
  folderId: id.nullable().default(null),
  templateId: id.nullable().default(null),
});
export const folderUpdateSchema = z
  .object({
    name: z.string().trim().min(1).max(80),
    parentId: id.nullable(),
  })
  .partial();
export type ProjectCreateInput = z.infer<typeof projectCreateSchema>;
/** What a caller may pass: the kind defaults to projects, the parent to the top level. */
export type FolderCreateInput = z.input<typeof folderCreateSchema>;
export type FolderUpdateInput = z.infer<typeof folderUpdateSchema>;

/** Body of "save a version": the label is optional. */
export const versionCreateSchema = z.object({
  label: z.string().trim().min(1).max(120).optional(),
});
/** What a template pre-fills when a project is created from it. */
export const templateDefaultsSchema = z.object({
  statusId: id.nullable().default(null),
  labelIds: z.array(id).default([]),
  memberIds: z.array(id).default([]),
  /** Length of the first card, in minutes. */
  durationMin: z
    .number()
    .int()
    .min(5)
    .max(7 * 24 * 60)
    .default(60),
  /** Added to the top of the note as a checklist. */
  checklist: z.array(z.string().trim().min(1).max(200)).max(50).default([]),
});

const noteDoc = z.object({ type: z.literal("doc") }).passthrough();

const templateFields = {
  name: z.string().trim().min(1).max(80),
  /** Replaced as a whole when sent: the settings left out of it go back to their defaults. */
  defaults: templateDefaultsSchema,
  /** Note content as editor JSON. */
  note: noteDoc.nullable(),
  /** The folder of the template tree it sits in; null = uncategorized. */
  folderId: id.nullable(),
};
export const templateInputSchema = z.object({
  ...templateFields,
  defaults: templateFields.defaults.default({
    statusId: null,
    labelIds: [],
    memberIds: [],
    durationMin: 60,
    checklist: [],
  }),
  note: templateFields.note.default(null),
  folderId: templateFields.folderId.default(null),
});
/** Only the fields that are sent change (see the note on update schemas above). */
export const templateUpdateSchema = z.object(templateFields).partial();

export const saveAsTemplateSchema = z.object({ name: z.string().trim().min(1).max(80) });

export const cardRangeQuerySchema = z.object({
  from: z.coerce.date(),
  to: z.coerce.date(),
});

export type StatusInput = z.infer<typeof statusInputSchema>;
export type CalendarInput = z.infer<typeof calendarInputSchema>;
export type LabelInput = z.infer<typeof labelInputSchema>;
export type UserCreateInput = z.infer<typeof userCreateSchema>;
export type UserUpdateInput = z.infer<typeof userUpdateSchema>;
export type AccountUpdateInput = z.infer<typeof accountUpdateSchema>;
export type PasswordChangeInput = z.infer<typeof passwordChangeSchema>;
export type CardCreateInput = z.infer<typeof cardCreateSchema>;
export type CardUpdateInput = z.infer<typeof cardUpdateSchema>;
export type TemplateDefaults = z.infer<typeof templateDefaultsSchema>;
export type TemplateInput = z.input<typeof templateInputSchema>;
export type TemplateUpdateInput = z.infer<typeof templateUpdateSchema>;
export type VersionCreateInput = z.infer<typeof versionCreateSchema>;
export type ProjectUpdateInput = z.infer<typeof projectUpdateSchema>;

const clock = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, "Expected HH:mm");

export const workspaceUpdateSchema = z
  .object({
    name: z.string().trim().min(1).max(80),
    timeZone: z.string().refine(
      (tz) => {
        try {
          new Intl.DateTimeFormat("en", { timeZone: tz });
          return true;
        } catch {
          return false;
        }
      },
      { message: "Unknown IANA time zone" },
    ),
    workDayStart: clock,
    workDayEnd: clock,
    firstDayOfWeek: z.number().int().min(0).max(6),
  })
  .partial();

/**
 * What an API token may do. Every token can read; `write` adds cards and projects, `notes` adds
 * text to project notes.
 */
export const API_TOKEN_SCOPES = ["read", "write", "notes"] as const;
export type ApiTokenScope = (typeof API_TOKEN_SCOPES)[number];
/** Longest life in days that a new token may be given; a token without one never expires. */
export const API_TOKEN_MAX_DAYS = 3650;
export const apiTokenCreateSchema = z.object({
  name: z.string().trim().min(1).max(60),
  // "read" is added whatever was asked, and the order is the canonical one.
  scopes: z
    .array(z.enum(API_TOKEN_SCOPES))
    .max(API_TOKEN_SCOPES.length)
    .default([])
    .transform((scopes) => API_TOKEN_SCOPES.filter((s) => s === "read" || scopes.includes(s))),
  expiresInDays: z.number().int().min(1).max(API_TOKEN_MAX_DAYS).nullable().default(null),
});
export type ApiTokenCreateInput = z.infer<typeof apiTokenCreateSchema>;
export const aiAccessSwitchSchema = z.object({ enabled: z.boolean() });

/** Calendar views a person can pick as their default. */
export const CALENDAR_VIEWS = ["timeGridDay", "timeGridWeek", "dayGridMonth", "listWeek"] as const;
export type CalendarView = (typeof CALENDAR_VIEWS)[number];
/** How the project tree is ordered: by name, or by the most recent change. */
export const PROJECT_SORTS = ["name", "modified"] as const;
export type ProjectSort = (typeof PROJECT_SORTS)[number];
export const userPreferencesSchema = z
  .object({
    calendarView: z.enum(CALENDAR_VIEWS).nullable(),
    projectSort: z.enum(PROJECT_SORTS).nullable(),
    /** Calendars this person chose to hide; unknown ids are ignored. */
    hiddenCalendarIds: z.array(id).max(200),
  })
  .partial();
export type UserPreferencesInput = z.infer<typeof userPreferencesSchema>;

/**
 * Longest text that one addition to a note may carry, in characters: far more than a model writes
 * in one call, so that it only stops abuse. A note has no size limit of its own.
 */
export const NOTE_APPEND_MAX_CHARS = 500_000;
/**
 * Largest request body that carries such a text: every character may be sent as a six byte JSON
 * escape (`\u00e0`).
 */
export const NOTE_APPEND_MAX_BODY = 4 * 1024 * 1024;

/** Text that an AI client adds to a note. */
export const noteAppendSchema = z
  .object({
    // Only empty lines around the text are dropped: the indentation of its first line matters.
    markdown: z
      .string()
      .transform((text) => text.replace(/^\s*\n/, "").trimEnd())
      .refine((text) => text.length > 0, { message: "There is no text to add" })
      .refine((text) => text.length <= NOTE_APPEND_MAX_CHARS, {
        message: `Too long: at most ${NOTE_APPEND_MAX_CHARS} characters in one call, add the rest with another`,
      }),
    position: z.enum(["end", "top"]).default("end"),
    underHeading: z.string().trim().min(1).max(200).optional(),
  })
  .refine((input) => !(input.underHeading && input.position === "top"), {
    message: "underHeading adds at the end of that section: leave position out",
    path: ["position"],
  });
export type NoteAppendInput = z.infer<typeof noteAppendSchema>;
