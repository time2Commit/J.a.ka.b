import { HttpError } from "./errors";

const baseUrl = () =>
  process.env.COLLAB_INTERNAL_URL ?? `http://localhost:${process.env.COLLAB_PORT ?? 1234}`;

/**
 * Asks the collab server to act on a live note. The user's cookie is forwarded, so the collab
 * server authorizes the call exactly as it does a WebSocket connection; the caller's address
 * goes along so that session checks are rate-limited per person, not all together.
 */
export async function collabPost<T>(path: string, req: Request, body: unknown = {}) {
  const cookie = req.headers.get("cookie");
  const clientIp = req.headers.get("x-forwarded-for");
  let res: Response;
  try {
    res = await fetch(`${baseUrl()}${path}`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        ...(cookie ? { cookie } : {}),
        ...(clientIp ? { "x-forwarded-for": clientIp } : {}),
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(15_000),
    });
  } catch {
    throw new HttpError(503, "Collaboration server unavailable");
  }
  const data = (await res.json().catch(() => ({}))) as T & { error?: string };
  if (!res.ok) throw new HttpError(res.status === 401 ? 502 : res.status, data.error ?? "Failed");
  return data;
}

/**
 * Asks the collab server to add text to a note for an AI client. Its token goes along instead of a
 * cookie: the collab server has the web app check it.
 */
export async function collabAppend<T>(projectId: string, authorization: string, body: unknown) {
  let res: Response;
  try {
    res = await fetch(
      `${baseUrl()}/internal/projects/${encodeURIComponent(projectId)}/note/append`,
      {
        method: "POST",
        headers: { "content-type": "application/json", authorization },
        body: JSON.stringify(body),
        // A very long addition takes a while: giving up on one that then succeeds would make the
        // client add it twice.
        signal: AbortSignal.timeout(60_000),
      },
    );
  } catch {
    throw new HttpError(503, "Collaboration server unavailable");
  }
  const data = (await res.json().catch(() => ({}))) as T & { error?: string };
  if (!res.ok) throw new HttpError(res.status, data.error ?? "Failed");
  return data;
}

/**
 * Closes the live note connections of a person whose sessions were just closed (deactivated, or
 * password reset): the collab server checks the session only when a connection opens. Returns
 * false when the collab server could not be reached; the sessions are closed all the same, so the
 * person cannot connect again.
 */
export async function disconnectFromNotes(req: Request, userId: string) {
  try {
    await collabPost(`/internal/users/${encodeURIComponent(userId)}/disconnect`, req);
    return true;
  } catch (error) {
    console.error("Could not close the live note connections of a signed-out account", error);
    return false;
  }
}
