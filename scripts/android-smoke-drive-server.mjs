/**
 * The smallest WebDAV server the Android smoke check can pick a book from:
 * one folder with one book, read-only, behind a password. It runs on the
 * machine the emulator runs on, which reaches it through `adb reverse`.
 */
import { createServer } from "node:http";

export const DRIVE_ACCOUNT = { username: "reader", password: "emulator-only" };
export const DRIVE_FOLDER = "Novels";

/** Serves `book` (bytes) as /dav/Novels/<name>; resolves to `{ port, close }`. */
export async function serveDrive(name, book) {
  const authorization = `Basic ${Buffer.from(`${DRIVE_ACCOUNT.username}:${DRIVE_ACCOUNT.password}`).toString("base64")}`;
  const file = `/dav/${DRIVE_FOLDER}/${encodeURIComponent(name)}`;
  const entry = (href, size) => `<D:response><D:href>${href}</D:href><D:propstat><D:prop>${
    size === undefined
      ? "<D:resourcetype><D:collection/></D:resourcetype>"
      : `<D:resourcetype/><D:getcontentlength>${size}</D:getcontentlength><D:getetag>"1"</D:getetag>`
  }</D:prop><D:status>HTTP/1.1 200 OK</D:status></D:propstat></D:response>`;
  const entries = {
    "/dav/": [entry("/dav/"), entry(`/dav/${DRIVE_FOLDER}/`)],
    [`/dav/${DRIVE_FOLDER}/`]: [entry(`/dav/${DRIVE_FOLDER}/`), entry(file, book.length)],
    [file]: [entry(file, book.length)],
  };
  const server = createServer((request, response) => {
    request.resume();
    if (request.headers.authorization !== authorization) {
      response.writeHead(401, { "www-authenticate": 'Basic realm="drive"' }).end();
      return;
    }
    const path = new URL(request.url, "http://drive").pathname;
    const found = entries[path] ?? entries[`${path}/`];
    if (request.method === "PROPFIND" && found) {
      const shown = request.headers.depth === "0" ? found.slice(0, 1) : found;
      response.writeHead(207, { "content-type": "application/xml; charset=utf-8" });
      response.end(`<?xml version="1.0" encoding="utf-8"?><D:multistatus xmlns:D="DAV:">${shown.join("")}</D:multistatus>`);
    } else if (request.method === "GET" && path === file) {
      response.writeHead(200, { "content-type": "application/epub+zip", "content-length": book.length, etag: '"1"' });
      response.end(book);
    } else {
      response.writeHead(404).end();
    }
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  return { port: server.address().port, close: () => server.close() };
}
