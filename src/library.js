import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { promisify } from "node:util";
import { setTimeout as delay } from "node:timers/promises";
import { compile } from "html-to-text";
import { z } from "zod";

const run = promisify(execFile);
const toText = compile({
  wordwrap: false,
  selectors: [
    { selector: "a", options: { ignoreHref: true } },
    ...["img", "script", "style", "iframe", "object", "embed", "template", "noscript"].map(selector => ({
      selector, format: "skip"
    }))
  ]
});

const id = z.string().min(1);
const link = id.nullable();
const entity = z.object({ id, title: z.string() });
const librarySchema = z.object({
  accounts: z.array(entity.extend({ service: z.string().nullable() })),
  feeds: z.array(entity.extend({ accountId: link, url: z.string() })),
  folders: z.array(entity.extend({ accountId: link, feedIds: z.array(id) })),
  tags: z.array(entity.extend({ accountId: link, articleIds: z.array(id) })),
  articles: z.array(z.object({
    id, accountId: link, feedId: link, pageTitle: z.string(), author: z.string(),
    summary: z.string(), url: z.string(), publishedAt: z.number().nullable(),
    starredAt: z.number().nullable(), readState: z.enum(["read", "unread", "unknown"]),
    starred: z.boolean(), fullHtml: z.string(), fullText: z.string(), html: z.string(), body: z.string()
  }))
});

export function nativeCapture(executable) {
  return async () => {
    let result;
    try {
      result = await run(executable, ["--capture"], {
        encoding: "utf8", maxBuffer: 64 * 1024 * 1024, timeout: 25_000
      });
    } catch (error) {
      // The executable writes structured errors to stderr and private data to stdout.
      // Never propagate the exception object, which can retain the complete stdout buffer.
      const detail = error.stderr?.trim() || error.code || error.signal || "unknown error";
      throw new Error(`Native snapshot reader failed: ${String(detail).slice(0, 500)}`);
    }
    try {
      return JSON.parse(result.stdout);
    } catch {
      throw new Error("Native snapshot reader returned invalid JSON");
    }
  };
}

export class SnapshotProvider {
  #capture;
  #maxAgeMs;
  #snapshot;
  #pending;
  #lastAttempt = -Infinity;
  #failure;

  constructor(capture, { maxAgeMs = 15_000 } = {}) {
    this.#capture = capture;
    this.#maxAgeMs = maxAgeMs;
  }

  async #refresh() {
    let lastError;
    for (const waitMs of [0, 300, 900]) {
      if (waitMs) await delay(waitMs);
      try {
        const candidate = await this.#capture();
        const library = new Library(candidate);
        this.#snapshot = { library, capturedAt: new Date().toISOString() };
        this.#failure = undefined;
        return;
      } catch (error) {
        lastError = error instanceof Error ? error.message : "Unknown snapshot capture failure";
      }
    }
    this.#failure = lastError;
  }

  async get() {
    if (this.#pending) {
      await this.#pending;
    } else if (Date.now() - this.#lastAttempt >= this.#maxAgeMs) {
      this.#pending = this.#refresh().finally(() => {
        this.#lastAttempt = Date.now();
        this.#pending = undefined;
      });
      await this.#pending;
    }
    if (!this.#snapshot) throw new Error(this.#failure ?? "No validated Reeder snapshot is available");
    return {
      ...this.#snapshot,
      status: this.#failure ? { stale: true, error: this.#failure } : { stale: false }
    };
  }
}

function plain(value) {
  return value ? toText(value).trim() : "";
}

function excerpt(value) {
  const clean = plain(value).replace(/\s+/gu, " ");
  return clean.length > 280 ? `${clean.slice(0, 277)}…` : clean;
}

function safeURL(value) {
  try {
    const url = new URL(value);
    return (url.protocol === "https:" || url.protocol === "http:") && !url.username && !url.password
      ? url.href : null;
  } catch {
    return null;
  }
}

function iso(seconds) {
  if (seconds === null) return null;
  const date = new Date(seconds * 1000);
  if (!Number.isFinite(date.getTime())) throw new Error("Snapshot contains an invalid article date");
  return date.toISOString();
}

function toIndex(records, label) {
  const index = new Map();
  for (const record of records) {
    if (index.has(record.id)) throw new Error(`Snapshot contains duplicate ${label} identifiers`);
    index.set(record.id, record);
  }
  return index;
}

function counts(items) {
  const result = { articles: 0, unread: 0, read: 0, starred: 0, unknownReadState: 0 };
  for (const article of items) {
    result.articles++;
    if (article.starred) result.starred++;
    if (article.readState === "unknown") result.unknownReadState++;
    else result[article.readState]++;
  }
  return result;
}

function ascendingID(a, b) {
  return a === b ? 0 : a < b ? -1 : 1;
}

function compareArticles(a, b) {
  return (b.publishedAt ?? -Infinity) - (a.publishedAt ?? -Infinity) || ascendingID(a.id, b.id);
}

function fingerprint(filters) {
  return createHash("sha256").update(JSON.stringify(filters)).digest("base64url");
}

function cursorKey(cursor, filterHash) {
  try {
    const value = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8"));
    if (value.filterHash !== filterHash ||
        (value.publishedAt !== null && !Number.isFinite(value.publishedAt)) ||
        typeof value.id !== "string" || !value.id) throw new Error();
    return value;
  } catch {
    throw new Error("Invalid article cursor or it belongs to different filters");
  }
}

export class Library {
  #accounts;
  #feeds;
  #folders;
  #tags;
  #articles;
  #articlesByID;
  #articleText = new Map();

  constructor(input) {
    const parsed = librarySchema.safeParse(input);
    if (!parsed.success) {
      const issue = parsed.error.issues[0];
      throw new Error(`Snapshot payload has an incompatible field at ${issue.path.join(".")}`);
    }
    const { accounts, feeds, folders, tags, articles } = parsed.data;
    this.#accounts = toIndex(accounts, "account");
    this.#feeds = toIndex(feeds, "feed");
    this.#folders = toIndex(folders, "folder");
    this.#tags = toIndex(tags, "tag");
    this.#articlesByID = toIndex(articles, "article");
    for (const article of articles) { iso(article.publishedAt); iso(article.starredAt); }
    this.#articles = articles.sort(compareArticles);
  }

  #body(article) {
    if (!this.#articleText.has(article.id)) {
      const full = plain(article.fullHtml) || plain(article.fullText);
      const regular = full ? "" : plain(article.html) || plain(article.body);
      this.#articleText.set(article.id, {
        content: full || regular || plain(article.summary) || null,
        contentSource: full ? "full" : regular ? "feed" : plain(article.summary) ? "summary" : null
      });
    }
    return this.#articleText.get(article.id);
  }

  #metadata(article) {
    return {
      id: article.id, accountId: article.accountId, feedId: article.feedId,
      title: plain(article.pageTitle), author: plain(article.author) || null,
      url: safeURL(article.url), publishedAt: iso(article.publishedAt),
      readState: article.readState, starred: article.starred, starredAt: iso(article.starredAt),
      excerpt: excerpt(article.summary || article.html || article.body || article.fullHtml || article.fullText)
    };
  }

  #checkAccount(accountId) {
    if (accountId && !this.#accounts.has(accountId)) throw new Error("Account not found in the current snapshot");
  }

  accountSummary() {
    return {
      totals: { accounts: this.#accounts.size, feeds: this.#feeds.size, ...counts(this.#articles) },
      accounts: Array.from(this.#accounts.values(), account => ({
        id: account.id, title: plain(account.title), service: plain(account.service) || null,
        feeds: Array.from(this.#feeds.values()).filter(feed => feed.accountId === account.id).length,
        ...counts(this.#articles.filter(article => article.accountId === account.id))
      }))
    };
  }

  listFeeds(accountId) {
    this.#checkAccount(accountId);
    const inScope = record => !accountId || record.accountId === accountId;
    const unreadByFeed = new Map();
    for (const article of this.#articles) {
      if (article.readState === "unread" && article.feedId) {
        unreadByFeed.set(article.feedId, (unreadByFeed.get(article.feedId) ?? 0) + 1);
      }
    }
    return {
      feeds: Array.from(this.#feeds.values()).filter(inScope).map(feed => ({
        id: feed.id, accountId: feed.accountId, title: plain(feed.title),
        url: safeURL(feed.url), unread: unreadByFeed.get(feed.id) ?? 0
      })),
      folders: Array.from(this.#folders.values()).filter(inScope).map(folder => ({
        ...folder, title: plain(folder.title), unread: [...new Set(folder.feedIds)]
          .reduce((sum, feedId) => sum + (unreadByFeed.get(feedId) ?? 0), 0)
      })),
      tags: Array.from(this.#tags.values()).filter(inScope).map(tag => ({
        id: tag.id, accountId: tag.accountId, title: plain(tag.title),
        articles: new Set(tag.articleIds.filter(key => this.#articlesByID.has(key))).size
      }))
    };
  }

  #matching(filters) {
    this.#checkAccount(filters.accountId);
    if (filters.feedId && !this.#feeds.has(filters.feedId)) throw new Error("Feed not found in the current snapshot");
    const folder = filters.folderId ? this.#folders.get(filters.folderId) : null;
    if (filters.folderId && !folder) throw new Error("Folder not found in the current snapshot");
    const feedIDs = folder ? new Set(folder.feedIds) : null;
    const after = filters.publishedFrom ? Date.parse(filters.publishedFrom) / 1000 : -Infinity;
    const before = filters.publishedBefore ? Date.parse(filters.publishedBefore) / 1000 : Infinity;
    if (Number.isNaN(after) || Number.isNaN(before) || after >= before) {
      throw new Error("Publication bounds must be valid and publishedFrom must precede publishedBefore");
    }
    const query = filters.query?.toLowerCase();
    return this.#articles.filter(article => {
      if (filters.accountId && article.accountId !== filters.accountId) return false;
      if (filters.feedId && article.feedId !== filters.feedId) return false;
      if (feedIDs && !feedIDs.has(article.feedId)) return false;
      if (filters.starred && !article.starred) return false;
      if (filters.readState && filters.readState !== article.readState) return false;
      if (article.publishedAt === null ? after !== -Infinity || before !== Infinity
        : article.publishedAt < after || article.publishedAt >= before) return false;
      return !query || plain(article.pageTitle).toLowerCase().includes(query) ||
        (this.#body(article).content ?? "").toLowerCase().includes(query);
    });
  }

  articles({ limit = 25, cursor, ...filters } = {}) {
    const filterHash = fingerprint(Object.entries(filters).sort(([a], [b]) => ascendingID(a, b)));
    const after = cursor ? cursorKey(cursor, filterHash) : null;
    const matching = this.#matching(filters).filter(article => !after || compareArticles(article, after) > 0);
    const page = matching.slice(0, limit);
    const last = page.at(-1);
    const nextCursor = matching.length > page.length
      ? Buffer.from(JSON.stringify({ id: last.id, publishedAt: last.publishedAt, filterHash })).toString("base64url")
      : null;
    return { articles: page.map(article => this.#metadata(article)), nextCursor };
  }

  article(id, includeContent) {
    const article = this.#articlesByID.get(id);
    if (!article) throw new Error("Article not found in the current snapshot");
    return {
      ...this.#metadata(article),
      ...(includeContent ? this.#body(article) : {})
    };
  }

  readingStats(filters) {
    return {
      ...counts(this.#matching(filters)),
      basis: "Current read state of retained articles. Date filters use publication time.",
      readEventTimesAvailable: false,
      discoveryTimesAvailable: false
    };
  }
}
