import { appOrigin, prisma } from "@/server/http";
import { handleNoteAccess } from "@/server/mcp/handler";

export const dynamic = "force-dynamic";

/** For the collab server only (the reverse proxy does not forward `/api/internal`). */
export const GET = (req: Request) => handleNoteAccess(prisma, req, { origin: appOrigin() });
