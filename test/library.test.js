import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { test } from "node:test";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { Library, SnapshotProvider } from "../src/library.js";
import { createListener } from "../src/server.js";
import { ReederManagement } from "../src/management.js";
import { ArticleLedger } from "../src/ledger.js";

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

test("subscription views exclude unlisted feeds and Read Later sources while retaining historical article filters", () => {
  const input = fixture();
  const active = input.feeds[0];
  const removed = { ...active, id: "removed", title: "Removed subscription", active: false };
  const savedSource = { ...active, id: "saved-source", accountId: "ReadLater/default", active: true };
  input.accounts.push({ id: savedSource.accountId, title: "Read Later", service: null });
  input.feeds.push(removed, savedSource);
  input.folders[0].feedIds.push(removed.id);
  input.articles.push({ ...input.articles[1], id: "archived-article", feedId: removed.id });
  const library = new Library(input);

  assert.equal(library.accountSummary().totals.feeds, 1);
  assert.deepEqual(library.listFeeds().feeds.map(feed => feed.id), [active.id]);
  assert.ok(!library.listFeeds().folders[0].feedIds.includes(removed.id));
  assert.equal(library.managementTargets().feed(removed.id), null);
  assert.equal(library.feedRemovalImpact(removed.id), null);
  assert.equal(library.feedHealth("account").duplicateGroups.length, 0);
  assert.equal(library.exportOPML("account").exportedFeeds, 1);
  assert.deepEqual(library.articles({ feedId: removed.id }).articles.map(article => article.id), ["archived-article"]);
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

test("Read Later pages contain only saved copies, including copies with no usable URL", () => {
  const input = fixture();
  const later = "ReadLater/default";
  input.accounts.push({ id: later, title: "Read Later", service: null });
  input.articles.push({ ...input.articles[1], id: "saved-a", accountId: later, feedId: null },
    { ...input.articles[0], id: "saved-b", accountId: later, feedId: null });
  input.tags.push({ id: "saved-tag", accountId: later, title: "Research", articleIds: ["saved-a", "saved-a"] });
  const library = new Library(input);

  const first = library.articles({ savedOnly: true, limit: 1 });
  assert.deepEqual(first.articles.map(article => article.id), ["saved-a"]);
  assert.deepEqual(first.articles[0].tagIds, ["saved-tag"]);
  const second = library.articles({ savedOnly: true, cursor: first.nextCursor });
  assert.deepEqual(second.articles.map(article => article.id), ["saved-b"]);
  assert.equal(second.articles[0].readLater, true);
  assert.equal(second.articles[0].savedArticleId, "saved-b");
  assert.equal(library.article("a").savedArticleId, "saved-a");
  assert.throws(() => library.articles({ cursor: first.nextCursor }), /different filters/u);

  input.articles.push({ ...input.articles.at(-2), id: "duplicate-saved-a" });
  assert.equal(new Library(input).article("a").savedArticleId, null);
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

test("MCP Streamable HTTP client discovers and calls the read-only tools", async t => {
  const provider = new SnapshotProvider(async () => fixture());
  const token = randomBytes(32).toString("base64url");
  const listener = createListener(provider, token, undefined, {
    reeder: async () => "running",
    tunnel: async () => "readiness_unverified"
  }).listen(0, "127.0.0.1");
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
  assert.equal(list.tools.length, 23);
  assert.ok(list.tools.every(tool => tool.annotations.readOnlyHint));
  assert.equal(list.tools.find(tool => tool.name === "preview_website_subscription").annotations.openWorldHint, true);
  const status = (await client.callTool({ name: "get_status", arguments: {} })).structuredContent;
  assert.equal(status.snapshot.state, "available");
  assert.ok(status.snapshot.capturedAt);
  assert.equal(status.tunnel.state, "readiness_unverified");
  assert.deepEqual(status.reeder, {
    state: "running",
    feedRefresh: { state: "unknown", lastSuccessfulAt: null },
    iCloudSync: { state: "unknown", lastSuccessfulAt: null }
  });
  assert.deepEqual(status.writes, { tools: [], uiReadiness: "disabled" });
  const calls = {
    get_account_summary: {},
    list_feeds: {},
    get_unread_articles: { limit: 1 },
    get_starred_articles: {},
    get_read_later_articles: {},
    get_articles: { readState: "unknown" },
    get_article: { id: "a", includeContent: true },
    get_article_full_text: { id: "a" },
    get_articles_by_tag: { tagId: "tag" },
    list_tags: {},
    get_article_history: {},
    search_article_archive: { query: "Synthetic" },
    refresh_snapshot: {},
    export_opml: { accountId: "account" },
    preview_opml_import: { accountId: "account", opml: "<opml><body/></opml>" },
    preview_library_edit: { edit: { operation: "rename_folder", folderId: "folder", title: "Research" } },
    preview_subscription_cleanup: { accountId: "account", edits: [
      { operation: "move_feed", feedId: "feed", folderId: null },
      { operation: "remove_empty_folder", folderId: "folder" }
    ] },
    get_feed_health: {},
    search_articles: { query: "needle" },
    get_reading_stats: {}
  };
  for (const [name, args] of Object.entries(calls)) {
    const result = await client.callTool({ name, arguments: args });
    assert.equal(result.isError, undefined, `${name}: ${JSON.stringify(result.content)}`);
    assert.equal(result.structuredContent.snapshot.stale, false, name);
  }
  const preview = await client.callTool({ name: "preview_library_edit", arguments: calls.preview_library_edit });
  assert.equal(preview.structuredContent.writeAvailable, false);
  assert.equal(preview.structuredContent.status, "planned");
  const website = await client.callTool({ name: "preview_website_subscription", arguments: {
    websiteUrl: "https://127.0.0.1/feed", accountId: "account"
  } });
  assert.equal(website.isError, true);
  assert.match(website.content[0].text, /public HTTPS/u);
});

test("the MCP advertises enabled Reeder writes and verifies the resulting snapshot", async t => {
  const data = fixture();
  const token = randomBytes(32).toString("base64url");
  const provider = new SnapshotProvider(async () => data);
  const manager = new ReederManagement(provider, {
    operations: ["set_article_starred"],
    async readiness() { return "dialog_blocking"; },
    async execute(command) {
      assert.equal(command.article.id, "a");
      data.articles.find(article => article.id === "a").starred = command.wanted;
    }
  });
  const listener = createListener(provider, token, manager).listen(0, "127.0.0.1");
  await once(listener, "listening");
  t.after(() => { listener.closeAllConnections(); listener.close(); });
  const client = new Client({ name: "reeder-management-test", version: "1.0.0" });
  await client.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${listener.address().port}/mcp`), {
    requestInit: { headers: { authorization: `Bearer ${token}` } }
  }));
  t.after(() => client.close());
  const results = await client.listTools();
  assert.deepEqual(results.tools.filter(tool => tool.annotations.readOnlyHint === false).map(tool => tool.name).sort(),
    ["batch_article_edits", "set_article_starred"]);
  const status = (await client.callTool({ name: "get_status", arguments: {} })).structuredContent;
  assert.deepEqual(status.writes, { tools: ["set_article_starred"], uiReadiness: "dialog_blocking" });
  const changed = await client.callTool({ name: "set_article_starred", arguments: { articleId: "a", starred: true } });
  assert.equal(changed.structuredContent.status, "verified");
  const input = {
    edits: [{ operation: "set_article_starred", articleId: "a", starred: true }],
    dryRun: false,
    requestId: "streamable-http-test"
  };
  const accepted = await client.callTool({ name: "batch_article_edits", arguments: input });
  const retried = await client.callTool({ name: "batch_article_edits", arguments: input });
  assert.ok(accepted.structuredContent.id);
  assert.equal(retried.structuredContent.id, accepted.structuredContent.id);
  const batch = await client.callTool({ name: "get_article_batch", arguments: { id: accepted.structuredContent.id } });
  assert.equal(batch.structuredContent.state, "finished");
  assert.equal(batch.structuredContent.results[0].status, "already_set");
});

test("discovery dates and changes use observations and preserve known MCP attribution", async t => {
  const ledger = new ArticleLedger(":memory:");
  t.after(() => ledger.close());
  const original = fixture();
  const initial = "2026-12-20T00:00:00.000Z";
  const current = "2026-12-29T00:00:00.000Z";
  original.articles[0].readState = "unread";
  const baseline = new Library(original);
  ledger.observe(baseline.observedArticles(), initial, id => baseline.article(id));
  original.articles[0].readState = "read";
  original.articles[0].starred = false;
  original.articles.push({ ...original.articles[0], id: "old-but-recently-seen", publishedAt: 1 });
  const library = new Library(original);
  library.firstObserved = ledger.observe(library.observedArticles(), current, id => library.article(id));
  ledger.verified({ articleId: "b", field: "readState", previous: "unread", current: "read" }, initial, current);
  assert.deepEqual(library.articles({ observedFrom: current }).articles.map(article => article.id), ["old-but-recently-seen"]);
  assert.equal(library.article("b").firstObservedAt, initial);
  assert.deepEqual(ledger.history({ articleId: "b" }).events.map(event => [event.field, event.actor]),
    [["readState", "mcp"], ["starred", "unknown"]]);
  assert.equal(library.listTags().tags[0].unread, 1);
  original.articles = original.articles.filter(article => article.id !== "b");
  const newer = new Library(original);
  ledger.observe(newer.observedArticles(), "2026-12-30T00:00:00.000Z", id => newer.article(id));
  assert.equal(ledger.searchArchive({ query: "Synthetic" }).find(article => article.id === "b").readState, "read");
});

test("pinned pagination stays on its original capture when a newer snapshot arrives", async () => {
  const data = fixture();
  const provider = new SnapshotProvider(async () => data);
  const first = await provider.get();
  const page = first.library.articles({ limit: 1, snapshotId: first.id });
  provider.pin(first);
  data.articles[1].publishedAt = 1;
  data.articles.push({ ...data.articles[0], id: "new-item" });
  const revised = await provider.get({ fresh: true });
  assert.notEqual(revised.id, first.id);
  const followup = provider.page(first.id).library.articles({ limit: 10, cursor: page.nextCursor });
  assert.deepEqual(followup.articles.map(article => article.id), ["b", "c"]);
});
