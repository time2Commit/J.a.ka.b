import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { expect, test } from "@playwright/test";
import { STORAGE_STATE, todayInRome } from "./helpers";

test.use({ storageState: STORAGE_STATE });

test("text added by an AI client appears in the open note, attributed to its owner", async ({
  page,
}) => {
  const api = page.request;
  const day = todayInRome();
  const card = await api.post("/api/cards", {
    data: { projectName: "Noted by a client", start: `${day}T08:00:00Z`, end: `${day}T09:00:00Z` },
  });
  const { card: created } = (await card.json()) as { card: { projectId: string } };
  await page.goto(`/projects/${created.projectId}`);
  await expect(page.getByTestId("note-status")).toHaveAttribute("data-status", "connected");
  const editor = page.getByRole("textbox", { name: "Write the project note…" });
  await editor.click();
  await page.keyboard.type("Typed by hand");

  await api.patch("/api/ai-access", { data: { enabled: true } });
  const issued = await api.post("/api/ai-access/tokens", {
    data: { name: "E2E notes", scopes: ["notes"] },
  });
  const { id, token } = (await issued.json()) as { id: string; token: string };
  const { endpoint } = (await (await api.get("/api/ai-access")).json()) as { endpoint: string };

  const client = new Client({ name: "e2e", version: "1.0.0" });
  try {
    await client.connect(
      new StreamableHTTPClientTransport(new URL(endpoint), {
        requestInit: { headers: { authorization: `Bearer ${token}` } },
      }),
    );
    const answer = await client.callTool({
      name: "append_to_note",
      arguments: {
        project: created.projectId,
        markdown: "## From a client\n\n- [ ] call the supplier",
      },
    });
    expect(answer.isError, JSON.stringify(answer.content)).toBeFalsy();

    // No reload: the open editor receives it, after what was typed there.
    await expect(editor.getByRole("heading", { name: "From a client" })).toBeVisible();
    await expect(editor.getByRole("checkbox")).not.toBeChecked();
    await expect(editor).toContainText(/Typed by hand.*From a client.*call the supplier/);

    // "Show authors" gives the added text to the owner of the token.
    await page.getByRole("button", { name: "Show authors" }).click();
    const added = editor.locator("[data-author]", { hasText: "call the supplier" });
    await expect(added).toHaveAttribute("data-author", /.+/);
    const typed = editor.locator("[data-author]", { hasText: "Typed by hand" });
    expect(await added.getAttribute("data-author")).toBe(await typed.getAttribute("data-author"));
    await page.getByRole("button", { name: "Show authors" }).click();

    await page.getByRole("button", { name: "Version history" }).click();
    await expect(page.getByTestId("version-list")).toContainText("Before AI addition");
  } finally {
    await client.close();
    await api.delete(`/api/ai-access/tokens/${id}`);
    await api.patch("/api/ai-access", { data: { enabled: false } });
  }
});
