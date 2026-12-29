/** Set on a change that arrives from an AI client, so that the activity log says so. */
export interface Via {
  tokenName: string;
  tool: string;
}

export const viaPayload = (via?: Via) =>
  via ? { via: "mcp", token: via.tokenName, tool: via.tool } : {};
