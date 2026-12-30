import { crc32 } from "node:zlib";

// A one-chapter EPUB long enough to page through: the opening of The Wind in
// the Willows (Kenneth Grahame, 1908, public domain), repeated. Stored, not
// deflated, so building it needs nothing beyond node.
export function longEpub(): Buffer {
  const paragraph = "The Mole had been working very hard all the morning, spring-cleaning his little "
    + "home. First with brooms, then with dusters; then on ladders and steps and chairs, with a brush "
    + "and a pail of whitewash; till he had dust in his throat and eyes, and splashes of whitewash all "
    + "over his black fur, and an aching back and weary arms.";
  const body = Array.from({ length: 160 }, (_, i) => `<p>${i + 1}. ${paragraph}</p>`).join("\n");
  const files: Array<[string, string]> = [
    ["mimetype", "application/epub+zip"],
    ["META-INF/container.xml", `<?xml version="1.0" encoding="UTF-8"?>
<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container"><rootfiles>
<rootfile full-path="EPUB/package.opf" media-type="application/oebps-package+xml"/></rootfiles></container>`],
    ["EPUB/package.opf", `<?xml version="1.0" encoding="UTF-8"?>
<package xmlns="http://www.idpf.org/2007/opf" version="3.0" unique-identifier="id" xml:lang="en">
<metadata xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:identifier id="id">urn:uuid:lantern-rapid-turn</dc:identifier>
<dc:title>The Wind in the Willows</dc:title><dc:language>en</dc:language>
<meta property="dcterms:modified">2026-12-22T00:00:00Z</meta></metadata>
<manifest><item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/>
<item id="c1" href="chapter.xhtml" media-type="application/xhtml+xml"/></manifest>
<spine><itemref idref="c1"/></spine></package>`],
    ["EPUB/nav.xhtml", `<?xml version="1.0" encoding="UTF-8"?>
<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops"><head><title>Contents</title></head>
<body><nav epub:type="toc"><ol><li><a href="chapter.xhtml">The River Bank</a></li></ol></nav></body></html>`],
    ["EPUB/chapter.xhtml", `<?xml version="1.0" encoding="UTF-8"?>
<html xmlns="http://www.w3.org/1999/xhtml" lang="en"><head><title>The River Bank</title></head>
<body><h1>The River Bank</h1>${body}</body></html>`],
  ];
  return storedZip(files);
}

// The same public-domain text split into `chapters` short chapters of
// `paragraphs` paragraphs each, for turning across chapter boundaries.
export function chapteredEpub(chapters: number, paragraphs: number): Buffer {
  const paragraph = "The Rat said nothing, but stooped and unfastened a rope and hauled on it; "
    + "then lightly stepped into a little boat which the Mole had not observed. It was painted blue "
    + "outside and white within, and was just the size for two animals.";
  const ids = Array.from({ length: chapters }, (_, i) => i + 1);
  const chapter = (n: number) => `<?xml version="1.0" encoding="UTF-8"?>
<html xmlns="http://www.w3.org/1999/xhtml" lang="en"><head><title>Chapter ${n}</title></head>
<body><h1>Chapter ${n}</h1>${Array.from({ length: paragraphs }, (_, i) =>
    `<p>${n}.${i + 1}. ${paragraph}</p>`).join("\n")}</body></html>`;
  return storedZip([
    ["mimetype", "application/epub+zip"],
    ["META-INF/container.xml", `<?xml version="1.0" encoding="UTF-8"?>
<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container"><rootfiles>
<rootfile full-path="EPUB/package.opf" media-type="application/oebps-package+xml"/></rootfiles></container>`],
    ["EPUB/package.opf", `<?xml version="1.0" encoding="UTF-8"?>
<package xmlns="http://www.idpf.org/2007/opf" version="3.0" unique-identifier="id" xml:lang="en">
<metadata xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:identifier id="id">urn:uuid:lantern-chapter-turn</dc:identifier>
<dc:title>The Wind in the Willows</dc:title><dc:language>en</dc:language>
<meta property="dcterms:modified">2026-12-23T00:00:00Z</meta></metadata>
<manifest><item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/>
${ids.map(n => `<item id="c${n}" href="c${n}.xhtml" media-type="application/xhtml+xml"/>`).join("\n")}</manifest>
<spine>${ids.map(n => `<itemref idref="c${n}"/>`).join("")}</spine></package>`],
    ["EPUB/nav.xhtml", `<?xml version="1.0" encoding="UTF-8"?>
<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops"><head><title>Contents</title></head>
<body><nav epub:type="toc"><ol>${ids.map(n => `<li><a href="c${n}.xhtml">Chapter ${n}</a></li>`).join("")}</ol></nav></body></html>`],
    ...ids.map(n => [`EPUB/c${n}.xhtml`, chapter(n)] as [string, string]),
  ]);
}

function storedZip(files: Array<[string, string]>): Buffer {
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  for (const [name, text] of files) {
    const data = Buffer.from(text);
    const nameBytes = Buffer.from(name);
    const crc = crc32(data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(10, 4);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(nameBytes.length, 26);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(10, 6);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(data.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(nameBytes.length, 28);
    central.writeUInt32LE(offset, 42);
    locals.push(local, nameBytes, data);
    centrals.push(central, nameBytes);
    offset += local.length + nameBytes.length + data.length;
  }
  const directory = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(files.length, 8);
  end.writeUInt16LE(files.length, 10);
  end.writeUInt32LE(directory.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, directory, end]);
}
