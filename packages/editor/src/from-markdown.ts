/**
 * Markdown (GFM) to note content, for text that arrives from outside the editor. The text is
 * untrusted: only the nodes and marks listed here can come out of it. Links keep only `http(s)`
 * addresses, HTML stays visible text, images are never loaded and no file reference or mention can
 * be made.
 */
import type { JSONContent } from "@tiptap/core";
import { Lexer, type Token, type Tokens } from "marked";
import { ATTRIBUTED_BLOCKS } from "./block-attribution";
import { noteSchema } from "./document";

/*
 * Limits against texts made to stall the parser or to blow up in memory. They follow the cost of
 * the parsing, not the length of the text: a long note written by a person stays well inside them.
 */
/**
 * The parser slows down quadratically with the `*` and `_` of one run of text (a paragraph, a list
 * item, a table cell): the sum of the squares of their counts stays under the square of this.
 */
const MAX_EMPHASIS = 8_000;
/** Longest run of spaces: the parser is quadratic on these too. */
const MAX_SPACES = 1_000;
const MAX_DEPTH = 12;
/** A table pads every row to its full width: a few KB could otherwise make millions of cells. */
const MAX_TABLE_CELLS = 50_000;

/** What may stand before a line of a table inside a list. */
const LIST_MARKERS = /^(?:[ \t>]*(?:[-+*]|\d{1,9}[.)])[ \t])*/;

/** The `|---|---|` line under the header of a table. */
function isTableRule(line: string) {
  const rest = line.replace(LIST_MARKERS, "");
  return /^[|:\- \t>]*$/.test(rest) && rest.includes("-") && rest.includes("|");
}

/** An upper bound of the cells of the tables of a text: no table goes past an empty line. */
function tableCells(markdown: string) {
  let cells = 0;
  for (const run of markdown.split(/\n(?:[ \t]*\n)+/)) {
    let columns = 0;
    let rows = 0;
    for (const line of run.split("\n")) {
      if (isTableRule(line)) columns = Math.max(columns, line.split("|").length);
      if (columns > 0) rows++;
    }
    cells += columns * rows;
  }
  return cells;
}

/** Markdown that cannot be turned into a note. The message is meant for who sent it. */
export class NoteMarkdownError extends Error {}

const tooComplex = () =>
  new NoteMarkdownError(
    "The text is too deeply nested, or has too much formatting in one paragraph: split it or simplify it",
  );

const LEXER_OPTIONS = { gfm: true, breaks: true };

/**
 * Refuses, before the costly part of the parsing, a text that would stall it. The block pass is
 * cheap and tells which runs of text the inline pass will read: code blocks are not among them.
 */
function assertParsable(text: string) {
  if (text.match(/[^\S\n]+/g)?.some((spaces) => spaces.length > MAX_SPACES)) {
    throw new NoteMarkdownError(`Too many spaces in a row: at most ${MAX_SPACES}`);
  }
  if (tableCells(text) > MAX_TABLE_CELLS) {
    throw new NoteMarkdownError("The table is too large: add it in smaller parts");
  }
  const lexer = new Lexer(LEXER_OPTIONS);
  lexer.blockTokens(text, lexer.tokens);
  const emphasis = lexer.inlineQueue.reduce(
    (sum, { src }) => sum + (src.match(/[*_]/g)?.length ?? 0) ** 2,
    0,
  );
  if (emphasis > MAX_EMPHASIS ** 2) throw tooComplex();
}

type Mark = NonNullable<JSONContent["marks"]>[number];

const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };

const decode = (text: string) =>
  text.replace(/&(#x[0-9a-f]{1,6}|#\d{1,7}|amp|lt|gt|quot|apos);/gi, (entity, name: string) => {
    if (name[0] !== "#") return ENTITIES[name.toLowerCase()]!;
    const code =
      name[1]?.toLowerCase() === "x" ? parseInt(name.slice(2), 16) : Number(name.slice(1));
    return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : entity;
  });

/** The address when it is an absolute `http(s)` one, else null. */
function webAddress(href: string) {
  const value = decode(href).trim();
  return /^https?:\/\/\S+$/i.test(value) ? value : null;
}

const textNode = (text: string, marks: Mark[]): JSONContent[] =>
  text === "" ? [] : [{ type: "text", text, ...(marks.length > 0 && { marks }) }];

const withMark = (marks: Mark[], mark: Mark) =>
  marks.some((m) => m.type === mark.type) ? marks : [...marks, mark];

function inline(tokens: Token[], marks: Mark[], depth: number): JSONContent[] {
  if (depth > MAX_DEPTH) throw tooComplex();
  return tokens.flatMap((token): JSONContent[] => {
    switch (token.type) {
      case "strong":
        return inline(
          (token as Tokens.Strong).tokens,
          withMark(marks, { type: "bold" }),
          depth + 1,
        );
      case "em":
        return inline((token as Tokens.Em).tokens, withMark(marks, { type: "italic" }), depth + 1);
      case "del":
        return inline((token as Tokens.Del).tokens, withMark(marks, { type: "strike" }), depth + 1);
      case "codespan":
        // Code excludes every other mark.
        return textNode((token as Tokens.Codespan).text, [{ type: "code" }]);
      case "br":
        return [{ type: "hardBreak" }];
      case "checkbox":
        return [];
      case "escape":
        return textNode((token as Tokens.Escape).text, marks);
      case "link": {
        const link = token as Tokens.Link;
        const href = webAddress(link.href);
        return inline(
          link.tokens,
          href ? withMark(marks, { type: "link", attrs: { href } }) : marks,
          depth + 1,
        );
      }
      case "image": {
        const image = token as Tokens.Image;
        const href = webAddress(image.href);
        return textNode(
          decode(image.text || href || ""),
          href ? withMark(marks, { type: "link", attrs: { href } }) : marks,
        );
      }
      case "text": {
        const text = token as Tokens.Text;
        if (text.tokens) return inline(text.tokens, marks, depth + 1);
        return textNode(decode(text.text), marks);
      }
      default:
        // HTML and anything unknown: shown as it was written.
        return textNode(token.raw, marks);
    }
  });
}

const paragraph = (content: JSONContent[]): JSONContent => ({
  type: "paragraph",
  ...(content.length > 0 && { content }),
});

/** List items and quotes must hold something, and an item must start with a paragraph. */
const startingWithParagraph = (content: JSONContent[]) =>
  content[0]?.type === "paragraph" ? content : [paragraph([]), ...content];

function list(token: Tokens.List, depth: number): JSONContent[] {
  // Checkboxes and plain items can be mixed in Markdown, not in a note: one list per run.
  const lists: JSONContent[] = [];
  const first = typeof token.start === "number" ? token.start : 1;
  token.items.forEach((item, index) => {
    const type = item.task ? "taskList" : token.ordered ? "orderedList" : "bulletList";
    let current = lists.at(-1);
    if (current?.type !== type) {
      current = {
        type,
        ...(type === "orderedList" && { attrs: { start: first + index } }),
        content: [],
      };
      lists.push(current);
    }
    const content = startingWithParagraph(blocks(item.tokens, depth + 1));
    current.content!.push(
      item.task
        ? { type: "taskItem", attrs: { checked: Boolean(item.checked) }, content }
        : { type: "listItem", content },
    );
  });
  return lists;
}

function table(token: Tokens.Table, depth: number): JSONContent {
  const row = (cells: Tokens.TableCell[], type: "tableHeader" | "tableCell"): JSONContent => ({
    type: "tableRow",
    content: cells.map((cell) => ({
      type,
      content: [paragraph(inline(cell.tokens, [], depth + 1))],
    })),
  });
  return {
    type: "table",
    content: [
      row(token.header, "tableHeader"),
      ...token.rows.map((cells) => row(cells, "tableCell")),
    ],
  };
}

function blocks(tokens: Token[], depth: number): JSONContent[] {
  if (depth > MAX_DEPTH) throw tooComplex();
  return tokens.flatMap((token): JSONContent[] => {
    switch (token.type) {
      case "space":
      case "def":
      case "checkbox":
        return [];
      case "paragraph":
        return [paragraph(inline((token as Tokens.Paragraph).tokens, [], depth))];
      case "text": {
        // The text of an item in a list without blank lines.
        const text = token as Tokens.Text;
        return [paragraph(inline(text.tokens ?? [text], [], depth))];
      }
      case "heading": {
        const heading = token as Tokens.Heading;
        const content = inline(heading.tokens, [], depth);
        return [{ type: "heading", attrs: { level: heading.depth }, content }];
      }
      case "code": {
        const code = token as Tokens.Code;
        const language = code.lang?.trim().split(/\s+/)[0]?.slice(0, 40) || null;
        return [{ type: "codeBlock", attrs: { language }, content: textNode(code.text, []) }];
      }
      case "blockquote": {
        const content = blocks((token as Tokens.Blockquote).tokens, depth + 1);
        return [{ type: "blockquote", content: content.length > 0 ? content : [paragraph([])] }];
      }
      case "list":
        return list(token as Tokens.List, depth);
      case "table":
        return [table(token as Tokens.Table, depth)];
      case "hr":
        return [{ type: "horizontalRule" }];
      default:
        // HTML and anything unknown: shown as it was written.
        return [paragraph(textNode(token.raw.trim(), []))];
    }
  });
}

/** The top-level blocks that the Markdown makes, valid for the note schema. */
export function markdownToNoteBlocks(markdown: string): JSONContent[] {
  // What the parser will really read: the checks must count the same lines and spaces.
  const text = markdown.replaceAll("\0", "").replace(/\r\n?/g, "\n");
  let content: JSONContent[];
  try {
    assertParsable(text);
    content = blocks(new Lexer(LEXER_OPTIONS).lex(text), 0);
  } catch (error) {
    // The parser itself can run out of stack on extreme nesting.
    if (error instanceof RangeError) throw tooComplex();
    throw error;
  }
  if (content.length === 0) throw new NoteMarkdownError("There is no text to add");
  const doc = noteSchema().nodeFromJSON({ type: "doc", content });
  doc.check();
  // Read back from the schema: neighbouring pieces of text with the same marks become one.
  return (doc.toJSON() as JSONContent).content!;
}

/** Marks who wrote every block, as the editor does for text typed by a person. */
export function attributeBlocks(nodes: JSONContent[], userId: string, at: number): JSONContent[] {
  return nodes.map((node) => ({
    ...node,
    ...(ATTRIBUTED_BLOCKS.includes(node.type ?? "") && {
      attrs: { ...node.attrs, lastEditedBy: userId, lastEditedAt: at },
    }),
    ...(node.content && { content: attributeBlocks(node.content, userId, at) }),
  }));
}
