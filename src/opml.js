import { SaxesParser } from "saxes";

function xml(value) {
  return value.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/gu, "").replace(/[&<>"']/gu, character =>
    ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&apos;" })[character]);
}

export function renderOPML({ groups = [], feeds = [] }) {
  const outline = feed => `<outline type="rss" text="${xml(feed.title)}" xmlUrl="${xml(feed.url)}"/>`;
  const folders = groups.map(({ title, feeds }) =>
    `<outline text="${xml(title)}">${feeds.map(outline).join("")}</outline>`);
  return `<?xml version="1.0" encoding="UTF-8"?>\n<opml version="2.0"><head><title>Reeder subscriptions</title></head><body>${[...folders, ...feeds.map(outline)].join("")}</body></opml>`;
}

function webURL(raw) {
  try {
    const url = new URL(raw);
    if (["http:", "https:"].includes(url.protocol) && !url.username && !url.password && !url.hash) {
      return url.href;
    }
  } catch {
    // Invalid entries are counted separately so they can be corrected.
  }
  return null;
}

function folderDestination(path, foldersByName) {
  if (!path.length) return { status: "top_level" };
  if (path.length > 1) return { status: "nested_path" };
  const matches = foldersByName.get(folderName(path[0])) ?? [];
  if (!matches.length) return { status: "new_folder" };
  if (matches.length > 1) return { status: "ambiguous_folder", folderIds: matches.map(folder => folder.id) };
  const [folder] = matches;
  return { status: folder.title === path[0] ? "existing_folder" : "name_collision", folderId: folder.id };
}

function folderName(title) {
  return title.normalize("NFC").trim().toLowerCase();
}

export function previewOPML(input, existing, folders) {
  if (input.length > 500_000) throw new Error("OPML accepts up to 500,000 characters.");
  const known = new Set(existing.map(feed => webURL(feed.url)).filter(Boolean));
  const foldersByName = new Map();
  for (const folder of folders ?? []) {
    const key = folderName(folder.title);
    const matches = foldersByName.get(key) ?? [];
    matches.push(folder);
    foldersByName.set(key, matches);
  }
  const imported = new Set();
  const subscriptions = [];
  let invalidEntries = 0;
  let outlines = 0;
  // A forgiving HTML parser can silently reparent a subscription or close
  // an incomplete file. Parse the entire XML document before any write.
  const parser = new SaxesParser();
  const stack = [];
  let sawBody = false;
  parser.on("doctype", () => { throw new Error("OPML declarations with DTDs or entities are unsupported."); });
  parser.on("error", () => { throw new Error(`Malformed OPML XML at line ${parser.line}, column ${parser.column}.`); });
  parser.on("opentag", ({ name, attributes }) => {
    if (stack.length > 64) throw new Error("OPML nesting exceeds 64 levels.");
    const parent = stack.at(-1);
    const node = { name };
    stack.push(node);
    if (!parent) {
      if (name !== "opml") throw new Error("OPML must have an opml root and a body element.");
      return;
    }
    if (stack[1].name === "head") return;
    if (stack.length === 2) {
      if (name !== "body" || sawBody) throw new Error("OPML must have one body element.");
      sawBody = true;
      node.path = [];
      return;
    }
    if (name !== "outline" || !parent.path) {
      throw new Error("OPML subscriptions must be outlines inside the body or a named folder. A feed cannot contain other outlines.");
    }
    if (++outlines > 1000) throw new Error("Preview accepts up to 1,000 OPML outlines.");
    const { text, title, xmlUrl, type } = attributes;
    const label = text || title || "";
    if (xmlUrl === undefined) {
      if (!label.trim() || label.length > 300 || /^(rss|atom|link|include)$/iu.test(type ?? "")) {
        throw new Error("Use a named folder or a feed with an xmlUrl attribute in every OPML outline.");
      }
      node.path = [...parent.path, label];
      return;
    }
    const url = webURL(xmlUrl);
    if (!url || url.length > 2048) {
      invalidEntries++;
      return;
    }
    subscriptions.push({ title: label.slice(0, 300), url, folders: parent.path,
      state: known.has(url) ? "already_subscribed" : imported.has(url) ? "duplicate_in_opml" : "new",
      ...(folders !== undefined ? { destination: folderDestination(parent.path, foldersByName) } : {}) });
    imported.add(url);
  });
  parser.on("closetag", () => stack.pop());
  parser.write(input).close();
  if (!sawBody) throw new Error("OPML must have an opml root and a body element.");
  return { subscriptions, invalidEntries };
}
