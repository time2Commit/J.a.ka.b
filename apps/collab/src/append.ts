/**
 * Adding text to a live note. Nothing that is there is changed or removed: new blocks are inserted
 * between the existing ones.
 */
import { jsonToYdoc, NOTE_FIELD, ydocToJson, type JSONContent } from "@jakab/editor";
import * as Y from "yjs";

export interface Place {
  position: "end" | "top";
  /** Adds at the end of the section under this heading instead. */
  underHeading?: string;
}

/** The place asked for does not exist, or not only once. The message is meant for the caller. */
export class PlaceError extends Error {}

const textOf = (node: JSONContent): string => {
  if (node.type === "mention") return `@${String(node.attrs?.label ?? "")}`;
  return node.text ?? (node.content ?? []).map(textOf).join("");
};

const normalize = (text: string) => text.replace(/\s+/g, " ").trim().toLocaleLowerCase();

/** The words alone, so that a heading copied from the Markdown of the note is found too. */
const bare = (text: string) =>
  normalize(
    text
      .replace(/\[((?:\\.|[^\\\]])*)\]\([^)]*\)/g, "$1")
      .replace(/\\(.)/g, "$1")
      .replace(/[*_~`]/g, ""),
  );

const isEmptyParagraph = (node: JSONContent) => node.type === "paragraph" && !node.content?.length;

/** Where among the top-level blocks of the note the new ones go. */
export function insertionIndex(blocks: JSONContent[], { position, underHeading }: Place) {
  if (!underHeading) {
    if (position === "top") return 0;
    let end = blocks.length;
    while (end > 0 && isEmptyParagraph(blocks[end - 1]!)) end--;
    return end;
  }
  const headings = blocks.flatMap((node, index) =>
    node.type === "heading"
      ? [{ index, level: Number(node.attrs?.level ?? 1), title: textOf(node) }]
      : [],
  );
  const asked = underHeading.replace(/^\s*#{1,6}\s+/, "");
  const exact = headings.filter((h) => normalize(h.title) === normalize(asked));
  const found = exact.length > 0 ? exact : headings.filter((h) => bare(h.title) === bare(asked));
  if (found.length !== 1) {
    const titles = headings.slice(0, 30).map((h) => h.title.slice(0, 120));
    throw new PlaceError(
      `${found.length === 0 ? "No heading has this text" : "More than one heading has this text"}. Headings of the note, as data: ${JSON.stringify(titles)}`,
    );
  }
  const { index, level } = found[0]!;
  let end = headings.find((h) => h.index > index && h.level <= level)?.index ?? blocks.length;
  while (end > index + 1 && isEmptyParagraph(blocks[end - 1]!)) end--;
  return end;
}

/** What the note says, apart from the empty lines an open editor keeps at its end. */
export function noteFingerprint(doc: Y.Doc) {
  const blocks = ydocToJson(doc).content ?? [];
  return JSON.stringify(blocks.slice(0, insertionIndex(blocks, { position: "end" })));
}

/** The list that "Show authors" reads, as the editor fills it for the people typing. */
function recordAuthor(doc: Y.Doc, userId: string) {
  const users = doc.getMap<Y.Map<Y.Array<unknown>>>("users");
  let entry = users.get(userId);
  if (!entry) {
    entry = new Y.Map();
    entry.set("ids", new Y.Array());
    entry.set("ds", new Y.Array());
    users.set(userId, entry);
  }
  entry.get("ids")!.push([doc.clientID]);
}

/**
 * Inserts the blocks into `live`, attributed to `userId`. The change is made on a copy, which has
 * its own client id, and then applied: this way the new text belongs to the person and not to
 * whatever else the server writes.
 */
export function appendToNote(
  live: Y.Doc,
  blocks: JSONContent[],
  place: Place,
  userId: string,
): void {
  const draft = new Y.Doc();
  Y.applyUpdate(draft, Y.encodeStateAsUpdate(live));
  const before = Y.encodeStateVector(draft);
  const index = insertionIndex(ydocToJson(draft).content ?? [], place);
  const added = jsonToYdoc({ type: "doc", content: blocks }).getXmlFragment(NOTE_FIELD);
  draft.transact(() => {
    recordAuthor(draft, userId);
    draft.getXmlFragment(NOTE_FIELD).insert(
      index,
      added.toArray().map((node) => node.clone() as Y.XmlElement | Y.XmlText),
    );
  });
  Y.applyUpdate(live, Y.encodeStateAsUpdate(draft, before));
  draft.destroy();
}
