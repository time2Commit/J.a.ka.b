import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { expect, test } from "@playwright/test";
import { STORAGE_STATE } from "./helpers";

test.use({ storageState: STORAGE_STATE });

test("an administrator turns AI access on, creates a token shown once and revokes it", async ({
  page,
}) => {
  await page.goto("/settings");
  const toggle = page.getByLabel("Allow access with tokens (for the whole workspace)");
  await expect(toggle).not.toBeChecked();
  await toggle.click();
  await expect(toggle).toBeChecked();

  await page.locator("#token-name").fill("E2E client");
  await page.getByLabel("Create and change cards and projects").check();
  // Whether the token expires has to be chosen.
  const create = page.getByRole("button", { name: "Create token" });
  await expect(create).toBeDisabled();
  await page.getByRole("radio", { name: "Expires after" }).check();
  await page.getByLabel("Days before it expires").fill("45");
  await create.click();

  const dialog = page.getByRole("dialog", { name: "Copy your token now" });
  await expect(dialog.getByRole("textbox", { name: "Token" })).toHaveValue(/^jkb_[\w-]{43}$/);
  const token = await dialog.getByRole("textbox", { name: "Token" }).inputValue();
  await dialog.getByRole("button", { name: "Done" }).click();

  const list = page.getByRole("list", { name: "Your tokens" });
  await expect(list).toContainText("E2E client");
  await expect(list).toContainText("never used");
  await expect(list).toContainText("expires");
  await page.reload();
  await expect(list).toContainText("E2E client");
  await expect(page.locator("body")).not.toContainText(token);

  // A client connects to the address shown, with nothing but the token.
  const endpoint = await page.getByLabel("Address for the clients (MCP)").inputValue();
  const connect = async () => {
    const client = new Client({ name: "e2e", version: "1.0.0" });
    await client.connect(
      new StreamableHTTPClientTransport(new URL(endpoint), {
        requestInit: { headers: { authorization: `Bearer ${token}` } },
      }),
    );
    return client;
  };
  const client = await connect();
  const today = await client.callTool({ name: "get_workspace", arguments: {} });
  expect(today.structuredContent).toHaveProperty("timeZone");
  await client.close();
  await page.reload();
  await expect(list).toContainText("last used");

  await list.getByRole("button", { name: "Revoke E2E client" }).click();
  await page.getByRole("button", { name: "Revoke token" }).click();
  await expect(page.getByText("You have no tokens.")).toBeVisible();
  await expect(connect()).rejects.toThrow();

  await toggle.click();
  await expect(toggle).not.toBeChecked();
});
