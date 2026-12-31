import { lookup } from "node:dns/promises";
import { request } from "node:https";
import { BlockList, isIP } from "node:net";
import { compile } from "html-to-text";
import { DomUtils, parseDocument } from "htmlparser2";

const blocked = new BlockList();
for (const [address, prefix] of [
  ["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8],
  ["169.254.0.0", 16], ["172.16.0.0", 12], ["192.0.0.0", 24], ["192.0.2.0", 24],
  ["192.88.99.0", 24], ["192.168.0.0", 16], ["198.18.0.0", 15],
  ["198.51.100.0", 24], ["203.0.113.0", 24], ["224.0.0.0", 3]
]) blocked.addSubnet(address, prefix);

const extract = compile({
  wordwrap: false,
  baseElements: { selectors: ["article", "main"], returnDomByDefault: false },
  selectors: [
    { selector: "a", options: { ignoreHref: true } },
    ...["img", "nav", "footer", "aside", "form", "script", "style", "iframe", "object", "embed", "template", "noscript"]
      .map(selector => ({ selector, format: "skip" }))
  ]
});
const maxBytes = 2_000_000;
const redirects = new Set([301, 302, 303, 307, 308]);
const feedTypes = new Set(["application/rss+xml", "application/atom+xml", "application/rdf+xml"]);
const maxFeedCandidates = 5;

function publicURL(value) {
  const url = new URL(value);
  if (url.protocol !== "https:" || url.username || url.password || url.port || isIP(url.hostname) ||
      !url.hostname.includes(".")) throw new Error("Publisher checks require an ordinary public HTTPS host.");
  url.hash = "";
  return url;
}

// This checks syntax only. Revalidate DNS and every response or redirect
// immediately before sending a new subscription to Reeder.
export function isPublicFeedCandidate(value) {
  try { return publicURL(value).href === value; }
  catch { return false; }
}

export function publicIPv4(records) {
  if (!records.length || records.some(({ address }) => isIP(address) !== 4 || blocked.check(address))) {
    throw new Error("The host does not resolve exclusively to public IPv4 addresses.");
  }
  return records[0].address;
}

function download(url, address, signal) {
  return new Promise((resolve, reject) => {
    const req = request(url, {
      family: 4, agent: false, signal,
      lookup: (_host, _options, callback) => callback(null, address, 4),
      headers: { "User-Agent": "ReederClassicMCP/1", Accept: "text/html, application/rss+xml, application/atom+xml, application/xml" }
    }, async res => {
      try {
        const { statusCode, headers } = res;
        if (statusCode !== 200) {
          res.destroy();
          resolve({ statusCode, headers });
          return;
        }
        if (Number(headers["content-length"]) > maxBytes) throw new Error("Publisher response exceeded the size limit.");
        const chunks = [];
        let bytes = 0;
        for await (const chunk of res) {
          bytes += chunk.length;
          if (bytes > maxBytes) throw new Error("Publisher response exceeded the size limit.");
          chunks.push(chunk);
        }
        resolve({ statusCode, headers, body: Buffer.concat(chunks).toString("utf8") });
      } catch (error) {
        res.destroy();
        reject(error);
      }
    });
    req.on("error", reject);
    req.end();
  });
}

async function publicDocument(value, signal = AbortSignal.timeout(6000)) {
  let url = publicURL(value);
  signal.throwIfAborted();
  let onAbort;
  const timeout = new Promise((_, reject) => {
    onAbort = () => reject(signal.reason);
    signal.addEventListener("abort", onAbort, { once: true });
  });
  try {
    for (let attempt = 0; attempt < 4; attempt++) {
      const records = await Promise.race([lookup(url.hostname, { all: true, family: 4 }), timeout]);
      const result = await Promise.race([download(url, publicIPv4(records), signal), timeout]);
      if (!redirects.has(result.statusCode) || !result.headers.location) return { ...result, url: url.href };
      url = publicURL(new URL(result.headers.location, url));
    }
    throw new Error("Too many publisher redirects.");
  } finally {
    signal.removeEventListener("abort", onAbort);
  }
}

export function publisherText({ statusCode, headers, body }) {
  if ([401, 402, 403, 451].includes(statusCode)) return { state: "access_restricted" };
  if (statusCode !== 200 || !headers["content-type"]?.includes("text/html")) return { state: "unavailable" };
  if (/"isAccessibleForFree"\s*:\s*(?:false|"false")|subscribe to (?:continue|read)|sign in to (?:continue|read)|already a subscriber/iu.test(body)) {
    return { state: "access_restricted" };
  }
  const content = extract(body).trim();
  return content.length >= 300 ? { state: "available", content: content.slice(0, 80_000), truncated: content.length > 80_000 }
    : { state: "insufficient_public_text" };
}

export async function articleFullText(article, ledger) {
  if (article.contentSource === "full") return { state: "available", source: "reeder_full", content: article.content };
  if (!article.url) return { state: "unavailable", retainedContent: article.content };
  const cached = ledger?.text(article.url);
  if (cached) return { ...cached, source: "publisher_cache" };
  try {
    const result = publisherText(await publicDocument(article.url));
    if (result.state === "available") {
      if (!article.content || result.content.trim().length > article.content.trim().length) {
        ledger?.cacheText(article.url, result);
        return { ...result, source: "publisher" };
      }
      return { state: "no_additional_public_text", retainedContent: article.content };
    }
    return { ...result, retainedContent: article.content };
  } catch {
    return { state: "unavailable", retainedContent: article.content };
  }
}

function feedFormat(body) {
  // Inspect the document signature without loading DTDs or expanding entities.
  const head = body.slice(0, 16_384).replace(/^\s*<\?xml[^?]*\?>/u, "").replace(/^\s*(?:<!--[\s\S]*?-->\s*)*/u, "");
  const format = /^\s*<(rss|feed|rdf:RDF)(?:\s|\/?>)/iu.exec(head)?.[1];
  if (!format) return null;
  const root = parseDocument(body, { xmlMode: true }).children.find(node => node.type === "tag");
  const matches = name => root?.children.some(node => node.name?.toLowerCase() === name);
  switch (format.toLowerCase()) {
  case "rss": return matches("channel") ? format : null;
  case "feed": return root?.attribs.xmlns === "http://www.w3.org/2005/Atom" || matches("entry") || matches("title") ? format : null;
  case "rdf:rdf": return root?.attribs.xmlns === "http://purl.org/rss/1.0/" && matches("channel") ? format : null;
  default: return null;
  }
}

async function inspectFeed(url, read, signal) {
  try {
    const { statusCode, body, url: finalUrl } = await read(url, signal);
    if (statusCode !== 200) return { state: "http_error", statusCode, finalUrl };
    const format = feedFormat(body);
    return { state: format ? "reachable_feed" : "feed_not_recognized", format, finalUrl };
  } catch {
    return { state: "unavailable" };
  }
}

export async function checkFeed(url) {
  const { finalUrl, ...result } = await inspectFeed(url, publicDocument);
  return result;
}

export async function isExactPublicFeed(url) {
  const result = await inspectFeed(url, publicDocument);
  return result.state === "reachable_feed" && result.finalUrl === url;
}

function discoverableURL(value, base) {
  try {
    const url = publicURL(new URL(value, base));
    return url.href.length <= 2048 ? url : null;
  } catch {
    return null;
  }
}

function advertisedFeeds(body, website) {
  const { children } = parseDocument(body);
  const head = DomUtils.findOne(node => node.name === "head", children);
  const tags = head?.children ?? [];
  const base = tags.find(node => node.name === "base" && node.attribs?.href)?.attribs.href;
  const baseURL = (base && discoverableURL(base, website)) || website;
  const candidates = new Map();
  let ignoredLinks = 0;
  for (const { name, attribs } of tags) {
    if (name !== "link" || !attribs.rel?.toLowerCase().split(/\s+/u).includes("alternate") ||
        !feedTypes.has(attribs.type?.split(";")[0].trim().toLowerCase())) continue;
    const url = attribs.href && discoverableURL(attribs.href, baseURL);
    if (url) candidates.set(url.href, { url: url.href, title: attribs.title?.trim().slice(0, 180) || null });
    else ignoredLinks++;
  }
  return { candidates: [...candidates.values()], ignoredLinks };
}

export async function discoverFeeds(value, read = publicDocument) {
  const input = discoverableURL(value);
  if (!input) throw new Error("Enter a public HTTPS website or feed URL without credentials or a custom port.");
  const signal = AbortSignal.timeout(8000);
  let page;
  try {
    page = await read(input.href, signal);
  } catch {
    return { state: "website_unavailable", websiteUrl: input.href, candidates: [] };
  }
  const websiteUrl = page.url;
  if (page.statusCode !== 200) return { state: "http_error", statusCode: page.statusCode, websiteUrl, candidates: [] };
  const format = feedFormat(page.body);
  if (format) return { state: "checked", websiteUrl, candidates: [
    { url: input.href, finalUrl: websiteUrl, title: null, format, state: "reachable_feed" }
  ], omittedCandidates: 0, ignoredLinks: 0 };

  const contentType = page.headers["content-type"]?.split(";")[0].trim().toLowerCase();
  if (contentType !== "text/html" && contentType !== "application/xhtml+xml") {
    return { state: "unsupported_document", websiteUrl, candidates: [] };
  }
  const { candidates, ignoredLinks } = advertisedFeeds(page.body, websiteUrl);
  const checked = await Promise.all(candidates.slice(0, maxFeedCandidates).map(async candidate => ({
    ...candidate, ...await inspectFeed(candidate.url, read, signal)
  })));
  return { state: checked.length ? "checked" : "no_advertised_feeds", websiteUrl, candidates: checked,
    omittedCandidates: candidates.length - checked.length, ignoredLinks };
}
