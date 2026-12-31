import assert from "node:assert/strict";
import { test } from "node:test";
import { Library } from "../src/library.js";
import { ManagementError, ReederManagement, previewLibraryEdit } from "../src/management.js";
import { NativeReederController } from "../src/native-control.js";

const feeds = "Feeds/test";
const later = "ReadLater/test";
const article = (id, accountId = feeds, key = id) => ({
  id, accountId, feedId: null, pageTitle: "Example", url: "https://example.test/" + key,
  author: "", summary: "", publishedAt: 1, starredAt: null, readState: "unread", starred: false,
  fullHtml: "", fullText: "", html: "", body: ""
});

function fixture() {
  return {
    accounts: [{ id: feeds, title: "Feeds", service: "Feeds" }, { id: later, title: "Read Later", service: "Read Later" }],
    feeds: [], folders: [],
    articles: [article("a"), article("b"), article("c"), article("saved", later, "a")],
    tags: [
      { id: "old", accountId: feeds, title: "Old", articleIds: ["a", "b"] },
      { id: "keep", accountId: feeds, title: "Keep", articleIds: ["a", "c"] },
      { id: "notes", accountId: later, title: "Notes", articleIds: ["saved"] }
    ]
  };
}

function harness(data, { before, after, onRead } = {}) {
  let captures = 0;
  const calls = [];
  const controller = new NativeReederController("test", async request => {
    calls.push(request);
    before?.(request);
    assert.equal(request.field, "tags");
    assert.equal(request.command, "edit_article");
    const target = data.articles.find(a => a.id === request.articleId);
    assert.equal(request.originalRead, target.readState === "read");
    const catalog = data.tags.filter(t => t.accountId === target.accountId);
    assert.deepEqual(request.tagEdit.catalog, catalog.map(t => t.title));
    for (const title of request.tagEdit.toggle) {
      const tag = catalog.find(t => t.title === title);
      if (tag.articleIds.includes(target.id)) tag.articleIds = tag.articleIds.filter(id => id !== target.id);
      else tag.articleIds.push(target.id);
    }
    const title = request.tagEdit.assign;
    if (title) {
      let tag = catalog.find(t => t.title === title);
      if (!tag) {
        tag = { id: "new-" + title, accountId: target.accountId, title, articleIds: [] };
        data.tags.push(tag);
      }
      if (!tag.articleIds.includes(target.id)) tag.articleIds.push(target.id);
    }
    data.tags = data.tags.filter(tag => tag.articleIds.length);
    after?.(request, calls.length);
  });
  const manager = new ReederManagement({
    async get(options) {
      assert.equal(options.fresh, true);
      onRead?.(++captures);
      return { library: new Library(data), status: { stale: false } };
    }
  }, controller, { verificationWaits: [0] });
  return { calls, manager, preview: input => previewLibraryEdit(new Library(data), input, manager) };
}

test("creating and tagging a saved copy resolves the ID, preserves its source and is idempotent", async () => {
  const data = fixture();
  const { calls, manager, preview } = harness(data);
  const create = { operation: "create_tag", title: "Research", accountId: later };
  assert.equal(preview(create).writeAvailable, false);
  assert.match(preview(create).writeUnavailableReason, /first article/u);
  await assert.rejects(manager.perform(create), /first article/u);
  const request = { ...create, articleId: "a" };
  assert.equal(preview(request).writeAvailable, true);
  const changed = await manager.perform(request);
  assert.equal(changed.status, "verified");
  assert.equal(changed.savedArticleId, "saved");
  assert.equal(changed.tagId, "new-Research");
  assert.equal((await manager.perform(request)).status, "already_set");
  assert.equal(calls.length, 1);
  assert.equal(calls[0].isLater, true);
  assert.deepEqual(new Library(data).article("a").tagIds, ["old", "keep"]);
  const remove = await manager.perform({ operation: "set_article_tags", articleId: "a", removeTagIds: [changed.tagId] });
  assert.equal(remove.status, "verified");
  assert.deepEqual(remove.tagIds, ["notes"]);
  assert.equal(data.tags.length, 3);
});

test("a single save adds multiple tags, removes only current members and avoids re-toggling on retry", async () => {
  const data = fixture();
  data.tags.push({ id: "other", accountId: feeds, title: "Other", articleIds: ["a"] });
  const { manager, calls } = harness(data);
  const edit = { operation: "set_article_tags", articleId: "b", addTagIds: ["keep", "other"], removeTagIds: ["old"] };
  assert.equal((await manager.perform(edit)).status, "verified");
  assert.deepEqual(calls[0].tagEdit.toggle, ["Old", "Keep", "Other"]);
  assert.equal(calls[0].tagEdit.assign, undefined);
  assert.equal((await manager.perform(edit)).status, "already_set");
  assert.equal(calls.length, 1);
});

test("renaming and merging transfer every member across name-derived IDs and preserve overlaps", async () => {
  const data = fixture();
  const { manager, calls } = harness(data);
  const rename = await manager.perform({ operation: "rename_tag", tagId: "old", title: "New" });
  assert.equal(rename.status, "verified");
  assert.equal(rename.resultingTagId, "new-New");
  assert.equal(calls.length, 2);
  assert.equal(calls[0].tagEdit.assign, "New");
  assert.equal(calls[1].tagEdit.assign, undefined);
  assert.deepEqual(calls[1].tagEdit.toggle, ["Old", "New"]);
  assert.deepEqual(data.tags.find(t => t.id === rename.resultingTagId).articleIds, ["a", "b"]);
  const merge = await manager.perform({ operation: "merge_tags", tagId: rename.resultingTagId, intoTagId: "keep" });
  assert.equal(merge.status, "verified");
  assert.equal(merge.resultingArticleCount, 3);
  assert.deepEqual(data.tags.find(t => t.id === "keep").articleIds.sort(), ["a", "b", "c"]);
  assert.equal((await manager.perform({ operation: "delete_tag", tagId: "keep" })).status, "verified");
  assert.deepEqual(data.tags.map(t => t.id), ["notes"]);
  assert.equal(data.articles.length, 4);
  assert.ok(data.articles.every(a => a.readState === "unread"));
});

test("all members are validated before a grouped tag edit opens Reeder", async () => {
  for (const mismatch of ["duplicate", "unknown", "ambiguous_order", "missing"]) {
    const data = fixture();
    if (mismatch === "duplicate") data.articles.push(article("dupe", feeds, "b"));
    if (mismatch === "unknown") data.articles[1].readState = "unknown";
    if (mismatch === "missing") data.articles.splice(1, 1);
    if (mismatch === "ambiguous_order") {
      data.tags[0].title = "Topic 2";
      data.tags[1].title = "Topic 10";
    }
    const { calls, manager, preview } = harness(data);
    const edit = { operation: "delete_tag", tagId: "old" };
    if (mismatch !== "missing") assert.match(preview(edit).writeUnavailableReason, /Tag editing/u, mismatch);
    await assert.rejects(manager.perform(edit), ManagementError);
    assert.equal(calls.length, 0, mismatch);
  }
});

test("a concurrent tag membership change stops a group before the next write", async () => {
  const data = fixture();
  const { calls, manager } = harness(data, { onRead(n) {
    if (n === 3) data.tags[0].articleIds.push("c");
  } });
  const result = await manager.perform({ operation: "delete_tag", tagId: "old" });
  assert.equal(result.status, "unverified");
  assert.equal(result.completed, 1);
  assert.match(result.message, /changed/u);
  assert.equal(calls.length, 1);
});

test("an unknown tag dispatch is never replayed, and a verified dispatch can still succeed after a timeout", async () => {
  for (const applied of [true, false]) {
    const data = fixture();
    const timeout = () => { throw new ManagementError("control_timeout", "Timed out."); };
    const { calls, manager } = harness(data, applied ? { after: timeout } : { before: timeout });
    const result = await manager.perform({ operation: "set_article_tags", articleId: "a", removeTagIds: ["old"] });
    assert.equal(result.status, applied ? "verified" : "unverified");
    assert.equal(calls.length, 1);
  }
});

test("tag verification rejects unrelated membership, source state and star changes", async () => {
  for (const field of ["association", "star", "peer"]) {
    const data = fixture();
    const { manager } = harness(data, { after() {
      if (field === "association") data.tags.find(t => t.id === "keep").articleIds.push("b");
      if (field === "star") data.articles[0].starred = true;
      if (field === "peer") data.articles[3].readState = "read";
    } });
    const result = await manager.perform({ operation: "set_article_tags", articleId: "a", removeTagIds: ["old"] });
    assert.equal(result.status, "unverified", field);
  }
});
