import { parseDocument } from "htmlparser2";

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
    if (["http:", "https:"].includes(url.protocol) && !url.username && !url.password) {
      url.hash = "";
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
  if (/<!\s*(?:doctype|entity)\b/iu.test(input)) throw new Error("OPML declarations with DTDs or entities are unsupported.");
  const root = parseDocument(input, { xmlMode: true }).children.find(node => node.type === "tag");
  const body = root?.name === "opml" && root.children.find(node => node.name === "body");
  if (!body) throw new Error("OPML must have an opml root and a body element.");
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
  const stack = [];
  function queueChildren(element, path) {
    for (const child of element.children.filter(child => child.name === "outline").reverse()) {
      stack.push({ element: child, path });
    }
  }
  queueChildren(body, []);
  let invalidEntries = 0;
  let outlines = 0;
  while (stack.length) {
    const { element, path } = stack.pop();
    if (++outlines > 1000) throw new Error("Preview accepts up to 1,000 OPML outlines.");
    const { text, title, xmlUrl } = element.attribs;
    const label = (text || title || "").slice(0, 300);
    if (xmlUrl === undefined) {
      queueChildren(element, label ? [...path, label] : path);
      continue;
    }
    const url = webURL(xmlUrl);
    if (!url || url.length > 2048) {
      invalidEntries++;
      continue;
    }
    subscriptions.push({ title: label, url, folders: path,
      state: known.has(url) ? "already_subscribed" : imported.has(url) ? "duplicate_in_opml" : "new",
      ...(folders !== undefined ? { destination: folderDestination(path, foldersByName) } : {}) });
    imported.add(url);
  }
  return { subscriptions, invalidEntries };
}
