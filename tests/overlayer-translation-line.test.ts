import assert from "node:assert/strict";
import test from "node:test";
import { SENTENCE_GLOSS_ATTRIBUTE } from "../src/components/sentence-gloss.ts";

const { visibleRects } = await import("../public/foliate-js/overlayer.js") as {
  visibleRects: (range: unknown) => Array<{ left: number; top: number; width: number; height: number }>;
};

const rect = (left: number, top: number, width: number, height: number) => ({ left, top, width, height });
type Box = ReturnType<typeof rect>;
interface TextNode { data: string; line: Box; covered: boolean }

/**
 * A page of one-line text nodes with one translation line, and a range over the
 * covered ones. `reported` is what the browser gives for the whole range. A
 * part of a text node is as wide as its share of the characters.
 */
function rangeOver(reported: Box[], texts: TextNode[], lineCovered: boolean, from = 0, to?: number) {
  const ownerDocument = {
    createTreeWalker: () => {
      let next = 0;
      return { nextNode: () => texts[next++] ?? null };
    },
    createRange: () => {
      let node: TextNode;
      let start = 0;
      let end = 0;
      return {
        setStart: (at: TextNode, offset: number) => { node = at; start = offset; },
        setEnd: (_at: TextNode, offset: number) => { end = offset; },
        getClientRects: () => {
          const { line, data } = node;
          const each = line.width / data.length;
          return [rect(line.left + each * start, line.top, each * (end - start), line.height)];
        },
      };
    },
  };
  const page = {
    nodeType: 1,
    ownerDocument,
    closest: () => null,
    querySelectorAll: (selector: string) =>
      (selector === `[${SENTENCE_GLOSS_ATTRIBUTE}]` ? [{ covered: lineCovered }] : []),
  };
  const covered = texts.filter((text) => text.covered);
  const last = covered[covered.length - 1];
  return {
    collapsed: false,
    commonAncestorContainer: page,
    startContainer: covered[0],
    startOffset: from,
    endContainer: last,
    endOffset: to ?? last.data.length,
    getClientRects: () => reported,
    intersectsNode: (node: { covered: boolean }) => node.covered,
  };
}

const text = (line: Box, covered = true): TextNode => ({ data: "0123456789", line, covered });

test("a mark on a translated sentence leaves the translation line alone", () => {
  const translation = rect(100, 40, 600, 24);
  const first = rect(100, 70, 540, 20);
  const second = rect(100, 100, 300, 20);
  assert.deepEqual(
    visibleRects(rangeOver([translation, first, second], [text(first), text(second)], true)),
    [first, second],
  );
});

test("a mark over whole paragraphs follows their text, not the box with the translation in it", () => {
  const paragraph = rect(100, 40, 600, 80);
  const first = rect(100, 70, 540, 20);
  const next = rect(100, 140, 400, 20);
  assert.deepEqual(
    visibleRects(rangeOver([paragraph, next], [text(first), text(next)], true)),
    [first, next],
  );
});

test("a mark that starts and ends inside its text keeps those ends", () => {
  const first = rect(100, 70, 500, 20);
  const last = rect(100, 100, 500, 20);
  const outside = rect(100, 130, 500, 20);
  assert.deepEqual(
    visibleRects(rangeOver([], [text(first), text(last), text(outside, false)], true, 4, 6)),
    [rect(300, 70, 300, 20), rect(100, 100, 300, 20)],
  );
});

test("without a translation line in the range the browser's own boxes stand", () => {
  const wide = rect(100, 70, 600, 24);
  assert.deepEqual(visibleRects(rangeOver([wide], [text(rect(0, 0, 10, 10))], false)), [wide]);
});
