const DOUBLE_QUOTE_AT_AN_END = /^\s*[“”„"«»「」『』]|[“”„"«»「」『』]\s*$/;

/** A passage of the book in quote marks, unless it brings its own: speech would show them doubled. */
export function quoted(text: string): string {
  return DOUBLE_QUOTE_AT_AN_END.test(text) ? text : `“${text}”`;
}
