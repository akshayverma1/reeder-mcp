import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { test } from "node:test";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { Library, SnapshotProvider } from "../src/library.js";
import { createListener } from "../src/server.js";

function fixture() {
  const base = {
    accountId: "account", feedId: "feed", pageTitle: "Synthetic article",
    author: "", summary: "<b>A short excerpt</b>", url: "https://example.test/article",
    publishedAt: 1760000000, starredAt: null, readState: "unread",
    starred: false, fullHtml: "", fullText: "", html: "", body: ""
  };
  return {
    accounts: [{ id: "account", title: "Synthetic account", service: null }],
    feeds: [{ id: "feed", accountId: "account", title: "Synthetic feed", url: "https://example.test/rss" }],
    folders: [{ id: "folder", accountId: "account", title: "Synthetic folder", feedIds: ["feed", "feed"] }],
    tags: [{ id: "tag", accountId: "account", title: "", articleIds: ["a"] }],
    articles: [
      { ...base, id: "b", starred: true, readState: "read", url: "javascript:alert(1)" },
      { ...base, id: "a", fullHtml: "<div>Hidden needle<a href='https://example.test/track'> link</a><script>alert(1)</script></div>" },
      { ...base, id: "c", readState: "unknown", publishedAt: null }
    ]
  };
}

test("totals distinguish read, unread and unknown and deduplicate folder membership", () => {
  const library = new Library(fixture());
  assert.deepEqual(library.accountSummary().totals, {
    accounts: 1, feeds: 1, articles: 3, unread: 1, read: 1, starred: 1, unknownReadState: 1
  });
  assert.equal(library.listFeeds("account").folders[0].unread, 1);
  assert.equal(library.articles({ folderId: "folder", readState: "unread" }).articles[0].id, "a");
});

test("keyset pagination handles ties, missing times and changed filters", () => {
  const library = new Library(fixture());
  const first = library.articles({ limit: 1 });
  assert.equal(first.articles[0].id, "a");
  const second = library.articles({ limit: 1, cursor: first.nextCursor });
  assert.equal(second.articles[0].id, "b");
  const last = library.articles({ limit: 1, cursor: second.nextCursor });
  assert.equal(last.articles[0].id, "c");
  assert.equal(last.nextCursor, null);
  assert.throws(() => library.articles({ cursor: first.nextCursor, starred: true }), /different filters/u);
  assert.equal(library.articles({ publishedFrom: "2025-10-09T08:53:20Z" }).articles.length, 2);
  assert.equal(library.articles({ publishedBefore: "2025-10-09T08:53:20Z" }).articles.length, 0);
});

test("body is opt-in, searchable as text, and embeds and executable URLs are removed", () => {
  const library = new Library(fixture());
  assert.equal(library.article("a", false).content, undefined);
  assert.equal(library.article("a", true).content, "Hidden needle link");
  assert.equal(library.article("b", true).url, null);
  const result = library.articles({ query: "needle" }).articles;
  assert.deepEqual(result.map(article => article.id), ["a"]);
  assert.equal(result[0].excerpt, "A short excerpt");
  assert.equal(library.articles({ query: "alert(1)" }).articles.length, 0);
});

test("duplicate article identities invalidate a snapshot", () => {
  const input = fixture();
  input.articles.push({ ...input.articles[0] });
  assert.throws(() => new Library(input), /duplicate article/u);
});

test("snapshot refresh coalesces requests and a failed reload keeps the last good capture", async () => {
  let captures = 0;
  const provider = new SnapshotProvider(async () => {
    if (++captures > 1) throw new Error("Storage unavailable");
    return fixture();
  }, { maxAgeMs: 0 });
  const results = await Promise.all([provider.get(), provider.get(), provider.get()]);
  assert.equal(captures, 1);
  assert.ok(results.every(result => result.library === results[0].library));
  const stale = await provider.get();
  assert.equal(captures, 4);
  assert.equal(stale.capturedAt, results[0].capturedAt);
  assert.deepEqual(stale.status, { stale: true, error: "Storage unavailable" });
});

test("MCP Streamable HTTP client discovers and calls all eight read-only tools", async t => {
  const provider = new SnapshotProvider(async () => fixture());
  const token = randomBytes(32).toString("base64url");
  const listener = createListener(provider, token).listen(0, "127.0.0.1");
  await once(listener, "listening");
  t.after(() => { listener.closeAllConnections(); listener.close(); });
  const url = new URL(`http://127.0.0.1:${listener.address().port}/mcp`);
  assert.equal((await fetch(url)).status, 401);
  assert.equal((await fetch(url, { headers: { origin: "https://example.test", authorization: `Bearer ${token}` } })).status, 403);

  const client = new Client({ name: "reeder-local-test", version: "1.0.0" });
  const transport = new StreamableHTTPClientTransport(url, { requestInit: { headers: { authorization: `Bearer ${token}` } } });
  t.after(() => client.close());
  await client.connect(transport);
  const list = await client.listTools();
  assert.equal(list.tools.length, 8);
  assert.ok(list.tools.every(tool => tool.annotations.readOnlyHint));
  const calls = {
    get_account_summary: {},
    list_feeds: {},
    get_unread_articles: { limit: 1 },
    get_starred_articles: {},
    get_articles: { readState: "unknown" },
    get_article: { id: "a", includeContent: true },
    search_articles: { query: "needle" },
    get_reading_stats: {}
  };
  for (const [name, args] of Object.entries(calls)) {
    const result = await client.callTool({ name, arguments: args });
    assert.equal(result.isError, undefined, `${name}: ${JSON.stringify(result.content)}`);
    assert.equal(result.structuredContent.snapshot.stale, false, name);
  }
});
