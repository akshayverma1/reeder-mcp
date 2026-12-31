import { DatabaseSync } from "node:sqlite";
import { BatchJournal } from "./batch-journal.js";

const fields = ["readState", "starred", "readLater"];
const value = (row, field) => JSON.parse(row[field]);

export class ArticleLedger {
  constructor(path) {
    this.db = new DatabaseSync(path);
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      CREATE TABLE IF NOT EXISTS observed_articles (
        id TEXT PRIMARY KEY, first_observed_at TEXT NOT NULL,
        readState TEXT NOT NULL, starred TEXT NOT NULL, readLater TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS article_events (
        id INTEGER PRIMARY KEY, article_id TEXT NOT NULL, field TEXT NOT NULL,
        previous TEXT NOT NULL, current TEXT NOT NULL, observed_at TEXT NOT NULL,
        actor TEXT NOT NULL DEFAULT 'unknown'
      );
      CREATE INDEX IF NOT EXISTS article_events_article ON article_events(article_id, id);
      CREATE INDEX IF NOT EXISTS article_events_time ON article_events(observed_at);
      CREATE TABLE IF NOT EXISTS observed_article_tags (
        article_id TEXT PRIMARY KEY, tag_ids TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS publisher_text (
        url TEXT PRIMARY KEY, fetched_at INTEGER NOT NULL, result TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS article_archive (
        id TEXT PRIMARY KEY, title TEXT NOT NULL, excerpt TEXT NOT NULL,
        account_id TEXT, feed_id TEXT, url TEXT, published_at TEXT
      );
    `);
    this.find = this.db.prepare(`
      SELECT o.*, t.tag_ids FROM observed_articles o LEFT JOIN observed_article_tags t ON t.article_id = o.id
      WHERE o.id = ?
    `);
    this.saveTags = this.db.prepare(`
      INSERT INTO observed_article_tags VALUES (?, ?)
      ON CONFLICT(article_id) DO UPDATE SET tag_ids = excluded.tag_ids
    `);
    this.save = this.db.prepare(`
      INSERT INTO observed_articles VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        readState = excluded.readState, starred = excluded.starred, readLater = excluded.readLater
    `);
    this.event = this.db.prepare(`
      INSERT INTO article_events(article_id, field, previous, current, observed_at) VALUES (?, ?, ?, ?, ?)
    `);
    this.confirm = this.db.prepare(`
      UPDATE article_events SET actor = 'mcp' WHERE id = (
        SELECT id FROM article_events WHERE article_id = ? AND field = ? AND previous = ? AND current = ?
          AND observed_at > ? AND observed_at <= ? AND actor = 'unknown' ORDER BY id DESC LIMIT 1
      )
    `);
    this.archived = this.db.prepare("SELECT 1 FROM article_archive WHERE id = ?");
    this.saveArchive = this.db.prepare("INSERT INTO article_archive VALUES (?, ?, ?, ?, ?, ?, ?)");
    this.batches = new BatchJournal(this.db);
  }

  observe(articles, capturedAt, archiveMetadata) {
    const firstObserved = new Map();
    this.db.exec("BEGIN IMMEDIATE");
    try {
      for (const article of articles) {
        const previous = this.find.get(article.id);
        const first = previous?.first_observed_at ?? capturedAt;
        firstObserved.set(article.id, first);
        const changes = previous ? fields.filter(field => value(previous, field) !== article[field]) : [];
        for (const field of changes) {
          this.event.run(article.id, field, previous[field], JSON.stringify(article[field]), capturedAt);
        }
        // Older histories have no tag baseline. Learn it on the first
        // capture without recording an assignment that may predate tracking.
        if (article.tagIds) {
          const tags = JSON.stringify(article.tagIds);
          if (previous?.tag_ids !== tags) {
            if (previous?.tag_ids != null) this.event.run(article.id, "tagIds", previous.tag_ids, tags, capturedAt);
            this.saveTags.run(article.id, tags);
          }
        }
        if (!previous || changes.length) this.save.run(article.id, first, ...fields.map(field => JSON.stringify(article[field])));
        if (archiveMetadata && !this.archived.get(article.id)) {
          const item = archiveMetadata(article.id);
          this.saveArchive.run(item.id, item.title, item.excerpt, item.accountId, item.feedId, item.url, item.publishedAt);
        }
      }
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
    return firstObserved;
  }

  verified({ articleId, field, previous, current }, startedAt, capturedAt) {
    this.confirm.run(articleId, field, JSON.stringify(previous), JSON.stringify(current), startedAt, capturedAt);
  }

  history({ articleId, after = 0, limit = 50 } = {}) {
    const where = articleId ? "id > ? AND article_id = ?" : "id > ?";
    const parameters = articleId ? [after, articleId] : [after];
    const rows = this.db.prepare(`SELECT * FROM article_events WHERE ${where} ORDER BY id LIMIT ?`)
      .all(...parameters, limit + 1);
    const events = rows.slice(0, limit).map(row => ({
      sequence: row.id, articleId: row.article_id, field: row.field,
      previousState: JSON.parse(row.previous), newState: JSON.parse(row.current),
      observedAt: row.observed_at, actor: row.actor
    }));
    return { events, nextAfter: rows.length > limit ? events.at(-1).sequence : null };
  }

  readingPatterns({ changedFrom, changedBefore, accountId, feedId, actor, timeZone = "UTC" } = {}) {
    const end = changedBefore ? Date.parse(changedBefore) : Date.now() + 1;
    const start = changedFrom ? Date.parse(changedFrom) : end - 30 * 86_400_000;
    if (!Number.isFinite(start) || !Number.isFinite(end) || start >= end) {
      throw new Error("Use valid dates with changedFrom before changedBefore.");
    }
    let local;
    try {
      local = new Intl.DateTimeFormat("en-US", { weekday: "short", hour: "2-digit", hourCycle: "h23", timeZone });
    } catch {
      throw new Error("Use a valid time zone such as UTC or Europe/Paris.");
    }
    const from = new Date(start).toISOString();
    const before = new Date(end).toISOString();
    const rows = this.db.prepare(`
      SELECT e.field, e.previous, e.current, e.actor, e.observed_at
      FROM article_events e LEFT JOIN article_archive a ON a.id = e.article_id
      WHERE e.observed_at >= ? AND e.observed_at < ?
        AND (? IS NULL OR a.account_id = ?) AND (? IS NULL OR a.feed_id = ?)
        AND (? IS NULL OR e.actor = ?)
      ORDER BY e.observed_at
    `).iterate(from, before, accountId ?? null, accountId ?? null, feedId ?? null, feedId ?? null, actor ?? null, actor ?? null);
    const counts = () => ({ markedRead: 0, markedUnread: 0, uncertainReadChanges: 0, starred: 0, unstarred: 0,
      saved: 0, removedFromReadLater: 0, tagChanges: 0 });
    const byActor = { mcp: counts(), unknown: counts() };
    const days = new Map(), hours = new Map();
    let total = 0;
    for (const row of rows) {
      const current = JSON.parse(row.current);
      let event;
      if (row.field === "readState") {
        event = current === "unknown" || JSON.parse(row.previous) === "unknown" ? "uncertainReadChanges" :
          current === "read" ? "markedRead" : "markedUnread";
      } else if (row.field === "starred") event = current ? "starred" : "unstarred";
      else if (row.field === "readLater") event = current ? "saved" : "removedFromReadLater";
      else if (row.field === "tagIds") event = "tagChanges";
      else throw new Error("A reading history field was not recognized.");
      const parts = local.formatToParts(new Date(row.observed_at));
      const day = parts.find(p => p.type === "weekday").value;
      const hour = Number(parts.find(p => p.type === "hour").value);
      if (!days.has(day)) days.set(day, counts());
      if (!hours.has(hour)) hours.set(hour, counts());
      byActor[row.actor][event]++;
      days.get(day)[event]++;
      hours.get(hour)[event]++;
      total++;
    }
    return { changedFrom: from, changedBefore: before, timeZone, total, byActor,
      byWeekday: [...days].map(([weekday, data]) => ({ weekday, ...data })),
      byHour: [...hours].sort(([a], [b]) => a - b).map(([hour, data]) => ({ hour, ...data })),
      basis: "Observed changes only. Sync and automatic marking can affect times and counts. Unknown actors cannot be attributed to a person." };
  }

  searchArchive({ query, limit = 25, accountId }) {
    const needle = query.toLowerCase();
    const matches = this.db.prepare(`
      SELECT a.*, o.first_observed_at, o.readState, o.starred, o.readLater
      FROM article_archive a JOIN observed_articles o ON a.id = o.id
      WHERE (? IS NULL OR a.account_id = ?)
        AND (instr(lower(a.title), ?) > 0 OR instr(lower(a.excerpt), ?) > 0)
      ORDER BY o.first_observed_at DESC, a.id LIMIT ?
    `).all(accountId ?? null, accountId ?? null, needle, needle, limit);
    return matches.map(row => ({
      id: row.id, title: row.title, excerpt: row.excerpt, accountId: row.account_id, feedId: row.feed_id, url: row.url,
      publishedAt: row.published_at, firstObservedAt: row.first_observed_at,
      readState: value(row, "readState"), starred: value(row, "starred"), readLater: value(row, "readLater")
    }));
  }

  text(url) {
    const row = this.db.prepare("SELECT result FROM publisher_text WHERE url = ? AND fetched_at > ?")
      .get(url, Date.now() - 7 * 86_400_000);
    return row ? JSON.parse(row.result) : null;
  }

  cacheText(url, result) {
    const now = Date.now();
    this.db.prepare("DELETE FROM publisher_text WHERE fetched_at <= ?").run(now - 7 * 86_400_000);
    this.db.prepare("INSERT OR REPLACE INTO publisher_text VALUES (?, ?, ?)").run(url, now, JSON.stringify(result));
    this.db.exec("DELETE FROM publisher_text WHERE rowid IN (SELECT rowid FROM publisher_text ORDER BY fetched_at DESC, rowid DESC LIMIT -1 OFFSET 256)");
  }

  close() { this.db.close(); }
}
