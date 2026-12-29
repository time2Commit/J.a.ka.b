import { aiAccessSwitchSchema } from "@jakab/shared";
import { listApiTokens } from "@/server/api-tokens";
import { appOrigin, parseBody, prisma, route } from "@/server/http";
import { getWorkspace } from "@/server/workspace";

/** The switch of the access for AI clients, the address they connect to, and the caller's tokens. */
export const GET = route(
  async (_req, { actor }) => {
    const [workspace, tokens] = await Promise.all([
      getWorkspace(prisma),
      listApiTokens(prisma, actor.id),
    ]);
    return { enabled: workspace.aiAccessEnabled, endpoint: `${appOrigin()}/api/mcp`, tokens };
  },
  { admin: true },
);

/** Turns the access on or off for the whole workspace. */
export const PATCH = route(
  async (req) => {
    const { enabled } = await parseBody(req, aiAccessSwitchSchema);
    await prisma.workspace.upsert({
      where: { id: "default" },
      update: { aiAccessEnabled: enabled },
      create: { aiAccessEnabled: enabled },
    });
    return { enabled };
  },
  { admin: true },
);
