import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { expect, test } from "@playwright/test";
import { STORAGE_STATE, todayInRome } from "./helpers";

test.use({ storageState: STORAGE_STATE });

test("a card created by an AI client appears on the open board, marked as such", async ({
  page,
}) => {
  await page.goto("/");
  await expect(page.getByRole("button", { name: "New card" })).toBeVisible();

  const api = page.request;
  await api.patch("/api/ai-access", { data: { enabled: true } });
  const created = await api.post("/api/ai-access/tokens", {
    data: { name: "E2E writer", scopes: ["write"] },
  });
  const { id, token } = (await created.json()) as { id: string; token: string };
  const { endpoint } = (await (await api.get("/api/ai-access")).json()) as { endpoint: string };

  const client = new Client({ name: "e2e", version: "1.0.0" });
  try {
    await client.connect(
      new StreamableHTTPClientTransport(new URL(endpoint), {
        requestInit: { headers: { authorization: `Bearer ${token}` } },
      }),
    );
    const answer = await client.callTool({
      name: "create_card",
      arguments: { newProjectName: "From a client", start: `${todayInRome()}T10:00` },
    });
    expect(answer.isError).toBeFalsy();

    // No reload: the board hears about it on its live connection.
    const card = page.locator(".fc-event", { hasText: "From a client" });
    await expect(card).toBeVisible();
    await expect(card.getByRole("img", { name: "Last changed through AI" })).toBeVisible();
  } finally {
    await client.close();
    await api.delete(`/api/ai-access/tokens/${id}`);
    await api.patch("/api/ai-access", { data: { enabled: false } });
  }
});
