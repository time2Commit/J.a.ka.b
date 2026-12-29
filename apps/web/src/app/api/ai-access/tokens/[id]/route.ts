import { revokeApiToken } from "@/server/api-tokens";
import { prisma, route } from "@/server/http";

/** An administrator revokes one of their own tokens. */
export const DELETE = route<{ id: string }>(
  async (_req, { actor, params }) => {
    await revokeApiToken(prisma, actor.id, params.id);
  },
  { admin: true },
);
