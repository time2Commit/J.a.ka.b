import { jsonToMarkdown, jsonToYdoc, ydocToJson } from "@jakab/editor";
import { markdownToNoteBlocks } from "@jakab/editor/from-markdown";
import { describe, expect, it } from "vitest";
import * as Y from "yjs";
import { appendToNote, PlaceError, type Place } from "./append";

const note = (markdown: string) =>
  jsonToYdoc({ type: "doc", content: markdownToNoteBlocks(markdown) });

const add = (doc: Y.Doc, place: Place, markdown = "NEW", userId = "u1") => {
  appendToNote(doc, markdownToNoteBlocks(markdown), place, userId);
  return jsonToMarkdown(ydocToJson(doc)).trimEnd();
};

const SECTIONS = "# A\n\none\n\n## A1\n\ntwo\n\n# B\n\nthree";

describe("appendToNote", () => {
  it("adds at the end or at the top", () => {
    expect(add(note("old"), { position: "end" })).toBe("old\n\nNEW");
    expect(add(note("old"), { position: "top" })).toBe("NEW\n\nold");
  });

  it("goes before the empty lines at the end", () => {
    const doc = jsonToYdoc({
      type: "doc",
      content: [...markdownToNoteBlocks("old"), { type: "paragraph" }],
    });
    add(doc, { position: "end" });
    expect(ydocToJson(doc).content!.map((n) => n.content?.[0]?.text)).toEqual([
      "old",
      "NEW",
      undefined,
    ]);
  });

  it("adds at the end of a section, its subsections included", () => {
    expect(add(note(SECTIONS), { position: "end", underHeading: "## a" })).toBe(
      "# A\n\none\n\n## A1\n\ntwo\n\nNEW\n\n# B\n\nthree",
    );
    expect(add(note(SECTIONS), { position: "end", underHeading: "B" })).toBe(`${SECTIONS}\n\nNEW`);
  });

  it("finds a heading written as the Markdown of the note shows it", () => {
    for (const [heading, asked] of [
      ["Phase \\[1\\]", "## Phase \\[1\\]"],
      ["**Big** plan", "**Big** plan"],
      ["#1 priority", "#1 priority"],
    ] as const) {
      expect(add(note(`# ${heading}`), { position: "end", underHeading: asked })).toContain("NEW");
    }
  });

  it("refuses a heading that is missing or repeated, and changes nothing", () => {
    for (const [markdown, underHeading] of [
      [SECTIONS, "C"],
      ["# X\n\n# X", "X"],
    ] as const) {
      const doc = note(markdown);
      const before = Y.encodeStateAsUpdate(doc);
      expect(() => add(doc, { position: "end", underHeading })).toThrow(PlaceError);
      expect(Y.encodeStateAsUpdate(doc)).toEqual(before);
    }
  });

  it("keeps formatting and attributes the text to the person", () => {
    const doc = note("old");
    const users = new Y.PermanentUserData(doc);
    const added = "## H\n\n- [x] **bold** [l](https://example.com)";
    expect(add(doc, { position: "end" }, added)).toBe(`old\n\n${added}`);
    add(doc, { position: "end" }, "again");

    const heading = doc.getXmlFragment("default").get(1) as Y.XmlElement;
    expect(heading.getAttribute("level")).toBe(2);
    expect(users.getUserByClientId(heading._item!.id.client)).toBe("u1");
    expect(heading._item!.id.client).not.toBe(doc.clientID);
  });
});
