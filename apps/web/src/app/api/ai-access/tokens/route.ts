import { apiTokenCreateSchema } from "@jakab/shared";
import { NextResponse } from "next/server";
import { createApiToken } from "@/server/api-tokens";
import { parseBody, prisma, route } from "@/server/http";

/** A new token for the calling administrator. This answer is the only one that carries it. */
export const POST = route(
  async (req, { actor }) => {
    const input = await parseBody(req, apiTokenCreateSchema);
    const token = await createApiToken(prisma, actor.id, input);
    return NextResponse.json(token, { status: 201, headers: { "Cache-Control": "no-store" } });
  },
  { admin: true },
);
