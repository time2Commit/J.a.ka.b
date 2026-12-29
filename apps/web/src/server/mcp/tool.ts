import { ZodError } from "zod";
import { HttpError, TooManyRequests } from "../errors";
import { limiterFor, type RateLimitRule } from "../rate-limit";

/** What went wrong, in words meant for the caller; anything else stays in the server log. */
function explain(error: unknown) {
  if (error instanceof HttpError) return error.message;
  if (error instanceof ZodError) {
    return `Invalid input: ${error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ")}`;
  }
  // Two clients creating the same name at once: the database has the last word.
  if ((error as { code?: string } | null)?.code === "P2002") return "Already exists";
  console.error(error);
  return "Internal error";
}

/** The answer of a tool: a line for the person, the data for the model (text and structured). */
async function answer(run: () => Promise<[summary: string, data: Record<string, unknown>]>) {
  try {
    const [summary, data] = await run();
    return {
      content: [{ type: "text" as const, text: `${summary}\n${JSON.stringify(data)}` }],
      structuredContent: data,
    };
  } catch (error) {
    return { content: [{ type: "text" as const, text: explain(error) }], isError: true };
  }
}

/**
 * `answer`, counted against the limits of one token. Calls are counted one by one: a single
 * request of an older client may carry a batch of them.
 */
export function limitedAnswer(tokenId: string, ...rules: RateLimitRule[]): typeof answer {
  return (run) =>
    answer(async () => {
      for (const rule of rules) {
        const { allowed, retryAfterMs } = limiterFor(rule).hit(tokenId);
        if (!allowed) throw new TooManyRequests(Math.max(1, Math.ceil(retryAfterMs / 1000)));
      }
      return run();
    });
}
