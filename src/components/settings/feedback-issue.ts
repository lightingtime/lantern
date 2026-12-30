/**
 * Turns what the reader wrote on the feedback page into a GitHub "new issue"
 * link. Only text shown on that page goes in: nothing about books, notes or keys
 * is ever added here.
 */
export const ISSUES_URL = "https://github.com/OA-Creation/lantern/issues";

const TITLE_CHARS = 60;
/**
 * GitHub refuses an address over about 8 KB. A signed-out reader is sent through
 * the sign-in page, which encodes the address a second time and makes it up to
 * two thirds longer, so the link itself stays well below that.
 */
const MAX_URL_CHARS = 4_800;
/** Where the system itself refuses long links (`platform.needsShortLinks`). */
const SHORT_URL_CHARS = 2_000;

export interface FeedbackIssue {
  /** The new-issue page, filled in. */
  readonly url: string;
  /** Set when the text is too long for a link: copy it, the page asks for a paste. */
  readonly copy: string | null;
}

export function feedbackIssue(input: {
  kindLabel: string;
  message: string;
  device: string;
  pasteHere: string;
  shortLinks: boolean;
}): FeedbackIssue {
  const message = input.message.trim();
  const chars = [...message.split("\n", 1)[0].trim()];
  const start = chars.length > TITLE_CHARS ? `${chars.slice(0, TITLE_CHARS).join("")}…` : chars.join("");
  const title = `[${input.kindLabel}] ${start}`;
  const body = [message, input.device.trim()].filter(Boolean).join("\n\n---\n\n");
  const link = (text: string) => `${ISSUES_URL}/new?${new URLSearchParams({ title, body: text })}`;
  const url = link(body);
  return url.length <= (input.shortLinks ? SHORT_URL_CHARS : MAX_URL_CHARS) ? { url, copy: null } : { url: link(input.pasteHere), copy: body };
}
