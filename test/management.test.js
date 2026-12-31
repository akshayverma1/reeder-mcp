import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { ArticleLedger } from "../src/ledger.js";
import { Library } from "../src/library.js";
import { ManagementError, ReederManagement, previewLibraryEdit } from "../src/management.js";
import { NativeReederController } from "../src/native-control.js";
import { getStatus } from "../src/status.js";
import { previewOPML } from "../src/opml.js";

function fixture() {
  return {
    accounts: [{ id: "feeds/user", title: "Feeds", service: null }, { id: "ReadLater/default", title: "Read Later", service: null }],
    feeds: [], folders: [], tags: [],
    articles: [{
      id: "feeds/user/item/key", accountId: "feeds/user", feedId: null,
      pageTitle: "Sample", url: "https://example.test/article", author: "", summary: "",
      publishedAt: 1, starredAt: null, readState: "read", starred: false, readLater: false,
      fullHtml: "", fullText: "", html: "", body: ""
    }]
  };
}

function adapter(library) {
  return { async get(options) {
    assert.equal(options.fresh, true);
    return { status: { stale: false }, library: new Library(library) };
  } };
}

test("management checks fresh state and serializes duplicate requests", async () => {
  const data = fixture();
  let writes = 0;
  const controller = { operations: ["set_article_starred"], async execute(payload) {
    assert.equal(payload.uniqueURL, true);
    writes++;
    data.articles[0].starred = payload.wanted;
  } };
  const manager = new ReederManagement(adapter(data), controller);
  const action = { operation: "set_article_starred", articleId: data.articles[0].id, starred: true };
  const results = await Promise.all([manager.perform(action), manager.perform(action)]);
  assert.equal(writes, 1);
  assert.deepEqual(results.map(result => result.status), ["verified", "already_set"]);
});

test("batches preview without editing, verify changes and guard undo against newer state", async () => {
  const data = fixture();
  let writes = 0;
  const manager = new ReederManagement(adapter(data), {
    operations: ["set_article_starred"],
    async execute(payload) {
      writes++;
      data.articles[0].starred = payload.wanted;
    }
  }, { verificationWaits: [0] });
  const action = { operation: "set_article_starred", articleId: data.articles[0].id, starred: true };
  assert.equal((await manager.batch([action], true)).results[0].status, "planned");
  assert.equal(writes, 0);
  const job = await manager.batch([action, action], false, "stars-1");
  const retry = await manager.batch([action, action], false, "stars-1");
  assert.equal(retry.id, job.id);
  await manager.perform(action); // Queued behind the batch.
  const result = manager.batchStatus(job.id);
  assert.deepEqual(result.results.map(item => item.status), ["verified", "already_set"]);
  assert.deepEqual(await manager.batch([action, action], false, "stars-1"), result);
  await assert.rejects(manager.batch([action], false, "stars-1"), /different article edits/u);
  assert.equal(writes, 1);
  const undo = result.results[0].undo;
  assert.equal(undo.expected, true);
  assert.equal(undo.starred, false);
  assert.equal((await manager.perform(undo)).status, "verified");
  assert.equal((await manager.perform(undo)).status, "already_set");
  assert.equal(data.articles[0].starred, false);
});

test("batch progress survives process exit and an interrupted edit is not replayed", async t => {
  const directory = mkdtempSync(join(tmpdir(), "reeder-batches-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const path = join(directory, "history.sqlite");
  const actions = [
    { articleId: "a", operation: "set_article_read", read: true },
    { articleId: "b", operation: "set_article_starred", starred: true },
    { articleId: "c", operation: "set_article_read_later", readLater: true }
  ];
  const completed = { articleId: "a", operation: "set_article_read", status: "verified", readState: "read" };
  const id = execFileSync(process.execPath, ["--input-type=module", "-e", `
    import { ArticleLedger } from ${JSON.stringify(new URL("../src/ledger.js", import.meta.url))};
    const ledger = new ArticleLedger(process.argv[1]);
    const job = ledger.batches.submit(${JSON.stringify(actions)}, "review-1").batch;
    ledger.batches.beginEdit(job.id, 0);
    ledger.batches.recordEdit(job.id, ${JSON.stringify(completed)});
    ledger.batches.beginEdit(job.id, 1);
    console.log(job.id);
    ledger.close();
  `, path], { encoding: "utf8" }).trim();
  const ledger = new ArticleLedger(path);
  t.after(() => ledger.close());
  const provider = { ...adapter(fixture()), ledger };
  const manager = new ReederManagement(provider, {
    operations: actions.map(action => action.operation),
    async execute() { assert.fail("An interrupted mutation must not be dispatched again."); }
  });
  const recovered = manager.batchStatus(id);
  assert.equal(recovered.state, "finished");
  assert.equal(recovered.stopReason, "interrupted");
  assert.deepEqual(recovered.results.map(item => item.status), ["verified", "unverified", "not_started"]);
  assert.deepEqual(recovered.results[0], completed);
  assert.deepEqual(await manager.batch(actions, false, "review-1"), recovered);
  const reopened = new ArticleLedger(path);
  try { assert.deepEqual(reopened.batches.lookup(id), recovered); }
  finally { reopened.close(); }
});

test("a batch stops after an unverified mutation and records which edits never started", async () => {
  const data = fixture();
  let writes = 0;
  const manager = new ReederManagement(adapter(data), {
    operations: ["set_article_read"],
    async execute() { writes++; throw new ManagementError("control_timeout", "Reeder did not reply."); }
  }, { verificationWaits: [0] });
  const action = { operation: "set_article_read", articleId: data.articles[0].id, read: false };
  const job = await manager.batch([action, action], false);
  await manager.perform({ ...action, read: true });
  const result = manager.batchStatus(job.id);
  assert.equal(result.stopReason, "unverified_edit");
  assert.deepEqual(result.results.map(item => item.status), ["unverified", "not_started"]);
  assert.equal(writes, 1);
});

test("a persistent desktop lock or lost grant stops the batch after one rejected request", async () => {
  for (const stopReason of ["screen_locked", "permission_required"]) {
    const data = fixture();
    let calls = 0;
    const manager = new ReederManagement(adapter(data), {
      operations: ["set_article_read"],
      async execute() {
        calls++;
        throw new ManagementError("not_dispatched", "The Reeder desktop is unavailable.", { stopReason });
      }
    });
    const action = { operation: "set_article_read", articleId: data.articles[0].id, read: false };
    const job = await manager.batch([action, action, action], false, "locked");
    await manager.perform({ ...action, read: true });
    const result = manager.batchStatus(job.id);
    assert.equal(result.stopReason, stopReason);
    assert.deepEqual(result.results.map(item => item.status), ["rejected", "not_started", "not_started"]);
    assert.equal(calls, 1);
  }
});

test("refresh records acceptance separately from upstream completion", async () => {
  const manager = new ReederManagement(adapter(fixture()), {
    operations: [],
    async requestRefresh() { return { status: "requested" }; }
  });
  assert.equal(manager.lastRefreshRequestedAt, null);
  const result = await manager.requestRefresh();
  assert.equal(result.status, "requested");
  assert.equal(result.upstreamCompletion, "unknown");
  assert.equal(result.accountSync.state, "unknown");
  assert.equal(result.requestedAt, manager.lastRefreshRequestedAt);
});

test("sync reports before and after timestamps and feed errors without repeating a request", async () => {
  const data = fixture();
  for (const account of data.accounts) account.lastSync = 100;
  data.feeds.push({ id: "feed", title: "Test", accountId: data.accounts[0].id,
    url: "https://example.test/feed", requestError: true });
  let requests = 0, snapshots = 0;
  const provider = { async get(options) {
    snapshots++;
    if (snapshots === 2) data.accounts[0].lastSync++;
    if (snapshots === 3) data.accounts[1].lastSync++;
    return adapter(data).get(options);
  } };
  const manager = new ReederManagement(provider, {
    async requestRefresh() { requests++; return { status: "requested" }; }
  }, { refreshWaits: [0, 0, 0] });
  const result = await manager.requestRefresh();
  assert.equal(result.status, "requested");
  assert.equal(requests, 1);
  assert.equal(snapshots, 3);
  assert.equal(result.upstreamCompletion, "unknown");
  assert.equal(result.accountSync.state, "advanced");
  assert.ok(result.accountSync.accounts.every(a => a.advanced && a.lastSyncAt > a.previousSyncAt));
  assert.equal(result.accountSync.feedRefresh.state, "errors_recorded");
  assert.equal(result.accountSync.feedRefresh.feedsWithErrors, 1);
  const next = await manager.requestRefresh({ waitForAccountSync: false });
  assert.equal(next.accountSync.state, "not_checked");
  assert.equal(requests, 2);
  assert.equal(snapshots, 3);
});

test("failed or partial sync observations leave upstream completion unknown", async () => {
  for (const state of ["no_advance_observed", "partially_advanced", "snapshot_stale", "baseline_unavailable"]) {
    const data = fixture();
    for (const account of data.accounts) account.lastSync = 100;
    let calls = 0;
    const manager = new ReederManagement({ async get(options) {
      if (state === "baseline_unavailable") throw new Error("private data");
      if (calls && state === "snapshot_stale") return { status: { stale: true } };
      if (calls && state === "partially_advanced") data.accounts[0].lastSync++;
      return adapter(data).get(options);
    } }, {
      async requestRefresh() { calls++; return { status: "requested" }; }
    }, { refreshWaits: [0, 0] });
    const result = await manager.requestRefresh();
    assert.equal(result.accountSync.state, state);
    assert.equal(result.upstreamCompletion, "unknown");
    assert.equal(calls, 1);
  }
});

test("status reflects late account advances without requesting a second sync or trusting old captures", async () => {
  const data = fixture();
  for (const account of data.accounts) account.lastSync = 100;
  let calls = 0, stale = false;
  const provider = { async get() {
    return { status: { stale }, library: new Library(data), capturedAt: new Date().toISOString() };
  } };
  const manager = new ReederManagement(provider, {
    async requestRefresh() { calls++; data.accounts[0].lastSync++; return { status: "requested" }; }
  }, { refreshWaits: [0] });
  const status = async () => (await getStatus(provider, manager, undefined, [])).reeder.feedRefresh;
  assert.equal((await manager.requestRefresh()).accountSync.state, "partially_advanced");
  assert.equal((await status()).sinceRequest.state, "partially_advanced");
  data.accounts[1].lastSync++;
  stale = true;
  assert.equal((await status()).sinceRequest, undefined);
  stale = false;
  const later = await status();
  assert.equal(later.sinceRequest.state, "advanced");
  assert.equal(later.lastSuccessfulAt, null);
  assert.equal(calls, 1);
});

test("an ambiguous dispatch is verified without sending a second mutation", async () => {
  const data = fixture();
  let writes = 0;
  const manager = new ReederManagement(adapter(data), {
    operations: ["set_article_read"],
    async execute() { writes++; throw new ManagementError("control_timeout", "Reeder did not reply."); }
  }, { verificationWaits: [0] });
  const result = await manager.perform({ operation: "set_article_read", articleId: data.articles[0].id, read: false });
  assert.equal(result.status, "unverified");
  assert.equal(writes, 1);
});

test("only a final fresh comparison may authorize read-state repair after a write", async () => {
  for (const reason of ["snapshot_unavailable", "snapshot_stale", "verification_failed"]) {
    const data = fixture();
    const [article] = data.articles;
    article.readState = "unread";
    const calls = [];
    let reads = 0;
    const provider = { async get(options) {
      if (++reads !== 3) return adapter(data).get(options);
      if (reason === "snapshot_unavailable") throw new Error("private reader detail");
      if (reason === "snapshot_stale") return { status: { stale: true } };
      return { status: { stale: false }, library: {
        managementTargets: () => ({ article() { throw new Error("private comparison detail"); } })
      } };
    } };
    const manager = new ReederManagement(provider, {
      operations: ["set_article_starred"],
      async execute() { calls.push("star"); article.starred = true; article.readState = "read"; },
      async restoreReadingState() { calls.push("restore"); }
    }, { verificationWaits: [0, 0] });
    const result = await manager.perform({ operation: "set_article_starred", articleId: article.id, starred: true });
    assert.equal(result.status, "unverified");
    assert.equal(result.reason, reason);
    assert.doesNotMatch(result.message, /private/u);
    assert.match(result.message, /before trying again/u);
    assert.deepEqual(calls, ["star"]);
    assert.equal(reads, 3);
  }
});

test("read-state repair declines a changed target or a new duplicate in the latest snapshot", async () => {
  for (const drift of ["url", "feed", "duplicate"]) {
    const data = fixture();
    const [article] = data.articles;
    const calls = [];
    const manager = new ReederManagement(adapter(data), {
      operations: ["set_article_starred"],
      async execute() {
        calls.push("star");
        article.starred = true;
        article.readState = "unread";
        if (drift === "url") article.url += "/changed";
        if (drift === "feed") article.feedId = "other";
        if (drift === "duplicate") data.articles.push({ ...article, id: "duplicate" });
      },
      async restoreReadingState() { calls.push("restore"); }
    }, { verificationWaits: [0] });
    const result = await manager.perform({ operation: "set_article_starred", articleId: article.id, starred: true });
    assert.equal(result.status, "unverified");
    assert.equal(result.reason, "state_mismatch");
    assert.deepEqual(calls, ["star"]);
  }
});

test("read and unread requests send Booleans to the helper and verify snapshot states", async () => {
  const data = fixture();
  const article = data.articles[0];
  const calls = [];
  const controller = new NativeReederController("unused", async request => {
    assert.equal(request.articleId, article.id);
    assert.equal(request.field, "read");
    assert.equal(typeof request.desired, "boolean");
    calls.push(request.desired);
    article.readState = request.desired ? "read" : "unread";
  });
  const manager = new ReederManagement(adapter(data), controller, { verificationWaits: [0] });
  for (const [read, readState] of [[false, "unread"], [true, "read"]]) {
    assert.deepEqual(await manager.perform({ operation: "set_article_read", articleId: article.id, read }), {
      status: "verified", articleId: article.id, readState
    });
  }
  assert.deepEqual(calls, [false, true]);
});

test("Read Later removal addresses the saved copy and preserves the source article", async () => {
  const data = fixture();
  const source = data.articles[0];
  const saved = { ...source, id: "ReadLater/default/key", accountId: "ReadLater/default" };
  data.articles.push(saved);
  const manager = new ReederManagement(adapter(data), {
    operations: ["set_article_read_later"],
    async execute(payload) {
      assert.equal(payload.article.id, saved.id);
      assert.equal(payload.uniqueURL, true);
      assert.equal(payload.isLater, true);
      data.articles = data.articles.filter(article => article.id !== saved.id);
    }
  });
  assert.equal((await manager.perform({ operation: "set_article_read_later", articleId: source.id, readLater: false })).status, "verified");
  assert.deepEqual(data.articles, [source]);
});

test("save returns the confirmed saved ID and is safe to repeat", async () => {
  const data = fixture();
  const source = data.articles[0];
  const saved = { ...source, id: "ReadLater/default/saved", accountId: "ReadLater/default" };
  let writes = 0;
  const manager = new ReederManagement(adapter(data), {
    operations: ["set_article_read_later"],
    async execute() { writes++; data.articles.push(saved); }
  }, { verificationWaits: [0] });
  const input = { operation: "set_article_read_later", articleId: source.id, readLater: true, expected: false };
  const result = { articleId: source.id, readLater: true, savedArticleId: saved.id };
  assert.deepEqual(await manager.perform(input), { status: "verified", ...result });
  assert.deepEqual(await manager.perform(input), { status: "already_set", ...result });
  assert.equal(writes, 1);
});

test("a save is unverified if it creates two saved copies", async () => {
  const data = fixture();
  const source = data.articles[0];
  const manager = new ReederManagement(adapter(data), {
    operations: ["set_article_read_later"],
    async execute() {
      for (const key of ["one", "two"]) data.articles.push({ ...source, id: `ReadLater/default/${key}`, accountId: "ReadLater/default" });
    }
  }, { verificationWaits: [0] });
  const result = await manager.perform({ operation: "set_article_read_later", articleId: source.id, readLater: true });
  assert.equal(result.status, "unverified");
  assert.equal(result.savedArticleId, undefined);
});

test("starring a source article checks its saved copy and tag associations for unintended changes", async () => {
  for (const change of ["saved star", "source tag"]) {
    const data = fixture();
    const source = data.articles[0];
    const saved = { ...source, id: "ReadLater/default/key", accountId: "ReadLater/default" };
    data.articles.push(saved);
    data.tags.push({ id: "example-tag", title: "Example", accountId: source.accountId, articleIds: [source.id] });
    const manager = new ReederManagement(adapter(data), {
      operations: ["set_article_starred"],
      async execute() {
        source.starred = true;
        if (change === "saved star") saved.starred = true;
        else data.tags[0].articleIds = [];
      }
    }, { verificationWaits: [0] });
    const result = await manager.perform({ operation: "set_article_starred", articleId: source.id, starred: true });
    assert.equal(result.status, "unverified", change);
  }
});

test("tag previews resolve a unique saved copy and keep untouched memberships", () => {
  const data = fixture();
  const [source] = data.articles;
  const accountId = "ReadLater/default";
  const saved = { ...source, id: `${accountId}/key`, accountId };
  const preview = input => previewLibraryEdit(new Library(data), input);
  const edit = { operation: "set_article_tags", articleId: source.id, addTagIds: ["new"], removeTagIds: ["previous"] };
  for (const id of ["new", "previous", "untouched"]) {
    data.tags.push({ id, accountId, title: id, articleIds: id === "new" ? [] : [saved.id] });
  }
  assert.throws(() => preview(edit), /Save the article in the tags' Read Later account/u);
  data.articles.push(saved);
  assert.deepEqual(preview(edit), {
    operation: edit.operation, status: "planned", writeAvailable: false,
    articleId: source.id, savedArticleId: saved.id, previousTagIds: ["previous", "untouched"],
    tagIds: ["untouched", "new"], addedTagIds: ["new"], removedTagIds: ["previous"]
  });
  assert.equal(preview({ operation: "merge_tags", tagId: "previous", intoTagId: "untouched" }).resultingArticleCount, 1);
  assert.equal(preview({ operation: "rename_tag", tagId: "untouched", title: "untouched" }).status, "already_set");
  assert.throws(() => preview({ operation: "rename_tag", tagId: "untouched", title: "NEW" }), /already exists/u);
  assert.throws(() => preview({ ...edit, removeTagIds: ["new"] }), /only one list/u);
  data.articles.push({ ...saved, id: `${accountId}/duplicate` });
  assert.throws(() => preview(edit), /Use the saved article ID/u);
  assert.equal(preview({ ...edit, articleId: saved.id }).savedArticleId, saved.id);
});

test("tag previews target feed articles directly and reject mixed account edits", () => {
  const data = fixture();
  const [article] = data.articles;
  data.tags.push(
    { id: "research", accountId: article.accountId, title: "Research", articleIds: [] },
    { id: "saved-tag", accountId: "ReadLater/default", title: "Research", articleIds: [] }
  );
  const preview = input => previewLibraryEdit(new Library(data), input);
  const edit = { operation: "set_article_tags", articleId: article.id, addTagIds: ["research"] };
  assert.equal(preview(edit).savedArticleId, null);
  assert.deepEqual(preview(edit).addedTagIds, ["research"]);
  assert.throws(() => preview({ ...edit, addTagIds: ["research", "saved-tag"] }), /one Reeder account/u);
  assert.equal(preview({ operation: "create_tag", accountId: article.accountId, title: "Notes" }).status, "planned");
  assert.throws(() => preview({ operation: "merge_tags", tagId: "research", intoTagId: "saved-tag" }), /same account/u);
});

test("folder previews reject losing feed placements and duplicate subscriptions", () => {
  const data = fixture();
  const accountId = "feeds/user";
  const folder = { id: "folder", accountId, title: "Research", feedIds: ["feed"] };
  data.feeds.push({ id: "feed", accountId, title: "Example feed", url: "https://example.test/rss" });
  data.folders.push(folder);
  const preview = input => previewLibraryEdit(new Library(data), input);
  assert.throws(() => preview({ operation: "remove_empty_folder", folderId: folder.id }), /Move the feeds/u);
  assert.throws(() => preview({ operation: "create_folder", accountId, title: "RESEARCH" }), /already exists/u);
  assert.equal(preview({ operation: "rename_folder", folderId: folder.id, title: "Notes" }).feedCount, 1);
  assert.deepEqual(preview({ operation: "move_feed", feedId: "feed", folderId: null }).currentFolderIds, [folder.id]);
  assert.equal(preview({ operation: "add_feed", accountId, url: data.feeds[0].url }).status, "already_set");
  data.feeds.push({ ...data.feeds[0], id: "duplicate" });
  assert.throws(() => preview({ operation: "add_feed", accountId, url: data.feeds[0].url }), /multiple subscriptions/u);
});

test("a new subscription verifies only at its exact destination and returns the confirmed feed ID", async () => {
  for (const testCase of [
    { destination: "research", actual: ["research"], verified: true },
    { destination: "research", actual: ["research", "other"], verified: false },
    { destination: undefined, actual: ["other"], verified: false },
    { destination: undefined, actual: [], verified: true }
  ]) {
    const data = fixture();
    const accountId = "feeds/user";
    const feed = { id: "new-feed", accountId, title: "Example feed", url: "https://example.test/news.xml" };
    data.folders = ["research", "other"].map(id => ({ id, accountId, title: id, feedIds: [] }));
    let dispatches = 0;
    const manager = new ReederManagement(adapter(data), {
      operations: ["add_feed"],
      async execute() {
        dispatches++;
        data.feeds.push(feed);
        for (const folder of data.folders) {
          if (testCase.actual.includes(folder.id)) folder.feedIds.push(feed.id);
        }
      }
    }, { verificationWaits: [0] });
    const result = await manager.perform({ operation: "add_feed", accountId, url: feed.url, folderId: testCase.destination });
    assert.equal(dispatches, 1);
    assert.equal(result.status, testCase.verified ? "verified" : "unverified");
    assert.equal(result.feedId, testCase.verified ? feed.id : undefined);
  }
});

test("subscription previews produce single-feed OPML only for an unambiguous destination", () => {
  const data = fixture();
  const accountId = "feeds/user";
  const folder = { id: "research", accountId, title: 'R&D "Notes"', feedIds: [] };
  data.folders.push(folder);
  const url = "https://example.test/rss?topic=notes&lang=en";
  const edit = { operation: "add_feed", accountId, url, folderId: folder.id };
  const preview = input => previewLibraryEdit(new Library(data), input);
  const [article] = previewOPML(preview(edit).opml, [], data.folders).subscriptions;
  assert.equal(article.url, url);
  assert.deepEqual(article.destination, { status: "existing_folder", folderId: folder.id });
  const root = previewOPML(preview({ ...edit, folderId: undefined }).opml, [], data.folders);
  assert.equal(root.subscriptions.length, 1);
  assert.equal(root.subscriptions[0].destination.status, "top_level");
  data.folders.push({ ...folder, id: "duplicate", title: folder.title.toUpperCase() });
  assert.equal(preview(edit).opmlUnavailable, "ambiguous_folder_name");
  assert.equal(preview(edit).opml, undefined);
});

test("writes open and edit unread articles in one helper request with their original read state", async () => {
  const source = { ...fixture().articles[0], readState: "unread" };
  const calls = [];
  const controller = new NativeReederController("unused", async request => { calls.push(request); });
  await controller.execute({
    operation: "set_article_starred", wanted: true, article: source, uniqueURL: true, isLater: false
  });
  assert.deepEqual(calls, [{
    command: "edit_article", articleId: source.id, value: source.url,
    field: "starred", desired: true, originalRead: false, isLater: false
  }]);
});

test("a successful star with changed read state is reported as unverified", async () => {
  const data = fixture();
  data.articles[0].readState = "unread";
  const manager = new ReederManagement(adapter(data), {
    operations: ["set_article_starred"],
    async execute() {
      data.articles[0].starred = true;
      data.articles[0].readState = "read";
      throw new ManagementError("control_failed", "Reeder's original read state could not be restored.");
    }
  }, { verificationWaits: [0] });
  const changed = await manager.perform({ operation: "set_article_starred", articleId: data.articles[0].id, starred: true });
  assert.equal(changed.status, "unverified");
  assert.match(changed.message, /read state could not be restored/u);
});

test("a read edit is unverified when it also changes the star or Read Later state", async () => {
  for (const field of ["starred", "readLater"]) {
    const data = fixture();
    const article = data.articles[0];
    const manager = new ReederManagement(adapter(data), {
      operations: ["set_article_read"],
      async execute() {
        article.readState = "unread";
        article[field] = true;
      }
    }, { verificationWaits: [0] });
    const result = await manager.perform({ operation: "set_article_read", articleId: article.id, read: false });
    assert.equal(result.status, "unverified", field);
  }
});

test("saving or removing a Read Later copy must preserve the source star and read state", async () => {
  for (const readLater of [true, false]) {
    const data = fixture();
    const source = data.articles[0];
    const copy = { ...source, id: "ReadLater/default/copy", accountId: "ReadLater/default" };
    if (!readLater) data.articles.push(copy);
    const manager = new ReederManagement(adapter(data), {
      operations: ["set_article_read_later"],
      async execute() {
        if (readLater) data.articles.push(copy);
        else data.articles.pop();
        source.starred = true;
      }
    }, { verificationWaits: [0] });
    const result = await manager.perform({ operation: "set_article_read_later", articleId: source.id, readLater });
    assert.equal(result.status, "unverified");
  }
});

test("a verification retry restores only the read state without replaying the star", async () => {
  const data = fixture();
  data.articles[0].readState = "unread";
  const calls = [];
  const manager = new ReederManagement(adapter(data), {
    operations: ["set_article_starred"],
    async execute() {
      calls.push("star");
      data.articles[0].starred = true;
      data.articles[0].readState = "unknown";
    },
    async restoreReadingState(command) {
      calls.push("restore");
      assert.equal(command.article.readState, "unread");
      data.articles[0].readState = "unread";
    }
  }, { verificationWaits: [0] });
  const changed = await manager.perform({ operation: "set_article_starred", articleId: data.articles[0].id, starred: true });
  assert.equal(changed.status, "verified");
  assert.deepEqual(calls, ["star", "restore"]);
});

test("failed star after navigation checks for read drift without replaying the star", async () => {
  const data = fixture();
  const article = data.articles[0];
  article.readState = "unread";
  const commands = [];
  const controller = new NativeReederController("unused", async request => {
    commands.push(request.command);
    if (request.command === "edit_article") {
      article.readState = "read";
      throw new ManagementError("control_failed", "Reeder is no longer the active app. No control was pressed.");
    }
    assert.equal(request.command, "reconcile_article_read");
    assert.equal(request.articleId, article.id);
    assert.equal(request.desired, false);
    article.readState = "unread";
  });
  const manager = new ReederManagement(adapter(data), controller, { verificationWaits: [0] });
  const result = await manager.perform({ operation: "set_article_starred", articleId: article.id, starred: true });
  assert.equal(result.status, "unverified");
  assert.equal(article.starred, false);
  assert.equal(article.readState, "unread");
  assert.deepEqual(commands, ["edit_article", "reconcile_article_read"]);
});

test("locked write readiness is reported and a preflight rejection does not trigger recovery", async () => {
  const data = fixture();
  const article = data.articles[0];
  article.readState = "unread";
  let captures = 0;
  const controller = new NativeReederController("unused", async request => {
    if (request.command === "write_readiness") return { state: "screen_locked" };
    assert.equal(request.command, "edit_article");
    throw new ManagementError("not_dispatched", "Unlock the Mac running Reeder.");
  });
  const provider = { async get(options) { captures++; return adapter(data).get(options); } };
  const manager = new ReederManagement(provider, controller, { verificationWaits: [0] });
  assert.equal(await manager.readiness(), "screen_locked");
  await assert.rejects(manager.perform({ operation: "set_article_read", articleId: article.id, read: true }), /Unlock the Mac/u);
  assert.equal(captures, 1);
  assert.equal(article.readState, "unread");
});

test("write readiness reports a quit or hidden app and missing control permission", async () => {
  for (const state of ["reeder_closed", "reeder_hidden", "permission_required"]) {
    const controller = new NativeReederController("unused", async request => {
      assert.deepEqual(request, { command: "write_readiness" });
      return { state };
    });
    assert.equal(await controller.readiness(), state);
  }
});

test("native subscribe requires a verified direct feed in the supported account and placement", async () => {
  const requests = [];
  const url = "https://example.test/feed.xml";
  const controller = new NativeReederController("unused", async request => {
    requests.push(request);
  }, async value => value === url);
  const change = { operation: "add_feed", account: { service: "Feeds", title: "Feeds" }, folder: null, url };
  await assert.rejects(controller.execute({ ...change, folder: { title: "News" } }), /top level/u);
  await assert.rejects(controller.execute({ ...change, url: "https://example.test/" }), /feed directly/u);
  assert.deepEqual(requests, []);
  await controller.execute(change);
  assert.deepEqual(requests, [{ command: "subscribe_feed", value: url }]);
});

test("a duplicate URL read action uses the requested ID after a distinct read reference", async () => {
  const data = fixture();
  const requested = data.articles[0];
  const duplicate = { ...requested, id: "feeds/user/other/key" };
  const reference = { ...requested, id: "feeds/user/item/reference", url: "https://example.test/reference" };
  data.articles = [duplicate, requested, reference];
  const controller = new NativeReederController("unused", async request => {
    assert.equal(request.articleId, requested.id);
    assert.equal(request.value, requested.url);
    assert.equal(request.desired, false);
    assert.deepEqual(request.navigationReference, { id: reference.id, url: reference.url });
    requested.readState = "unread";
  });
  const manager = new ReederManagement(adapter(data), controller, { verificationWaits: [0] });
  const result = await manager.perform({ operation: "set_article_read", articleId: requested.id, read: false });
  assert.equal(result.status, "verified");
  assert.equal(duplicate.readState, "read");
  assert.equal(reference.readState, "read");
});

test("a shared URL without a navigation reference blocks a read action", async () => {
  const controller = new NativeReederController("unused", async () => assert.fail("The app must not be opened."));
  await assert.rejects(controller.execute({
    operation: "set_article_read", wanted: true, article: fixture().articles[0], uniqueURL: false, isLater: false
  }), /exact article ID/u);
});

test("a navigation reference does not relax the duplicate URL guard for starring", async () => {
  const controller = new NativeReederController("unused", async () => assert.fail("The app must not be opened."));
  const article = fixture().articles[0];
  await assert.rejects(controller.execute({
    operation: "set_article_starred", wanted: true, article, uniqueURL: false, isLater: false,
    navigationReference: { id: "feeds/user/item/reference", url: "https://example.test/reference" }
  }), /unique article/u);
});
