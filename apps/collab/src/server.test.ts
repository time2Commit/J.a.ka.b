import { HocuspocusProvider, HocuspocusProviderWebsocket } from "@hocuspocus/provider";
import { createPrismaClient } from "@jakab/db";
import { NOTE_FIELD, noteDocumentName, ydocToJson } from "@jakab/editor";
import { createServer, type Server as HttpServer } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import WebSocket from "ws";
import * as Y from "yjs";
import { createCollabServer } from "./server";

const prisma = createPrismaClient();
const run = Date.now().toString(36);
const ORIGIN = "http://localhost:3000";

let web: HttpServer;
/** `x-forwarded-for` of every session check the fake web app received. */
const forwardedFor: (string | undefined)[] = [];
/** People whose session the fake web app no longer accepts. */
const signedOut = new Set<string>();
let collab: ReturnType<typeof createCollabServer>;
let statusId: string;
let projectId: string;
const providers: HocuspocusProvider[] = [];
const sockets: HocuspocusProviderWebsocket[] = [];
const leftovers: string[] = [];

/** Stand-in for the web app: "cookie: s=<name>" is a valid session for that user. */
function startFakeWeb() {
  return new Promise<HttpServer>((resolve) => {
    const server = createServer((req, res) => {
      forwardedFor.push(req.headers["x-forwarded-for"] as string | undefined);
      if (req.url === "/api/internal/note-access") {
        res.setHeader("content-type", "application/json");
        const client = /^Bearer jkb_(\w+)$/.exec(req.headers.authorization ?? "")?.[1];
        if (!client) {
          res.statusCode = 401;
          return void res.end(JSON.stringify({ error: "Invalid or expired token" }));
        }
        return void res.end(
          JSON.stringify({
            user: { id: `u-${client}`, name: client, color: "#ef4444" },
            tokenName: `${client}'s client`,
          }),
        );
      }
      const match = /s=(\w+)/.exec(req.headers.cookie ?? "");
      res.setHeader("content-type", "application/json");
      if (!match || signedOut.has(match[1]!)) return void res.end("null");
      const name = match[1]!;
      res.end(
        JSON.stringify({
          user: {
            id: `u-${name}`,
            name,
            avatarColor: "#ef4444",
            // Names tell the role and the state: "admin…" administers, "off…" is deactivated,
            // "temp…" still has the temporary password of a reset.
            role: name.startsWith("admin") ? "admin" : "member",
            deactivatedAt: name.startsWith("off") ? "2026-11-16T10:00:00.000Z" : null,
            mustChangePassword: name.startsWith("temp"),
          },
        }),
      );
    });
    server.listen(0, () => resolve(server));
  });
}

function connect(opts: { cookie?: string; origin?: string; name?: string; forwardedFor?: string }) {
  const headers: Record<string, string> = { origin: opts.origin ?? ORIGIN };
  if (opts.cookie) headers.cookie = opts.cookie;
  if (opts.forwardedFor) headers["x-forwarded-for"] = opts.forwardedFor;
  // The browser sends cookies by itself; in Node the headers are added to the handshake.
  class WebSocketWithHeaders extends WebSocket {
    constructor(url: string, protocols?: string | string[]) {
      super(url, protocols, { headers });
    }
  }
  const doc = new Y.Doc();
  const websocketProvider = new HocuspocusProviderWebsocket({
    url: collab.webSocketURL,
    WebSocketPolyfill: WebSocketWithHeaders,
  });
  const provider = new HocuspocusProvider({
    websocketProvider,
    name: opts.name ?? noteDocumentName(projectId),
    document: doc,
    token: "session",
  });
  // With an explicit websocket provider the document must be attached to it by hand.
  provider.attach();
  providers.push(provider);
  sockets.push(websocketProvider);
  const outcome = new Promise<"synced" | "denied">((resolve) => {
    provider.on("synced", () => resolve("synced"));
    provider.on("authenticationFailed", () => resolve("denied"));
  });
  return { doc, provider, outcome };
}

const until = async (check: () => Promise<boolean> | boolean, ms = 8000) => {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await check()) return;
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error("timeout");
};

beforeAll(async () => {
  web = await startFakeWeb();
  collab = createCollabServer({
    db: prisma,
    port: 0,
    webUrl: `http://localhost:${(web.address() as AddressInfo).port}`,
    allowedOrigin: ORIGIN,
    storeDebounceMs: 100,
    maxPayloadBytes: 1024 * 1024,
  });
  await collab.listen();
  statusId = (
    await prisma.status.create({ data: { name: `S ${run}`, color: "#111111", order: 95 } })
  ).id;
  const name = `Collab ${run}`;
  projectId = (
    await prisma.project.create({
      data: { name, nameNormalized: name.toLowerCase(), statusId, createdById: "u" },
    })
  ).id;
});

afterAll(async () => {
  providers.forEach((p) => p.destroy());
  sockets.forEach((s) => s.destroy());
  await collab.destroy();
  web.close();
  await prisma.project.deleteMany({ where: { id: { in: [projectId, ...leftovers] } } });
  await prisma.status.deleteMany({ where: { id: statusId } });
  await prisma.$disconnect();
});

const paragraph = (doc: Y.Doc, text: string) => {
  const fragment = doc.getXmlFragment(NOTE_FIELD);
  const node = new Y.XmlElement("paragraph");
  node.insert(0, [new Y.XmlText(text)]);
  fragment.push([node]);
};

describe("collab server", () => {
  it("closes a connection that sends a message above the size limit", async () => {
    const socket = new WebSocket(collab.webSocketURL, { headers: { origin: ORIGIN } });
    const code = await new Promise<number>((resolve, reject) => {
      socket.on("open", () => socket.send(Buffer.alloc(2 * 1024 * 1024)));
      socket.on("close", (c) => resolve(c));
      socket.on("error", reject);
    });
    expect(code).toBe(1009);
  });

  it("rejects connections without a session, from another origin, or to unknown documents", async () => {
    expect(await connect({}).outcome).toBe("denied");
    expect(await connect({ cookie: "s=anna", origin: "http://evil.example.com" }).outcome).toBe(
      "denied",
    );
    expect(await connect({ cookie: "s=anna", name: noteDocumentName("missing") }).outcome).toBe(
      "denied",
    );
    expect(await connect({ cookie: "s=anna", name: "other:thing" }).outcome).toBe("denied");
  });

  it("tells the web app who is connecting, so session checks are not counted all together", async () => {
    forwardedFor.length = 0;
    expect(await connect({ cookie: "s=anna", forwardedFor: "203.0.113.7" }).outcome).toBe("synced");
    expect(forwardedFor).toContain("203.0.113.7");
  });

  it("syncs edits between two users and persists them in Postgres", async () => {
    const anna = connect({ cookie: "s=anna" });
    const luca = connect({ cookie: "s=luca" });
    expect(await anna.outcome).toBe("synced");
    expect(await luca.outcome).toBe("synced");

    paragraph(anna.doc, "Hello from Anna");
    await until(() => luca.doc.getXmlFragment(NOTE_FIELD).length === 1);
    expect(ydocToJson(luca.doc).content?.[0]?.content?.[0]?.text).toBe("Hello from Anna");

    await until(async () => {
      const note = await prisma.noteDocument.findUnique({ where: { projectId } });
      return Boolean(note?.yState && note.json);
    });
    const stored = await prisma.noteDocument.findUniqueOrThrow({ where: { projectId } });
    expect(stored.updatedBy).toMatch(/^u-(anna|luca)$/);
    expect(JSON.stringify(stored.json)).toContain("Hello from Anna");

    // Presence: both users are visible to each other through the awareness protocol.
    anna.provider.setAwarenessField("user", { name: "anna", color: "#ef4444" });
    await until(() =>
      [...(luca.provider.awareness?.getStates().values() ?? [])].some(
        (s) => (s as { user?: { name: string } }).user?.name === "anna",
      ),
    );
  });

  it("restores the persisted content for a user who connects later", async () => {
    const late = connect({ cookie: "s=marta" });
    expect(await late.outcome).toBe("synced");
    expect(ydocToJson(late.doc).content?.[0]?.content?.[0]?.text).toBe("Hello from Anna");
  });

  it("builds the live document from the stored JSON when a note was created from content", async () => {
    const name = `Collab imported ${run}`;
    const imported = await prisma.project.create({
      data: { name, nameNormalized: name.toLowerCase(), statusId, createdById: "u" },
    });
    try {
      await prisma.noteDocument.create({
        data: {
          projectId: imported.id,
          json: {
            type: "doc",
            content: [{ type: "paragraph", content: [{ type: "text", text: "From an archive" }] }],
          },
        },
      });
      const reader = connect({ cookie: "s=anna", name: noteDocumentName(imported.id) });
      expect(await reader.outcome).toBe("synced");
      expect(JSON.stringify(ydocToJson(reader.doc))).toContain("From an archive");
    } finally {
      // Removed after the server is gone: it still holds the document and would write it back.
      leftovers.push(imported.id);
    }
  });

  it("rejects a session whose account was deactivated or still has a temporary password", async () => {
    expect(await connect({ cookie: "s=offline" }).outcome).toBe("denied");
    expect(await connect({ cookie: "s=temporary" }).outcome).toBe("denied");
  });

  describe("closing the connections of a signed-out person", () => {
    const disconnect = (userId: string, cookie?: string, method = "POST") =>
      fetch(`http://localhost:${collab.address.port}/internal/users/${userId}/disconnect`, {
        method,
        headers: cookie ? { cookie } : {},
      });

    it("is for administrators only", async () => {
      expect((await disconnect("u-anna")).status).toBe(401);
      expect((await disconnect("u-anna", "s=nobody; x=1")).status).toBe(403);
      expect((await disconnect("u-anna", "s=luca")).status).toBe(403);
      expect((await disconnect("u-anna", "s=offadmin")).status).toBe(401);
      expect((await disconnect("u-anna", "s=tempadmin")).status).toBe(401);
      expect((await disconnect("u-anna", "s=admin1", "GET")).status).toBe(405);
    });

    it("closes every connection of that person and of nobody else", async () => {
      const piero = connect({ cookie: "s=piero" });
      const pieroAgain = connect({ cookie: "s=piero" });
      const sara = connect({ cookie: "s=sara" });
      expect(await piero.outcome).toBe("synced");
      expect(await pieroAgain.outcome).toBe("synced");
      expect(await sara.outcome).toBe("synced");
      const refused = { piero: false, pieroAgain: false, sara: false };
      piero.provider.on("authenticationFailed", () => (refused.piero = true));
      pieroAgain.provider.on("authenticationFailed", () => (refused.pieroAgain = true));
      sara.provider.on("authenticationFailed", () => (refused.sara = true));

      // The web app closed Piero's sessions, then asks to close his live connections.
      signedOut.add("piero");
      const res = await disconnect("u-piero", "s=admin1");
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ closed: 2 });

      // His browser reconnects by itself and is refused; Sara keeps working.
      await until(() => refused.piero && refused.pieroAgain);
      paragraph(sara.doc, "Sara is still here");
      await until(async () =>
        JSON.stringify(
          (await prisma.noteDocument.findUnique({ where: { projectId } }))?.json ?? {},
        ).includes("Sara is still here"),
      );
      expect(refused.sara).toBe(false);
      expect(JSON.stringify(ydocToJson(piero.doc))).not.toContain("Sara is still here");

      // Nobody of that name is connected any more: nothing to close.
      expect(await (await disconnect("u-piero", "s=admin1")).json()).toEqual({ closed: 0 });
      signedOut.delete("piero");
    });
  });

  describe("versions", () => {
    const url = (path: string) => `http://localhost:${collab.address.port}${path}`;
    const post = (path: string, cookie?: string, body: unknown = {}) =>
      fetch(url(path), {
        method: "POST",
        headers: { "content-type": "application/json", ...(cookie ? { cookie } : {}) },
        body: JSON.stringify(body),
      });

    it("refuses version requests without a valid session", async () => {
      expect((await post(`/internal/projects/${projectId}/versions`)).status).toBe(401);
      expect((await post(`/internal/projects/missing/versions`, "s=anna")).status).toBe(401);
    });

    it("saves a manual version, restores it non-destructively and updates connected editors", async () => {
      const anna = connect({ cookie: "s=anna" });
      expect(await anna.outcome).toBe("synced");

      const saved = await post(`/internal/projects/${projectId}/versions`, "s=anna", {
        label: "First draft",
      });
      expect(saved.status).toBe(201);
      const { id: versionId } = (await saved.json()) as { id: string };
      const stored = await prisma.noteVersion.findUniqueOrThrow({ where: { id: versionId } });
      expect(stored).toMatchObject({ reason: "manual", label: "First draft" });
      expect(JSON.stringify(stored.json)).toContain("Hello from Anna");

      paragraph(anna.doc, "Added later");
      await until(async () =>
        JSON.stringify(
          (await prisma.noteDocument.findUnique({ where: { projectId } }))?.json ?? null,
        ).includes("Added later"),
      );

      const restored = await post(
        `/internal/projects/${projectId}/versions/${versionId}/restore`,
        "s=luca",
      );
      expect(restored.status).toBe(200);
      const { preRestoreVersionId } = (await restored.json()) as { preRestoreVersionId: string };

      // The content that was live before the restore is kept as a version.
      const safety = await prisma.noteVersion.findUniqueOrThrow({
        where: { id: preRestoreVersionId },
      });
      expect(safety.reason).toBe("pre_restore");
      expect(JSON.stringify(safety.json)).toContain("Added later");

      // The connected editor sees the restored content, and so does the database.
      await until(() => !JSON.stringify(ydocToJson(anna.doc)).includes("Added later"));
      expect(JSON.stringify(ydocToJson(anna.doc))).toContain("Hello from Anna");
      await until(
        async () =>
          !JSON.stringify(
            (await prisma.noteDocument.findUnique({ where: { projectId } }))?.json ?? null,
          ).includes("Added later"),
      );
      expect(await prisma.activity.count({ where: { projectId, type: "version.restored" } })).toBe(
        1,
      );

      expect(
        (await post(`/internal/projects/${projectId}/versions/nope/restore`, "s=anna")).status,
      ).toBe(404);
    });

    it("takes an automatic version when the last editor leaves", async () => {
      // A project nobody else is connected to, so this client really is the last one.
      const name = `Collab solo ${run}`;
      const solo = await prisma.project.create({
        data: { name, nameNormalized: name.toLowerCase(), statusId, createdById: "u" },
      });
      try {
        const marta = connect({ cookie: "s=marta", name: noteDocumentName(solo.id) });
        expect(await marta.outcome).toBe("synced");
        const stored = async (text: string) => {
          const note = await prisma.noteDocument.findUnique({ where: { projectId: solo.id } });
          return JSON.stringify(note?.json ?? null).includes(text);
        };
        const versions = () =>
          prisma.noteVersion.findMany({
            where: { projectId: solo.id },
            orderBy: { createdAt: "asc" },
          });

        // The first save of a note with content is its baseline version.
        paragraph(marta.doc, "Baseline");
        await until(async () => (await versions()).length === 1);

        // Within the interval nothing new is taken, until the last editor leaves.
        paragraph(marta.doc, "Written before leaving");
        await until(() => stored("Written before leaving"));
        expect(await versions()).toHaveLength(1);

        marta.provider.destroy();
        await until(async () => (await versions()).length === 2);
        const last = (await versions())[1]!;
        expect(last.reason).toBe("auto");
        expect(last.authors).toEqual(["u-marta"]);
        expect(JSON.stringify(last.json)).toContain("Written before leaving");
      } finally {
        await prisma.project.delete({ where: { id: solo.id } });
      }
    });
  });

  describe("additions by AI clients", () => {
    const append = (id: string, body: unknown, bearer: string | null = "jkb_nina") =>
      fetch(`http://localhost:${collab.address.port}/internal/projects/${id}/note/append`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          ...(bearer ? { authorization: `Bearer ${bearer}` } : {}),
        },
        body: JSON.stringify(body),
      });

    async function newProject(name: string) {
      const project = await prisma.project.create({
        data: { name, nameNormalized: name.toLowerCase(), statusId, createdById: "u" },
      });
      leftovers.push(project.id);
      return project.id;
    }
    const versions = (id: string) =>
      prisma.noteVersion.findMany({ where: { projectId: id }, orderBy: { createdAt: "asc" } });

    const stored = async (id: string, text: string) =>
      JSON.stringify(
        (await prisma.noteDocument.findUnique({ where: { projectId: id } }))?.json,
      ).includes(text);

    it("adds a very long text, and more after it", async () => {
      const id = await newProject(`Collab long ${run}`);
      const paragraph = "Una **lunga** riga con [link](https://example.com), così com'è.\n\n";
      const long = paragraph.repeat(Math.floor(500_000 / paragraph.length));
      for (const markdown of [long, `${long.slice(0, -2)} fine-seconda`]) {
        const res = await append(id, { markdown });
        expect(res.status).toBe(200);
        const answer = (await res.json()) as { added: string; addedCharacters: number };
        expect(answer.added.length).toBeLessThanOrEqual(1_001);
        expect(answer.addedCharacters).toBeGreaterThan(400_000);
      }
      expect(await stored(id, "fine-seconda")).toBe(true);
    }, 120_000);

    it("changes nothing in an archived project", async () => {
      const id = await newProject(`Collab archived ${run}`);
      await prisma.project.update({ where: { id }, data: { archivedAt: new Date() } });
      const res = await append(id, { markdown: "x" });
      expect(res.status).toBe(409);
      expect(await prisma.noteDocument.findUnique({ where: { projectId: id } })).toBeNull();
    });

    it("refuses requests without a good token, a project or a valid text", async () => {
      expect((await append(projectId, { markdown: "x" }, null)).status).toBe(401);
      expect((await append(projectId, { markdown: "x" }, "nope")).status).toBe(401);
      expect((await append("missing", { markdown: "x" })).status).toBe(404);
      expect((await append(projectId, { markdown: " " })).status).toBe(400);
      expect((await append(projectId, { markdown: "à".repeat(500_001) })).status).toBe(400);
      const before = await prisma.noteDocument.findUnique({ where: { projectId } });
      expect((await append(projectId, { markdown: "x", underHeading: "Nope" })).status).toBe(400);
      expect(await prisma.noteDocument.findUnique({ where: { projectId } })).toEqual(before);
    });

    it("writes into a note nobody has open, keeping what was there as a version", async () => {
      const id = await newProject(`Collab append ${run}`);
      await prisma.noteDocument.create({
        data: {
          projectId: id,
          json: {
            type: "doc",
            content: [{ type: "paragraph", content: [{ type: "text", text: "Imported" }] }],
          },
        },
      });

      const res = await append(id, { markdown: "- [ ] call the supplier" });
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({
        position: "end",
        added: "- [ ] call the supplier\n",
        addedCharacters: 24,
      });

      const note = await prisma.noteDocument.findUniqueOrThrow({ where: { projectId: id } });
      expect(JSON.stringify(note.json)).toContain("call the supplier");
      expect(note.updatedBy).toBe("u-nina");
      const [before] = await versions(id);
      expect(before).toMatchObject({ reason: "pre_ai", createdBy: "u-nina" });
      expect(JSON.stringify(before!.json)).not.toContain("call the supplier");
      expect(
        await prisma.activity.findFirst({ where: { projectId: id, type: "note.appended" } }),
      ).toMatchObject({ userId: "u-nina", payload: { via: "mcp", token: "nina's client" } });
    });

    it("shows the text at once to whoever has the note open", async () => {
      const id = await newProject(`Collab live ${run}`);
      const anna = connect({ cookie: "s=anna", name: noteDocumentName(id) });
      expect(await anna.outcome).toBe("synced");
      paragraph(anna.doc, "By Anna");
      await until(async () => (await versions(id)).length === 1);
      paragraph(anna.doc, "Also by Anna");
      await until(async () =>
        JSON.stringify(
          (await prisma.noteDocument.findUnique({ where: { projectId: id } }))?.json,
        ).includes("Also by Anna"),
      );

      expect((await append(id, { markdown: "First addition", position: "top" })).status).toBe(200);
      await until(() => JSON.stringify(ydocToJson(anna.doc)).includes("First addition"));
      expect(ydocToJson(anna.doc).content?.map((n) => n.content?.[0]?.text)).toEqual([
        "First addition",
        "By Anna",
        "Also by Anna",
      ]);
      // A second addition soon after does not save another version.
      expect((await append(id, { markdown: "Second addition" })).status).toBe(200);
      expect((await versions(id)).map((v) => v.reason)).toEqual(["auto", "pre_ai"]);

      // Once the person has typed again, the next addition saves what they wrote first.
      paragraph(anna.doc, "After");
      await until(() => stored(id, "After"));
      expect((await append(id, { markdown: "Third addition" })).status).toBe(200);
      const saved = (await versions(id)).filter((v) => v.reason === "pre_ai");
      expect(saved).toHaveLength(2);
      expect(JSON.stringify(saved[1]!.json)).toContain("After");
      await until(async () => {
        const json = JSON.stringify(
          (await prisma.noteDocument.findUnique({ where: { projectId: id } }))?.json,
        );
        return ["First addition", "Second addition", "After", "Third addition"].every((t) =>
          json.includes(t),
        );
      });
    });
  });
});
