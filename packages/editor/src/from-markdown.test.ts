import { describe, expect, it } from "vitest";
import { jsonToYdoc, ydocToJson } from "./document";
import { attributeBlocks, markdownToNoteBlocks, NoteMarkdownError } from "./from-markdown";
import { jsonToMarkdown } from "./markdown";

const through = (markdown: string) =>
  jsonToMarkdown({ type: "doc", content: markdownToNoteBlocks(markdown) }).trimEnd();

describe("markdownToNoteBlocks", () => {
  it.each([
    "# Title\n\nSome **bold**, *italic*, ~~gone~~ and `code`.",
    "- one\n- two\n  - nested",
    "3. three\n4. four",
    "- [ ] to do\n- [x] done",
    "> quoted",
    "```ts\nconst a = 1;\n```",
    "| a | b |\n| --- | --- |\n| 1 | 2 |",
    "[site](https://example.com)",
    "one\n\n---\n\ntwo",
  ])("keeps %j", (markdown) => {
    expect(through(markdown)).toBe(markdown);
  });

  it("splits a list that mixes checkboxes and plain items", () => {
    expect(markdownToNoteBlocks("- [ ] a\n- b").map((n) => n.type)).toEqual([
      "taskList",
      "bulletList",
    ]);
  });

  it("keeps only http(s) links", () => {
    const blocks = markdownToNoteBlocks(
      "[a](javascript:alert(1)) [b](data:text/html,x) [c](/api/export) [d](mario.rossi@example.com) [e](HTTP://example.com)",
    );
    const links = JSON.stringify(blocks).match(/"href":"[^"]*"/g);
    expect(links).toEqual(['"href":"HTTP://example.com"']);
    expect(through("[a](javascript:alert(1))")).toBe("a");
  });

  it("makes no file, image or mention and shows HTML as text", () => {
    const blocks = markdownToNoteBlocks(
      '![photo](https://example.com/a.png)\n\n<div data-file-embed data-attachment-id="x"></div>\n\nhi <b>@mario</b>',
    );
    const types = JSON.stringify(blocks);
    expect(types).not.toMatch(/fileEmbed|"mention"|"image"/);
    expect(through("a <b>x</b> &amp; y")).toBe("a \\<b\\>x\\</b\\> & y");
  });

  it("keeps line breaks and unescapes characters", () => {
    expect(markdownToNoteBlocks("a\nb")[0]!.content!.map((n) => n.type)).toEqual([
      "text",
      "hardBreak",
      "text",
    ]);
    expect(markdownToNoteBlocks("\\*not italic\\*")[0]!.content).toEqual([
      expect.objectContaining({ text: "*not italic*" }),
    ]);
  });

  it("survives a round trip through the collaborative document", () => {
    const content = markdownToNoteBlocks("## H\n\n- [x] **a** [l](https://example.com)\n\n`c`");
    const json = ydocToJson(jsonToYdoc({ type: "doc", content }));
    expect(jsonToMarkdown(json)).toBe(jsonToMarkdown({ type: "doc", content }));
  });

  it.each([
    ["nothing", "   \n\n"],
    ["deep quotes", `${"> ".repeat(40)}x`],
    ["very deep quotes", ">".repeat(20_000)],
    ["runs of delimiters", "*a_".repeat(7_000)],
    ["a huge table", `${"|a".repeat(2_000)}|\n${"|-".repeat(2_000)}|\n${"x\n".repeat(4_000)}`],
    [
      "a huge table in a list",
      `- ${"|a".repeat(300)}|\n  ${"|-".repeat(300)}|\n${"x\n".repeat(300)}`,
    ],
    ["a very long run of spaces", `a${" ".repeat(5_000)}b`],
    ["many heavy paragraphs", `${"*a_".repeat(1_000)}\n\n`.repeat(20)],
    ["heavy paragraphs with Windows line ends", `${"*a_".repeat(50)}\r\n`.repeat(400)],
    [
      "a huge table with Windows line ends",
      `${"|a".repeat(300)}|\r\n${"|-".repeat(300)}|\r\n${"x\r\n".repeat(300)}`,
    ],
    ["spaces split by null characters", `a${`${" ".repeat(900)}\0`.repeat(5)}b`],
  ])("refuses %s", (_name, markdown) => {
    expect(() => markdownToNoteBlocks(markdown)).toThrow(NoteMarkdownError);
  });

  it("takes a long note with plenty of formatting, tables and pipes", () => {
    const section =
      "## Part\n\nSome **bold** and _italic_ with a [link](https://example.com).\n\n" +
      "- [ ] **call** the supplier\n- [x] done\n\n| a | b |\n|---|---|\n| 1 | 2 |\n\n" +
      "Run `a | b | c` then check.\n\n";
    const long = section.repeat(2_000) + "- [ ] one more **thing**\n".repeat(1_500);
    expect(long.length).toBeGreaterThan(300_000);
    expect(markdownToNoteBlocks(long).length).toBeGreaterThan(10_000);
    // Code is not read for formatting, and every list item is read on its own.
    const code = `\`\`\`\n${"my_var_name = other_var_name\n".repeat(5_000)}\`\`\``;
    expect(() => markdownToNoteBlocks(code)).not.toThrow();
    const list = "- [ ] **call** the _supplier_\n".repeat(5_000);
    expect(() => markdownToNoteBlocks(list)).not.toThrow();
    expect(() => markdownToNoteBlocks(long.replaceAll("\n", "\r\n"))).not.toThrow();
    // Lines with pipes are no table without the line of dashes under a header.
    expect(() => markdownToNoteBlocks("a | b | c | d\n".repeat(20_000))).not.toThrow();
  });

  it("parses texts made to be slow quickly, or refuses them", () => {
    const started = Date.now();
    for (const text of [
      "*a_".repeat(4_000),
      "|".repeat(100_000) + "x",
      "[".repeat(2_000),
      "- ".repeat(10_000),
      "|a|\n".repeat(5_000),
      "a ".repeat(10_000),
    ]) {
      try {
        markdownToNoteBlocks(text);
      } catch (error) {
        expect(error).toBeInstanceOf(NoteMarkdownError);
      }
    }
    expect(Date.now() - started).toBeLessThan(5_000);
  });

  it("attributes every block, nested ones too", () => {
    const [list] = attributeBlocks(markdownToNoteBlocks("- a"), "u1", 5);
    expect(list!.content![0]!.content![0]!.attrs).toMatchObject({
      lastEditedBy: "u1",
      lastEditedAt: 5,
    });
  });
});
