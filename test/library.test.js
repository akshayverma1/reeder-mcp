import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { test } from "node:test";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { Library, SnapshotProvider } from "../src/library.js";
import { createListener } from "../src/server.js";
import { getStatus } from "../src/status.js";
import { ReederManagement } from "../src/management.js";
import { NativeReederController } from "../src/native-control.js";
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

test("Reeder's last account sync is independent of snapshot capture, feed success and iCloud success", () => {
  const data = fixture();
  data.accounts[0].lastSync = 1760000000;
  const library = new Library(data);
  assert.deepEqual(library.accountSync(), [{ accountId: "account", lastSyncAt: "2025-10-09T08:53:20.000Z" }]);
  assert.equal(library.accountSummary().accounts[0].lastSyncAt, library.accountSync()[0].lastSyncAt);
  data.accounts[0].lastSync = 1e18;
  assert.throws(() => new Library(data), /invalid account sync date/u);
});

test("only active subscriptions with recorded request errors affect feed health and status", async () => {
  const data = fixture();
  const main = data.feeds[0];
  main.requestError = true;
  data.accounts.push({ id: "ReadLater/default", title: "Read Later", service: null });
  data.feeds.push({ ...main, id: "gone", active: false }, { ...main, id: "saved", accountId: "ReadLater/default" },
    { ...main, id: "other", requestError: false }, { ...main, id: "unreported", requestError: null });
  const library = new Library(data);
  assert.deepEqual(library.feedHealth().feeds.map(f => [f.id, f.upstreamRefresh]), [
    ["feed", "error_recorded"], ["other", "unknown"], ["unreported", "unknown"]
  ]);
  const provider = new SnapshotProvider(async () => data);
  const status = await getStatus(provider, undefined, undefined, []);
  assert.deepEqual(status.reeder.feedRefresh, {
    state: "errors_recorded", lastSuccessfulAt: null, feedsWithErrors: 1, feedsChecked: 2
  });
  main.requestError = false;
  await provider.get({ fresh: true });
  const updated = await getStatus(provider, undefined, undefined, []);
  assert.deepEqual(updated.reeder.feedRefresh, {
    state: "unknown", lastSuccessfulAt: null, feedsWithErrors: 0, feedsChecked: 2
  });
  assert.equal(updated.reeder.iCloudSync.state, "unknown");
  main.requestError = "raw server response";
  assert.throws(() => new Library(data), /incompatible field at feeds.0.requestError/u);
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
  assert.equal(list.tools.length, 25);
  assert.ok(list.tools.every(tool => tool.annotations.readOnlyHint));
  assert.equal(list.tools.find(tool => tool.name === "preview_website_subscription").annotations.openWorldHint, true);
  const status = (await client.callTool({ name: "get_status", arguments: {} })).structuredContent;
  assert.equal(status.snapshot.state, "available");
  assert.ok(status.snapshot.capturedAt);
  assert.equal(status.tunnel.state, "readiness_unverified");
  assert.deepEqual(status.reeder, {
    state: "running",
    accountSync: [{ accountId: "account", lastSyncAt: null }],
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
    get_feed_engagement: {},
    get_reading_patterns: {},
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
  assert.deepEqual(status.writes, { tools: ["batch_article_edits", "set_article_starred"], uiReadiness: "dialog_blocking", busy: false });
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

test("the full MCP reports exactly its registered writes, guards sidebar actions and journals group requests", async t => {
  const data = fixture();
  Object.assign(data.accounts[0], { title: "Feeds", service: "Feeds", lastSync: 1760000000 });
  data.feeds[0].siteURL = "https://www.example.test/";
  data.tags[0].title = "Tag";
  data.articles[2].url = "https://example.test/other";
  const provider = new SnapshotProvider(async () => data);
  const edits = [];
  const controller = new NativeReederController("test", async input => {
    if (input.command === "write_readiness") return { state: "ready" };
    if (input.command === "write_capabilities") return { sidebar: false };
    edits.push(input);
    if (input.field === "tags") data.tags = [];
  }, async () => true);
  const manager = new ReederManagement(provider, controller, { verificationWaits: [0] });
  const token = randomBytes(32).toString("base64url");
  const listener = createListener(provider, token, manager).listen(0, "127.0.0.1");
  await once(listener, "listening");
  t.after(() => { listener.closeAllConnections(); listener.close(); });
  const client = new Client({ name: "reeder-management-test", version: "1.0.0" });
  await client.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${listener.address().port}/mcp`), {
    requestInit: { headers: { authorization: `Bearer ${token}` } }
  }));
  t.after(() => client.close());
  const call = (name, args = {}) => client.callTool({ name, arguments: args });
  const { tools } = await client.listTools();
  const writes = tools.filter(tool => !tool.annotations.readOnlyHint);
  const state = (await call("get_status")).structuredContent;
  const readSchema = tools.find(tool => tool.name === "get_articles").inputSchema;
  assert.equal(readSchema.properties.publishedFrom.format, "date-time");
  assert.equal(readSchema.properties.publishedFrom.pattern, undefined);
  assert.ok(!JSON.stringify(tools).includes("\\p{Cc}"));
  assert.equal((await call("get_articles", { observedFrom: "2025-02-30T12:00:00Z" })).isError, true);
  assert.equal((await call("get_articles", { observedFrom: "2025-02-28T12:00:00+02:00" })).isError, undefined);
  assert.equal((await call("create_folder", { accountId: "account", title: "Two\nLines", feedId: "feed" })).isError, true);
  assert.equal(state.writes.sidebar, "event_access_required");
  assert.deepEqual(state.writes.tools.sort(), writes.map(tool => tool.name).sort());
  assert.equal(state.reeder.accountSync[0].lastSyncAt, new Date(1760000000000).toISOString());
  for (const operation of ["add_feed", "subscribe_website", "import_opml", "create_folder"]) {
    assert.equal(writes.find(tool => tool.name === operation).annotations.openWorldHint, true);
  }
  for (const operation of ["remove_feed", "move_feed", "delete_folder", "delete_tag", "merge_tags"]) {
    assert.equal(writes.find(tool => tool.name === operation).annotations.destructiveHint, true);
  }
  const preview = await call("preview_library_edit", { edit: { operation: "move_feed", feedId: "feed", folderId: null } });
  assert.equal(preview.structuredContent.writeAvailable, false);
  assert.match(preview.structuredContent.writeUnavailableReason, /macOS access/u);
  assert.equal((await call("remove_feed", { feedId: "feed", confirm: true })).isError, true);
  assert.equal((await call("delete_folder", { folderId: "folder" })).isError, true);
  const refused = await call("remove_feed", { feedId: "feed", confirm: true, confirmUrl: data.feeds[0].url });
  assert.equal(refused.isError, true);
  assert.match(refused.content[0].text, /macOS access/u);
  const batch = await call("batch_article_edits", { edits: [
    { operation: "set_article_tags", articleId: "a", removeTagIds: ["tag"] },
    { operation: "create_tag", articleId: "a", accountId: "account", title: "New" }
  ] });
  assert.deepEqual(batch.structuredContent.results.map(r => r.status), ["planned", "planned"]);
  assert.equal(edits.length, 0);
  const contents = { accountId: "account", requestId: "import",
    opml: '<opml><body><outline xmlUrl="https://example.test/rss"/></body></opml>' };
  const imported = (await call("import_opml", contents)).structuredContent;
  const result = (await call("get_reeder_batch", { id: imported.id })).structuredContent;
  assert.equal(result.results[0].skippedExisting, true);
  assert.equal((await call("import_opml", contents)).structuredContent.id, imported.id);
  const deletion = { tagId: "tag", requestId: "delete-tag" };
  const submitted = (await call("delete_tag", deletion)).structuredContent;
  assert.equal((await call("delete_tag", deletion)).structuredContent.id, submitted.id);
  const outcome = (await call("get_reeder_batch", { id: submitted.id })).structuredContent;
  assert.equal(outcome.results[0].status, "verified");
  assert.equal(outcome.results[0].tagId, "tag");
  assert.equal(edits.length, 1);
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

test("feed engagement excludes unknown read states from the denominator and respects the selected cohort", () => {
  const data = fixture();
  data.articles[1].readLater = true;
  data.feeds.push({ ...data.feeds[0], id: "other", title: "Other" });
  data.articles.push({ ...data.articles[2], id: "other-item", feedId: "other", url: "" });
  const library = new Library(data);
  const report = library.feedEngagement();
  assert.equal(report.feeds.length, 2);
  assert.deepEqual(report.feeds[0], {
    feedId: "feed", accountId: "account", title: "Synthetic feed", articles: 3, unread: 1, read: 1, starred: 1,
    saved: 1, tagged: 1, unknownReadState: 1, readPercentOfKnown: 50, starredPercent: 33.3,
    taggedPercent: 33.3, savedPercent: 33.3
  });
  assert.equal(report.feeds[1].readPercentOfKnown, null);
  assert.equal(library.feedEngagement({ tagId: "tag" }).feeds[0].articles, 1);
  assert.deepEqual(library.feedEngagement({ publishedFrom: "2031-01-01T00:00:00Z" }).feeds, []);
});

test("reading patterns use observation times, separate uncertain states and attribute verified tag edits only", async t => {
  const ledger = new ArticleLedger(":memory:");
  t.after(() => ledger.close());
  const data = fixture();
  const first = "2026-06-01T20:00:00.000Z";
  const changed = "2026-06-01T23:15:00.000Z";
  const last = "2026-06-02T12:15:00.000Z";
  function observe(when) {
    const library = new Library(data);
    ledger.observe(library.observedArticles(), when, id => library.article(id));
  }
  observe(first);
  assert.deepEqual(ledger.history().events, []);
  data.tags.push({ id: "new", accountId: "account", title: "New", articleIds: ["a"] });
  data.articles[1].readState = "read";
  data.articles[2].readState = "unread";
  observe(changed);
  ledger.verified({ articleId: "a", field: "tagIds", previous: ["tag"], current: ["new", "tag"] }, first, changed);
  data.tags.reverse();
  data.articles[1].starred = true;
  observe(last);
  const options = { feedId: "feed", timeZone: "Europe/Paris", changedFrom: changed, changedBefore: last };
  const summary = ledger.readingPatterns(options);
  assert.equal(summary.total, 3);
  assert.equal(summary.byActor.mcp.tagChanges, 1);
  assert.equal(summary.byActor.unknown.markedRead, 1);
  assert.equal(summary.byActor.unknown.uncertainReadChanges, 1);
  assert.equal(summary.byActor.unknown.markedUnread, 0);
  assert.equal(summary.byWeekday[0].weekday, "Tue");
  assert.equal(summary.byHour[0].hour, 1);
  assert.equal(ledger.readingPatterns({ ...options, actor: "mcp" }).total, 1);
  assert.equal(ledger.readingPatterns({ ...options, accountId: "missing" }).total, 0);
  assert.equal(ledger.history().events.filter(e => e.field === "tagIds").length, 1);
  assert.throws(() => ledger.readingPatterns({ ...options, timeZone: "Bogus/City" }), /time zone/u);
  assert.throws(() => ledger.readingPatterns({ ...options, changedBefore: first }), /valid dates/u);
});
