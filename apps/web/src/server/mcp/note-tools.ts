import type { PrismaClient } from "@jakab/db";
import { NOTE_APPEND_MAX_CHARS } from "@jakab/shared";
import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import type { TokenActor } from "../api-tokens";
import { collabAppend } from "../collab";
import { LIMITS } from "../rate-limit";
import { projectRef } from "./inputs";
import { cut, resolveProject } from "./read";
import { limitedAnswer } from "./tool";

/** The tool of the `notes` scope, on the server of one request. */
export function registerNoteTools(
  server: McpServer,
  db: PrismaClient,
  actor: TokenActor,
  authorization: string,
) {
  const limited = limitedAnswer(actor.tokenId, LIMITS.mcpTool, LIMITS.mcpWrite);

  server.registerTool(
    "append_to_note",
    {
      description:
        "Adds Markdown to the note of a project: at the end (default), at the top, or at the end of the section under a heading (underHeading, its exact text). Headings, lists, checklists, tables, code and http(s) links are kept; images and files cannot be added. Existing text is never changed. Long texts are fine: the answer repeats only the start of what was added.",
      inputSchema: z.object({
        project: projectRef,
        markdown: z.string().min(1).max(NOTE_APPEND_MAX_CHARS),
        position: z.enum(["end", "top"]).optional(),
        underHeading: z.string().trim().min(1).max(200).optional(),
      }),
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    ({ project, ...addition }) =>
      limited(async () => {
        const { id, name } = await resolveProject(db, project);
        const data = await collabAppend<{ added: string }>(id, authorization, addition);
        return ["Text added to the note.", { projectId: id, projectName: cut(name), ...data }];
      }),
  );
}
