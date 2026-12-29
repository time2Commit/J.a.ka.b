/** Arguments that several tools take. */
import { z } from "zod";

export const when = z
  .string()
  .max(32)
  .describe("YYYY-MM-DD or YYYY-MM-DDTHH:mm, in the workspace time zone");
export const id = z.string().trim().min(1).max(60);
export const projectRef = z
  .string()
  .trim()
  .min(1)
  .max(200)
  .describe("Project id or exact project name");
