import { appOrigin, prisma } from "@/server/http";
import { handleMcpRequest } from "@/server/mcp/handler";

export const dynamic = "force-dynamic";

/**
 * The MCP endpoint for AI clients. It authenticates by API token only, never by cookie, so it
 * does not go through `route()`.
 */
const serve = (req: Request) => handleMcpRequest(prisma, req, { origin: appOrigin() });

export const GET = serve;
export const POST = serve;
export const DELETE = serve;
