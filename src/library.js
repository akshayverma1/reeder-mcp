import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { promisify } from "node:util";
import { setTimeout as delay } from "node:timers/promises";
import { compile } from "html-to-text";
import { z } from "zod";
import { renderOPML } from "./opml.js";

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
export const isReadLaterAccount = id => id?.startsWith("ReadLater/") === true;
const entity = z.object({ id, title: z.string() });
const librarySchema = z.object({
  accounts: z.array(entity.extend({ service: z.string().nullable(), lastSync: z.number().nullable().default(null) })),
  feeds: z.array(entity.extend({
    accountId: link, url: z.string(), siteURL: z.string().optional(), active: z.boolean().default(true),
    requestError: z.boolean().nullable().default(null)
  })),
  folders: z.array(entity.extend({ accountId: link, feedIds: z.array(id) })),
  tags: z.array(entity.extend({ accountId: link, articleIds: z.array(id) })),
  articles: z.array(z.object({
    id, accountId: link, feedId: link, pageTitle: z.string(), author: z.string(),
    summary: z.string(), url: z.string(), publishedAt: z.number().nullable(),
    starredAt: z.number().nullable(), readState: z.enum(["read", "unread", "unknown"]),
    starred: z.boolean(), readLater: z.boolean().nullable().default(null),
    fullHtml: z.string(), fullText: z.string(), html: z.string(), body: z.string()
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
  #generation = 0;
  #lastAttempt = -Infinity;
  #failure;
  #historyAvailable;
  #paged = new Map();

  constructor(capture, { maxAgeMs = 15_000, ledger } = {}) {
    this.#capture = capture;
    this.#maxAgeMs = maxAgeMs;
    this.ledger = ledger;
  }

  pin(snapshot) {
    for (const [id, entry] of this.#paged) {
      if (entry.expires < Date.now()) this.#paged.delete(id);
    }
    this.#paged.delete(snapshot.id);
    this.#paged.set(snapshot.id, { snapshot, expires: Date.now() + 5 * 60_000 });
    if (this.#paged.size > 3) this.#paged.delete(this.#paged.keys().next().value);
  }

  page(id) {
    const entry = this.#paged.get(id);
    if (!entry || entry.expires < Date.now()) {
      this.#paged.delete(id);
      throw new Error("This article page has expired. Start the query again without a cursor.");
    }
    return entry.snapshot;
  }

  get historyAvailable() { return this.#historyAvailable === true; }

  async #refresh() {
    let lastError;
    for (const waitMs of [0, 300, 900]) {
      if (waitMs) await delay(waitMs);
      try {
        const candidate = await this.#capture();
        const library = new Library(candidate);
        const capturedAt = new Date().toISOString();
        if (this.ledger) {
          try {
            library.firstObserved = this.ledger.observe(library.observedArticles(), capturedAt, id => library.article(id));
            this.#historyAvailable = true;
          } catch {
            if (this.#historyAvailable !== false) console.error("Reeder article history could not be updated.");
            this.#historyAvailable = false;
          }
        }
        this.#snapshot = { id: randomUUID(), library, capturedAt };
        this.#failure = undefined;
        return;
      } catch (error) {
        lastError = error instanceof Error ? error.message : "Unknown snapshot capture failure";
      }
    }
    this.#failure = lastError;
  }

  async get({ fresh = false } = {}) {
    const requestedGeneration = this.#generation + (fresh ? 1 : 0);
    const joined = Boolean(this.#pending);
    while (this.#pending) await this.#pending;
    if (this.#generation < requestedGeneration ||
        (!joined && !fresh && Date.now() - this.#lastAttempt >= this.#maxAgeMs)) {
      this.#generation++;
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

function iso(seconds, label = "article") {
  if (seconds === null) return null;
  const date = new Date(seconds * 1000);
  if (!Number.isFinite(date.getTime())) throw new Error(`Snapshot contains an invalid ${label} date`);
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

export function cursorSnapshot(cursor) {
  if (!cursor) return null;
  try {
    const { snapshotId } = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8"));
    if (typeof snapshotId === "string") return snapshotId;
  } catch {
    // Reject invalid and old server cursors rather than mixing captures.
  }
  throw new Error("Invalid or expired article cursor. Start the query again without a cursor.");
}

export class Library {
  #accounts;
  #feeds;
  #activeFeeds;
  #folders;
  #tags;
  #articles;
  #articlesByID;
  #laterByURL = new Map();
  #tagIDsByArticle = new Map();
  #articleText = new Map();
  firstObserved = new Map();

  constructor(input) {
    const parsed = librarySchema.safeParse(input);
    if (!parsed.success) {
      const issue = parsed.error.issues[0];
      throw new Error(`Snapshot payload has an incompatible field at ${issue.path.join(".")}`);
    }
    const { accounts, feeds, folders, tags, articles } = parsed.data;
    this.#accounts = toIndex(accounts, "account");
    for (const account of accounts) iso(account.lastSync, "account sync");
    this.#feeds = toIndex(feeds, "feed");
    this.#activeFeeds = new Map(feeds.filter(feed => feed.active && !isReadLaterAccount(feed.accountId) &&
      (feed.accountId === null || this.#accounts.has(feed.accountId))).map(feed => [feed.id, feed]));
    this.#folders = toIndex(folders.map(folder => ({ ...folder,
      feedIds: folder.feedIds.filter(feedId => this.#activeFeeds.has(feedId))
    })), "folder");
    this.#tags = toIndex(tags, "tag");
    this.#articlesByID = toIndex(articles, "article");
    for (const tag of tags) {
      for (const articleId of new Set(tag.articleIds)) {
        const ids = this.#tagIDsByArticle.get(articleId) ?? [];
        ids.push(tag.id);
        this.#tagIDsByArticle.set(articleId, ids);
      }
    }
    for (const article of articles) {
      iso(article.publishedAt);
      iso(article.starredAt);
      const url = safeURL(article.url);
      if (url && isReadLaterAccount(article.accountId)) {
        const entries = this.#laterByURL.get(url) ?? [];
        entries.push(article.id);
        this.#laterByURL.set(url, entries);
      }
    }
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
    const savedIDs = this.#laterByURL.get(safeURL(article.url)) ?? [];
    return {
      id: article.id, accountId: article.accountId, feedId: article.feedId,
      title: plain(article.pageTitle), author: plain(article.author) || null,
      url: safeURL(article.url), publishedAt: iso(article.publishedAt),
      firstObservedAt: this.firstObserved.get(article.id) ?? null,
      readState: article.readState, starred: article.starred, starredAt: iso(article.starredAt),
      readLater: isReadLaterAccount(article.accountId) || savedIDs.length > 0 || article.readLater === true,
      savedArticleId: isReadLaterAccount(article.accountId) ? article.id : savedIDs.length === 1 ? savedIDs[0] : null,
      tagIds: [...(this.#tagIDsByArticle.get(article.id) ?? [])],
      excerpt: excerpt(article.summary || article.html || article.body || article.fullHtml || article.fullText)
    };
  }

  #checkAccount(accountId) {
    if (accountId && !this.#accounts.has(accountId)) throw new Error("Account not found in the current snapshot");
  }

  accountSync() {
    return Array.from(this.#accounts.values(), account => ({
      accountId: account.id, lastSyncAt: iso(account.lastSync)
    }));
  }

  feedRequestErrors() {
    // Some providers cannot report upstream failures. Even complete coverage
    // with no recorded error is not evidence of a successful refresh.
    const checked = [...this.#activeFeeds.values()].filter(feed => feed.requestError !== null);
    if (!checked.length) return {};
    const feedsWithErrors = checked.filter(feed => feed.requestError).length;
    return { state: feedsWithErrors ? "errors_recorded" : "unknown", feedsWithErrors, feedsChecked: checked.length };
  }

  accountSummary() {
    return {
      totals: { accounts: this.#accounts.size, feeds: this.#activeFeeds.size, ...counts(this.#articles) },
      accounts: Array.from(this.#accounts.values(), account => ({
        id: account.id, title: plain(account.title), service: plain(account.service) || null, lastSyncAt: iso(account.lastSync),
        feeds: Array.from(this.#activeFeeds.values()).filter(feed => feed.accountId === account.id).length,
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
      feeds: Array.from(this.#activeFeeds.values()).filter(inScope).map(feed => ({
        id: feed.id, accountId: feed.accountId, title: plain(feed.title),
        url: safeURL(feed.url), unread: unreadByFeed.get(feed.id) ?? 0
      })),
      folders: Array.from(this.#folders.values()).filter(inScope).map(folder => ({
        ...folder, title: plain(folder.title), unread: [...new Set(folder.feedIds)]
          .reduce((sum, feedId) => sum + (unreadByFeed.get(feedId) ?? 0), 0)
      })),
      tags: this.listTags(accountId).tags
    };
  }

  feedRemovalImpact(feedId) {
    const feed = this.#activeFeeds.get(feedId);
    if (!feed) return null;
    const articles = this.#articles.filter(article => article.feedId === feedId && !isReadLaterAccount(article.accountId));
    const retained = counts(articles);
    let withSavedCopy = 0;
    let flaggedWithoutSavedCopy = 0;
    let protectedCount = 0;
    const highlights = [];
    for (const article of articles) {
      const saved = this.#laterByURL.get(safeURL(article.url)) ?? [];
      if (saved.length) withSavedCopy++;
      else if (article.readLater === true) flaggedWithoutSavedCopy++;
      if (!article.starred && !saved.length && article.readLater !== true) continue;
      protectedCount++;
      if (highlights.length < 10) highlights.push({ id: article.id, title: plain(article.pageTitle),
        readState: article.readState, starred: article.starred, savedCopyCount: saved.length,
        savedArticleId: saved.length === 1 ? saved[0] : null, readLaterFlag: article.readLater === true });
    }
    return {
      feed: { id: feed.id, accountId: feed.accountId, title: plain(feed.title), url: safeURL(feed.url) },
      folders: [...this.#folders.values()].filter(folder => folder.feedIds.includes(feed.id))
        .map(folder => ({ id: folder.id, title: plain(folder.title) })),
      retained: { ...retained, withSavedCopy, flaggedWithoutSavedCopy },
      highlights, omittedHighlights: protectedCount - highlights.length,
      savedCopyMatch: "article_url", retentionAfterUnsubscribe: "unknown"
    };
  }

  listTags(accountId) {
    this.#checkAccount(accountId);
    return { tags: Array.from(this.#tags.values()).filter(tag => !accountId || tag.accountId === accountId).map(tag => {
      const members = [...new Set(tag.articleIds)].flatMap(id => this.#articlesByID.get(id) ?? []);
      return {
        id: tag.id, accountId: tag.accountId, title: plain(tag.title),
        articles: members.length, unread: members.filter(article => article.readState === "unread").length
      };
    }) };
  }

  exportOPML(accountId) {
    const { feeds, folders } = this.listFeeds(accountId);
    const placed = new Set();
    const groups = folders.flatMap(folder => {
      const members = feeds.filter(feed => feed.url && folder.feedIds.includes(feed.id));
      for (const feed of members) placed.add(feed.id);
      return members.length ? [{ title: folder.title, feeds: members }] : [];
    });
    const root = feeds.filter(feed => feed.url && !placed.has(feed.id));
    return { opml: renderOPML({ groups, feeds: root }),
      exportedFeeds: feeds.filter(feed => feed.url).length };
  }

  feedHealth(accountId) {
    const { feeds } = this.listFeeds(accountId);
    const groups = new Map();
    for (const feed of feeds) {
      if (!feed.url) continue;
      const key = JSON.stringify([feed.accountId, feed.url]);
      const group = groups.get(key) ?? [];
      group.push(feed.id);
      groups.set(key, group);
    }
    const summaries = new Map();
    for (const article of this.#articles) {
      const summary = summaries.get(article.feedId) ?? {
        retainedArticles: 0, newestRetainedPublicationAt: null, lastArticleObservedAt: null
      };
      summary.retainedArticles++;
      summary.newestRetainedPublicationAt ??= iso(article.publishedAt);
      const observed = this.firstObserved.get(article.id);
      if (observed && (!summary.lastArticleObservedAt || observed > summary.lastArticleObservedAt)) {
        summary.lastArticleObservedAt = observed;
      }
      summaries.set(article.feedId, summary);
    }
    return {
      feeds: feeds.map(feed => ({
        ...feed, retainedArticles: 0, newestRetainedPublicationAt: null, lastArticleObservedAt: null,
        ...summaries.get(feed.id),
        upstreamRefresh: this.#activeFeeds.get(feed.id).requestError === true ? "error_recorded" : "unknown"
      })),
      duplicateGroups: [...groups.values()].filter(group => group.length > 1)
    };
  }

  #matching(filters) {
    this.#checkAccount(filters.accountId);
    if (filters.feedId && !this.#feeds.has(filters.feedId)) throw new Error("Feed not found in the current snapshot");
    const folder = filters.folderId ? this.#folders.get(filters.folderId) : null;
    if (filters.folderId && !folder) throw new Error("Folder not found in the current snapshot");
    const feedIDs = folder ? new Set(folder.feedIds) : null;
    const tag = filters.tagId ? this.#tags.get(filters.tagId) : null;
    if (filters.tagId && !tag) throw new Error("Tag not found in the current snapshot");
    const tagged = tag ? new Set(tag.articleIds) : null;
    const after = filters.publishedFrom ? Date.parse(filters.publishedFrom) / 1000 : -Infinity;
    const before = filters.publishedBefore ? Date.parse(filters.publishedBefore) / 1000 : Infinity;
    if (Number.isNaN(after) || Number.isNaN(before) || after >= before) {
      throw new Error("Publication bounds must be valid and publishedFrom must precede publishedBefore");
    }
    const observedFrom = filters.observedFrom ? Date.parse(filters.observedFrom) : -Infinity;
    const observedBefore = filters.observedBefore ? Date.parse(filters.observedBefore) : Infinity;
    if (Number.isNaN(observedFrom) || Number.isNaN(observedBefore) || observedFrom >= observedBefore) {
      throw new Error("Discovery bounds must be valid and observedFrom must precede observedBefore");
    }
    const query = filters.query?.toLowerCase();
    return this.#articles.filter(article => {
      if (filters.accountId && article.accountId !== filters.accountId) return false;
      if (filters.feedId && article.feedId !== filters.feedId) return false;
      if (feedIDs && !feedIDs.has(article.feedId)) return false;
      if (tagged && !tagged.has(article.id)) return false;
      if (filters.savedOnly && !isReadLaterAccount(article.accountId)) return false;
      if (filters.starred && !article.starred) return false;
      if (filters.readState && filters.readState !== article.readState) return false;
      if (article.publishedAt === null ? after !== -Infinity || before !== Infinity
        : article.publishedAt < after || article.publishedAt >= before) return false;
      if (filters.observedFrom || filters.observedBefore) {
        const observed = Date.parse(this.firstObserved.get(article.id));
        if (!Number.isFinite(observed) || observed < observedFrom || observed >= observedBefore) return false;
      }
      return !query || plain(article.pageTitle).toLowerCase().includes(query) ||
        (this.#body(article).content ?? "").toLowerCase().includes(query);
    });
  }

  articles({ limit = 25, cursor, snapshotId, ...filters } = {}) {
    const filterHash = fingerprint(Object.entries(filters).sort(([a], [b]) => ascendingID(a, b)));
    const after = cursor ? cursorKey(cursor, filterHash) : null;
    const matching = this.#matching(filters).filter(article => !after || compareArticles(article, after) > 0);
    const page = matching.slice(0, limit);
    const last = page.at(-1);
    const nextCursor = matching.length > page.length
      ? Buffer.from(JSON.stringify({ id: last.id, publishedAt: last.publishedAt, filterHash, snapshotId })).toString("base64url")
      : null;
    return { articles: page.map(article => this.#metadata(article)), nextCursor };
  }

  observedArticles() {
    return this.#articles.map(article => ({
      id: article.id, readState: article.readState, starred: article.starred,
      tagIds: [...new Set(this.#tagIDsByArticle.get(article.id))].sort(),
      readLater: isReadLaterAccount(article.accountId) || this.#laterByURL.has(safeURL(article.url)) || article.readLater === true
    }));
  }

  article(id, includeContent) {
    const article = this.#articlesByID.get(id);
    if (!article) throw new Error("Article not found in the current snapshot");
    return {
      ...this.#metadata(article),
      ...(includeContent ? this.#body(article) : {})
    };
  }

  managementTargets() {
    return {
      account: id => this.#accounts.get(id) ?? null,
      feed: id => this.#activeFeeds.get(id) ?? null,
      folder: id => this.#folders.get(id) ?? null,
      tag: id => this.#tags.get(id) ?? null,
      tags: () => [...this.#tags.values()],
      articleStates: () => new Map(this.#articles.map(({ id, accountId, feedId, readState, starred, readLater }) =>
        [id, { accountId, feedId, readState, starred, readLater, tagIds: this.#tagIDsByArticle.get(id) ?? [] }])),
      article: id => {
        const item = this.#articlesByID.get(id);
        if (!item) return null;
        const { accountId, feedId, pageTitle, url, publishedAt, readState, starred, readLater } = item;
        return { id, accountId, feedId, title: plain(pageTitle), url: safeURL(url), publishedAt, readState, starred,
          readLater: isReadLaterAccount(accountId) || this.#laterByURL.has(safeURL(url)) || readLater === true,
          tagIds: this.#tagIDsByArticle.get(id) ?? [] };
      },
      laterAtURL: url => this.#laterByURL.get(url) ?? [],
      articlesAtURL: (url, later) => this.#articles.filter(article =>
        safeURL(article.url) === url && isReadLaterAccount(article.accountId) === later)
        .map(article => article.id),
      readNavigationReference: (accountId, url) => {
        const item = this.#articles.find(article => {
          if (article.accountId !== accountId || article.readState !== "read") return false;
          const candidate = safeURL(article.url);
          return candidate !== null && candidate !== url;
        });
        return item ? { id: item.id, url: safeURL(item.url) } : null;
      },
      feeds: () => [...this.#activeFeeds.values()],
      folders: () => [...this.#folders.values()]
    };
  }

  readingStats(filters) {
    return {
      ...counts(this.#matching(filters)),
      basis: "Current read state of retained articles. Date filters use publication time.",
      readEventTimesAvailable: false,
      discoveryTimesAvailable: this.firstObserved.size > 0
    };
  }

  feedEngagement(filters = {}) {
    const perFeed = new Map();
    for (const item of this.#matching(filters)) {
      if (!this.#activeFeeds.has(item.feedId)) continue;
      const group = perFeed.get(item.feedId) ?? [];
      group.push(item);
      perFeed.set(item.feedId, group);
    }
    const percent = (part, total) => total ? Math.round(1000 * part / total) / 10 : null;
    const feeds = [...perFeed].map(([feedId, items]) => {
      const feed = this.#activeFeeds.get(feedId);
      const stats = counts(items);
      const saved = items.filter(a => a.readLater === true || this.#laterByURL.has(safeURL(a.url))).length;
      const tagged = items.filter(a => this.#tagIDsByArticle.has(a.id)).length;
      return { feedId, title: plain(feed.title), accountId: feed.accountId, ...stats, saved, tagged,
        readPercentOfKnown: percent(stats.read, stats.read + stats.unread),
        starredPercent: percent(stats.starred, items.length), taggedPercent: percent(tagged, items.length),
        savedPercent: percent(saved, items.length) };
    }).sort((a, b) => b.articles - a.articles || ascendingID(a.feedId, b.feedId));
    return { feeds, basis: "Active feeds with matching retained articles. Read percentages exclude unknown states. Marks can include automated edits." };
  }
}
