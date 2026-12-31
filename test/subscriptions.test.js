import assert from "node:assert/strict";
import { test } from "node:test";
import { Library } from "../src/library.js";
import { previewLibraryEdit } from "../src/management.js";
import { previewAccountOPML, previewSubscriptionCleanup, previewWebsiteSubscription } from "../src/subscriptions.js";

function fixture() {
  const feed = { accountId: "account", title: "Example news", url: "https://example.test/news.xml" };
  const article = { accountId: "account", feedId: "keeper", pageTitle: "Example article", author: "", summary: "",
    publishedAt: 1, starredAt: null, readState: "unread", starred: false, fullHtml: "", fullText: "", html: "", body: "" };
  return new Library({
    accounts: ["account", "other-account", "ReadLater/default"].map(id => ({ id, title: id, service: null })),
    feeds: [{ ...feed, id: "keeper" }, { ...feed, id: "duplicate" },
      { ...feed, id: "different", url: "https://example.test/other.xml" }, { ...feed, id: "elsewhere", accountId: "other-account" }],
    folders: [{ id: "old", accountId: "account", title: "Old", feedIds: ["keeper", "duplicate"] },
      { id: "existing", accountId: "account", title: "Existing", feedIds: [] }],
    tags: [],
    articles: [
      { ...article, id: "source", url: "https://example.test/item", starred: true },
      { ...article, id: "saved", feedId: null, accountId: "ReadLater/default", url: "https://example.test/item" },
      { ...article, id: "flag-only", url: "https://example.test/flag-only", readState: "read", readLater: true },
      { ...article, id: "other", feedId: "duplicate", url: "https://example.test/other", starred: true }
    ]
  });
}

test("unsubscribe impact counts retained articles, distinguishes URL-matched copies from save flags, and names folders", () => {
  const result = previewLibraryEdit(fixture(), { operation: "remove_feed", feedId: "keeper" });
  assert.equal(result.status, "planned");
  assert.equal(result.writeAvailable, false);
  assert.deepEqual(result.impact.retained, {
    articles: 2, unread: 1, read: 1, starred: 1, unknownReadState: 0, withSavedCopy: 1, flaggedWithoutSavedCopy: 1
  });
  assert.deepEqual(result.impact.folders, [{ id: "old", title: "Old" }]);
  assert.deepEqual(result.impact.highlights.map(({ id, savedArticleId }) => [id, savedArticleId]),
    [["flag-only", null], ["source", "saved"]]);
  assert.equal(result.impact.retentionAfterUnsubscribe, "unknown");
});

test("cleanup projects ordered folder creation, moves, safe duplicate removal and empty-folder deletion", () => {
  const library = fixture();
  const result = previewSubscriptionCleanup(library, { accountId: "account", edits: [
    { operation: "create_folder", title: "Reading", folderRef: "reading" },
    { operation: "move_feed", feedId: "keeper", folderRef: "reading" },
    { operation: "remove_feed", feedId: "duplicate", keepFeedId: "keeper" },
    { operation: "remove_empty_folder", folderId: "old" },
    { operation: "rename_folder", folderId: "existing", title: "Renamed" }
  ] });
  assert.equal(result.state, "preview");
  assert.ok(result.results.every(step => step.status === "planned" && step.writeAvailable === false));
  assert.equal(result.results[2].impact.retained.starred, 1);
  assert.equal(result.results[2].keepFeedId, "keeper");
  assert.deepEqual(result.layout.folders, [
    { id: "existing", title: "Renamed", feedIds: [] },
    { id: "preview-folder:1", title: "Reading", feedIds: ["keeper"], previewOnly: true }
  ]);
  assert.deepEqual(result.layout.topLevelFeedIds, ["different"]);
  assert.deepEqual(library.listFeeds("account").folders[0].feedIds, ["keeper", "duplicate"]);
  assert.equal(library.listFeeds("account").feeds.length, 3);
});

test("cleanup skips rejected edits and keeps the selected duplicate in the layout", () => {
  const result = previewSubscriptionCleanup(fixture(), { accountId: "account", edits: [
    { operation: "remove_empty_folder", folderId: "old" },
    { operation: "move_feed", feedId: "elsewhere", folderId: null },
    { operation: "remove_feed", feedId: "different", keepFeedId: "keeper" },
    { operation: "remove_feed", feedId: "duplicate", keepFeedId: "keeper" },
    { operation: "remove_feed", feedId: "keeper" },
    { operation: "move_feed", feedId: "keeper", folderId: null },
    { operation: "remove_empty_folder", folderId: "old" }
  ] });
  assert.equal(result.state, "has_rejections");
  assert.deepEqual(result.results.map(result => result.code ?? result.status),
    ["folder_not_empty", "wrong_account", "different_feeds", "planned", "conflicting_edit", "planned", "planned"]);
  assert.deepEqual(result.layout.topLevelFeedIds, ["keeper", "different"]);
});

test("website subscription preview matches both aliases and canonical feeds and leaves ambiguous choices open", async () => {
  const library = fixture();
  const input = { websiteUrl: "https://example.test", accountId: "account", folderId: "old" };
  const feed = (url, finalUrl = url) => ({ url, finalUrl, state: "reachable_feed", format: "rss" });
  const discover = candidates => async () => ({ state: "checked", candidates, omittedCandidates: 0 });
  const alias = feed("https://example.test/alias.xml", "https://example.test/news.xml");
  const fresh = feed("https://example.test/new.xml");
  const preview = await previewWebsiteSubscription(library, input, discover([alias, fresh, feed("https://feed-alias.example.test/new", fresh.finalUrl)]));
  assert.deepEqual(preview.candidates[0].subscription, { status: "already_subscribed", existingFeedIds: ["keeper", "duplicate"] });
  assert.equal(preview.candidates[1].subscription.folderId, "old");
  assert.equal(preview.suggestedFeedUrl, fresh.finalUrl);
  const multiple = await previewWebsiteSubscription(library, input, discover([fresh, feed("https://example.test/second.xml")]));
  assert.equal(multiple.suggestedFeedUrl, null);
  await assert.rejects(previewWebsiteSubscription(library, { ...input, folderId: "wrong" },
    () => assert.fail("Invalid destination must fail before any network request")), /existing folder/u);
});

test("OPML preview identifies exact folder targets and preserves first occurrence in document order", () => {
  const library = fixture();
  const opml = `<opml><body>
    <outline text="Old"><outline text="First" xmlUrl="https://example.test/new.xml"/></outline>
    <outline text="Duplicate" xmlUrl="https://example.test/new.xml"/>
    <outline text="EXISTING"><outline xmlUrl="https://example.test/collision.xml"/></outline>
    <outline text="New folder"><outline xmlUrl="https://example.test/else.xml"/></outline>
    <outline text="Outer"><outline text="Inner"><outline xmlUrl="https://example.test/nested.xml"/></outline></outline>
  </body></opml>`;
  const preview = previewAccountOPML(library, { accountId: "account", opml });
  assert.deepEqual(preview.subscriptions.map(({ state, destination }) => ({ state, destination })), [
    { state: "new", destination: { status: "existing_folder", folderId: "old" } },
    { state: "duplicate_in_opml", destination: { status: "top_level" } },
    { state: "new", destination: { status: "name_collision", folderId: "existing" } },
    { state: "new", destination: { status: "new_folder" } },
    { state: "new", destination: { status: "nested_path" } }
  ]);
  assert.throws(() => previewAccountOPML(library, { accountId: "ReadLater/default", opml }), /subscriptions account/u);
});
