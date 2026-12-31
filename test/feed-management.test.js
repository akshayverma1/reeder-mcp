import assert from "node:assert/strict";
import { test } from "node:test";
import { Library } from "../src/library.js";
import { previewLibraryEdit, ReederManagement } from "../src/management.js";
import { NativeReederController } from "../src/native-control.js";
import { importOPML, subscribeWebsite } from "../src/subscriptions.js";
import { renderOPML } from "../src/opml.js";

const accountId = "Feeds/example";
const makeFeed = id => ({ id, accountId, title: "Source " + id, url: "https://" + id + ".test/rss", siteURL: "https://www." + id + ".test/" });
function fixture() {
  return {
    accounts: [{ id: accountId, title: "Feeds", service: "Feeds" }],
    feeds: [makeFeed("a"), makeFeed("b"), makeFeed("c")],
    folders: [{ id: "old", accountId, title: "Old", feedIds: ["a"] },
      { id: "other", accountId, title: "Other", feedIds: ["b"] }],
    tags: [],
    articles: [{ id: "retained", accountId, feedId: "a", pageTitle: "One", url: "https://a.test/item",
      author: "", summary: "", publishedAt: 1000, starredAt: null, readState: "unread", starred: false,
      fullHtml: "", fullText: "", html: "", body: "" }]
  };
}

function harness(data, mutate, { sidebar = true, stale = false, preflight = true } = {}) {
  const provider = { async get(options) {
    assert.equal(options.fresh, true);
    return { library: new Library(data), status: { stale } };
  } };
  const requests = [];
  const controller = new NativeReederController("test", async input => {
    if (input.command === "write_capabilities") return { sidebar };
    requests.push(input);
    await mutate?.(input, requests.length);
  }, async () => preflight);
  const manager = new ReederManagement(provider, controller, { verificationWaits: [0] });
  const preview = edit => previewLibraryEdit(new Library(data), edit, manager);
  return { manager, provider, requests, preview };
}

function subscribe(data, request) {
  const { value: url, subscriptionFolder } = request;
  const id = new URL(url).hostname.split(".")[0];
  const feed = { ...makeFeed(id), url };
  data.feeds.push(feed);
  if (subscriptionFolder) {
    const { name, count } = subscriptionFolder;
    assert.equal(data.folders.length, count);
    let folder = data.folders.find(item => item.title === name);
    if (!folder) {
      folder = { id: "folder-" + name, accountId, title: name, feedIds: [] };
      data.folders.push(folder);
    }
    folder.feedIds.push(id);
  }
}

test("folder subscriptions resolve exact names from fresh IDs, verify both IDs and preserve prior members", async () => {
  const data = fixture();
  const { manager, requests, preview } = harness(data, request => subscribe(data, request));
  const create = { operation: "create_folder", accountId, title: "Design", url: "https://new.test/rss" };
  assert.equal(preview(create).writeAvailable, true);
  const result = await manager.perform(create);
  assert.equal(result.status, "verified");
  assert.equal(result.folderId, "folder-Design");
  assert.equal(result.feedId, "new");
  assert.equal((await manager.perform(create)).status, "already_set");
  const add = { operation: "add_feed", accountId, url: "https://extra.test/rss", folderId: result.folderId };
  assert.equal((await manager.perform(add)).status, "verified");
  assert.deepEqual(data.folders[2].feedIds, ["new", "extra"]);
  assert.deepEqual(requests, [
    { command: "subscribe_in_folder", value: create.url, subscriptionFolder: { name: create.title, count: 2 } },
    { command: "subscribe_in_folder", value: add.url, subscriptionFolder: { name: create.title, count: 3 } }
  ]);
  await assert.rejects(manager.perform({ ...add, newFolderTitle: "Other" }), /Choose an existing/u);
  await assert.rejects(manager.perform({ ...create, feedId: "a" }), /one first feed/u);
  await assert.rejects(manager.perform({ ...create, title: "DESIGN" }), /already exists/u);
  assert.equal(requests.length, 2);
});

test("subscription writes fail verification on collateral edits, including unrelated read-state or folder drift", async () => {
  for (const change of [
    data => { data.articles[0].readState = "read"; },
    data => { data.feeds[0].title = "Drift"; },
    data => { data.folders[1].feedIds = []; },
    data => { data.folders[0].feedIds.push("new"); },
    data => { data.folders[1].title = "Changed"; },
    data => { data.feeds.push(makeFeed("surprise")); }
  ]) {
    const data = fixture();
    const { manager, requests } = harness(data, request => { subscribe(data, request); change(data); });
    const result = await manager.perform({ operation: "add_feed", accountId, url: "https://new.test/rss" });
    assert.equal(result.status, "unverified");
    assert.equal(requests.length, 1);
  }
});

test("moving computes exact toggles, handles disappearance of the last member, and rechecks folder IDs", async () => {
  const data = fixture();
  const { manager, requests, preview } = harness(data, ({ sidebar }) => {
    assert.equal(sidebar.action, "move_feed");
    const [source, target] = data.folders;
    assert.equal(sidebar.title, "Source a");
    assert.equal(sidebar.site, "a.test");
    assert.deepEqual(sidebar.toggle, [source.title]);
    assert.equal(sidebar.assign, target.title);
    assert.equal(sidebar.parent, source.title);
    target.feedIds.push("a");
    data.folders.shift();
  });
  const edit = { operation: "move_feed", feedId: "a", folderId: "other" };
  assert.deepEqual(preview(edit).emptiedFolderIds, ["old"]);
  assert.equal((await manager.perform(edit)).status, "verified");
  assert.equal((await manager.perform(edit)).status, "already_set");
  await assert.rejects(manager.perform({ ...edit, folderId: undefined }), /destination/u);
  await assert.rejects(manager.perform({ ...edit, folderId: null, newFolderTitle: "New" }), /Choose/u);
  assert.equal(requests.length, 1);
});

test("folder creation can move a verified existing subscription, including from a multi-folder account", async () => {
  const data = fixture();
  data.folders[1].feedIds.push("a");
  const { manager } = harness(data, ({ sidebar }) => {
    assert.deepEqual(sidebar.toggle, ["Old", "Other"]);
    data.folders = [{ ...data.folders[1], feedIds: ["b"] }, { id: "new", title: sidebar.assign, accountId, feedIds: ["a"] }];
  });
  const result = await manager.perform({ operation: "create_folder", accountId, title: "New", feedId: "a" });
  assert.equal(result.status, "verified");
  assert.equal(result.folderId, "new");
  assert.deepEqual(result.emptiedFolderIds, ["old"]);
});

test("renaming accepts a new folder ID only with original membership and deletion must keep all feeds", async () => {
  for (const loseFeed of [true, false]) {
    const data = fixture();
    const { manager } = harness(data, ({ sidebar }) => {
      assert.equal(sidebar.memberCount, 1);
      if (sidebar.action === "rename_folder") Object.assign(data.folders[0], { id: "changed", title: sidebar.assign });
      if (sidebar.action === "delete_folder") {
        data.folders.shift();
        if (loseFeed) data.feeds.shift();
      }
    });
    const renamed = await manager.perform({ operation: "rename_folder", folderId: "old", title: "Changed" });
    assert.equal(renamed.status, "verified");
    assert.equal(renamed.resultingFolderId, "changed");
    await assert.rejects(manager.perform({ operation: "delete_folder", folderId: "changed" }), /confirmation/u);
    const deleted = await manager.perform({ operation: "delete_folder", folderId: "changed", confirm: true });
    assert.equal(deleted.status, loseFeed ? "unverified" : "verified");
  }
});

test("unsubscribing requires unique website identity and matching URL even if the submitted ID exists", async () => {
  const data = fixture();
  const { manager, requests, preview } = harness(data, ({ sidebar }) => {
    assert.equal(sidebar.action, "remove_feed");
    assert.equal(sidebar.site, "a.test");
    data.feeds.shift();
    data.folders.shift();
    data.articles = [];
  });
  const edit = { operation: "remove_feed", feedId: "a", confirmUrl: data.feeds[0].url, confirm: true };
  await assert.rejects(manager.perform({ ...edit, confirm: false }), /confirmation/u);
  await assert.rejects(manager.perform({ ...edit, confirmUrl: undefined }), /exact current/u);
  await assert.rejects(manager.perform({ ...edit, confirmUrl: data.feeds[1].url }), /confirmed URL/u);
  data.feeds.push({ ...makeFeed("duplicate"), siteURL: "https://a.test/another" });
  assert.match(preview(edit).writeUnavailableReason, /uniquely identify/u);
  await assert.rejects(manager.perform(edit), /uniquely identify/u);
  data.feeds.pop();
  assert.equal((await manager.perform(edit)).status, "verified");
  assert.equal((await manager.perform(edit)).status, "already_set");
  assert.equal(requests.length, 1);
});

test("sidebar permission failure leaves the UI untouched and other management available", async () => {
  const data = fixture();
  const { manager, preview, requests } = harness(data, request => subscribe(data, request), { sidebar: false });
  const edit = { operation: "move_feed", feedId: "a", folderId: null };
  assert.match(preview(edit).writeUnavailableReason, /could not verify access/u);
  assert.equal((await manager.capabilities()).sidebar, "event_access_required");
  assert.equal(preview(edit).writeAvailable, false);
  assert.match(preview(edit).writeUnavailableReason, /macOS access/u);
  const noChange = preview({ ...edit, folderId: "old" });
  assert.equal(noChange.status, "already_set");
  assert.equal(noChange.writeUnavailableReason, undefined);
  await assert.rejects(manager.perform(edit), /macOS access/u);
  assert.equal(requests.length, 0);
  assert.equal((await manager.perform({ operation: "add_feed", accountId, url: "https://new.test/feed", folderId: "old" })).status, "verified");
});

test("website subscribe only chooses one verified destination and rejects uncertain alternatives", async () => {
  const data = fixture();
  const { provider, manager, requests } = harness(data, request => subscribe(data, request));
  const input = { websiteUrl: "https://news.test/", accountId };
  const feed = { url: "https://news.test/alias", finalUrl: "https://news.test/rss", state: "reachable_feed" };
  const run = details => subscribeWebsite(provider, manager, input, async () => ({ state: "checked", candidates: [feed], ...details }));
  await assert.rejects(run({ ignoredLinks: 1 }), /one verified feed/u);
  await assert.rejects(run({ omittedCandidates: 2 }), /one verified feed/u);
  await assert.rejects(run({ candidates: [feed, { ...feed, finalUrl: "https://news.test/other" }] }), /one verified feed/u);
  await assert.rejects(run({ candidates: [feed, { state: "unavailable" }] }), /one verified feed/u);
  assert.equal(requests.length, 0);
  assert.equal((await run({})).status, "verified");
  assert.equal((await run({})).status, "already_set");
  data.feeds.at(-1).url = feed.url;
  assert.equal((await run({})).status, "already_set");
  assert.equal(requests.length, 1);
});

test("OPML import journals stable inputs, reuses exact folders, skips duplicates and never moves existing feeds", async () => {
  const data = fixture();
  const { provider, manager, requests } = harness(data, request => subscribe(data, request));
  const input = { accountId, requestId: "import-1", opml: renderOPML({ groups: [
    { title: "Imports", feeds: [makeFeed("a"), makeFeed("d"), makeFeed("d"), makeFeed("e")] }
  ] }) };
  const batch = await importOPML(provider, manager, input);
  assert.equal(batch.repeatedEntries, 1);
  assert.equal(batch.total, 3);
  await manager.perform({ operation: "add_feed", accountId, url: makeFeed("e").url });
  const result = manager.batchStatus(batch.id);
  assert.equal(result.state, "finished");
  assert.deepEqual(result.results.map(item => item.status), ["already_set", "verified", "verified"]);
  assert.equal(result.results[0].skippedExisting, true);
  assert.deepEqual(data.folders.map(f => f.feedIds), [["a"], ["b"], ["d", "e"]]);
  assert.equal((await importOPML(provider, manager, input)).id, batch.id);
  assert.equal(requests.length, 2);
});

test("invalid OPML, conflicting placements and stale data are rejected before opening Reeder", async () => {
  const { provider, manager, requests } = harness(fixture());
  const run = opml => importOPML(provider, manager, { accountId, requestId: "import-1", opml });
  await assert.rejects(run('<opml><body><outline xmlUrl="bad"/></body></opml>'), /invalid URLs/u);
  await assert.rejects(run('<opml><body><outline xmlUrl="http://example.test"/></body></opml>'), /HTTPS/u);
  await assert.rejects(run('<opml><body><outline text="A"><outline text="B"><outline xmlUrl="https://a.test/feed"/></outline></outline></body></opml>'), /single level/u);
  await assert.rejects(run(renderOPML({ groups: [{ title: "New", feeds: [makeFeed("d")] }], feeds: [makeFeed("d")] })), /different folders/u);
  const stale = harness(fixture(), null, { stale: true });
  await assert.rejects(importOPML(stale.provider, stale.manager, { accountId, requestId: "import-1", opml: "<opml/>" }), /fresh/u);
  assert.equal(requests.length, 0);
});

test("an invalid document or ambiguous OPML folder rejects the entire import before dispatch", async () => {
  const data = fixture();
  const { provider, manager, requests } = harness(data);
  const first = '<outline xmlUrl="https://first.test/rss"/>';
  const second = '<outline xmlUrl="https://second.test/rss"/>';
  const run = (body, tail = "</body></opml>") => importOPML(provider, manager,
    { accountId, requestId: "import-safe", opml: "<opml><body>" + first + body + tail });
  await assert.rejects(run(second, "</opml>"), /Malformed/u);
  await assert.rejects(run(second, ""), /Malformed/u);
  await assert.rejects(run(second, "</body><body/></opml>"), /one body/u);
  await assert.rejects(run('<outline xmlUrl="https://a.test" xmlUrl="https://b.test"/>'), /Malformed/u);
  await assert.rejects(run('<outline xmlUrl="https://127.0.0.1/feed"/>'), /public HTTPS/u);
  await assert.rejects(run('<outline xmlUrl="https://second.test/rss#frag"/>'), /invalid URLs/u);
  await assert.rejects(run(`<outline>${second}</outline>`), /named folder/u);
  await assert.rejects(run(`<outline xmlUrl="https://a.test">${second}</outline>`), /cannot contain/u);
  await assert.rejects(run(`<outline text="OLD">${second}</outline>`), /ambiguous/u);
  await assert.rejects(run(`<outline text="New">${second}</outline><outline text="NEW">${first}</outline>`), /ambiguous/u);
  await assert.rejects(run('<outline text="&unrecognized;" xmlUrl="https://a.test"/>'), /Malformed/u);
  assert.equal(requests.length, 0);
});
