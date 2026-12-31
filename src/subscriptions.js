import { isReadLaterAccount } from "./library.js";
import { ManagementError, normalizeFeedURL, previewTargetEdit } from "./management.js";
import { discoverFeeds, isPublicFeedCandidate } from "./publisher.js";
import { validTitle } from "./edit-guards.js";
import { previewOPML } from "./opml.js";

function subscriptionAccount(targets, accountId) {
  if (!targets.account(accountId)) throw new ManagementError("missing_target", "The account was not found in Reeder's latest snapshot.");
  if (isReadLaterAccount(accountId)) throw new ManagementError("wrong_account", "Choose a subscriptions account.");
}

export function previewAccountOPML(library, { accountId, opml }) {
  subscriptionAccount(library.managementTargets(), accountId);
  const { feeds, folders } = library.listFeeds(accountId);
  return previewOPML(opml, feeds, folders);
}

export async function previewWebsiteSubscription(library, { websiteUrl, accountId, folderId }, discover = discoverFeeds) {
  const targets = library.managementTargets();
  subscriptionAccount(targets, accountId);
  if (folderId && targets.folder(folderId)?.accountId !== accountId) {
    throw new ManagementError("invalid_folder", "Choose an existing folder in the subscriptions account.");
  }
  const discovery = await discover(websiteUrl);
  const feeds = targets.feeds().filter(feed => feed.accountId === accountId);
  const choices = new Map();
  for (const candidate of discovery.candidates) {
    if (candidate.state !== "reachable_feed") continue;
    const choice = choices.get(candidate.finalUrl) ?? [];
    choice.push(candidate.url);
    choices.set(candidate.finalUrl, choice);
  }
  const candidates = discovery.candidates.map(candidate => {
    if (candidate.state !== "reachable_feed") return candidate;
    const urls = new Set([candidate.finalUrl, ...choices.get(candidate.finalUrl)].map(normalizeFeedURL));
    const existingFeedIds = feeds.filter(feed => urls.has(normalizeFeedURL(feed.url))).map(feed => feed.id);
    if (existingFeedIds.length) return { ...candidate, subscription: { status: "already_subscribed", existingFeedIds } };
    const subscription = previewTargetEdit(targets, { operation: "add_feed", accountId, folderId, url: candidate.finalUrl });
    return { ...candidate, subscription };
  });
  const options = new Set(candidates.filter(candidate => candidate.subscription?.status === "planned")
    .map(candidate => candidate.finalUrl));
  const incomplete = discovery.omittedCandidates || candidates.some(candidate => candidate.state === "unavailable" || candidate.state === "http_error");
  return { ...discovery, candidates, accountId, folderId: folderId ?? null,
    suggestedFeedUrl: options.size === 1 && !incomplete ? [...options][0] : null };
}

function scopedTarget(find, original, id, accountId, label, mayBeRemoved = false) {
  const record = find(id);
  const known = record ?? original(id);
  if (known && known.accountId !== accountId) throw new ManagementError("wrong_account", `${label} belongs to a different account.`);
  if (!record && !(known && mayBeRemoved)) throw new ManagementError("missing_target", `${label} was not found in this preview.`);
  return known;
}

export function previewSubscriptionCleanup(library, { accountId, edits }) {
  const original = library.managementTargets();
  subscriptionAccount(original, accountId);
  const feeds = new Map(original.feeds().filter(feed => feed.accountId === accountId).map(feed => [feed.id, feed]));
  const folders = new Map(original.folders().filter(folder => folder.accountId === accountId).map(folder => [folder.id, folder]));
  const refs = new Map();
  const retainedDuplicates = new Set();
  const targets = {
    account: original.account,
    feed: id => feeds.get(id) ?? null,
    folder: id => folders.get(id) ?? null,
    feeds: () => [...feeds.values()],
    folders: () => [...folders.values()]
  };

  function setPlacement(feedId, folderId) {
    for (const [id, folder] of folders) {
      const ids = folder.feedIds.filter(member => member !== feedId);
      if (id === folderId) ids.push(feedId);
      if (id === folderId || ids.length !== folder.feedIds.length) folders.set(id, { ...folder, feedIds: ids });
    }
  }

  function previewEdit(edit, index) {
    const { operation, feedId, keepFeedId, folderRef } = edit;
    let { folderId } = edit;
    if (feedId) scopedTarget(targets.feed, original.feed, feedId, accountId, "Feed", operation === "remove_feed");
    if (operation === "move_feed") {
      if ((folderId === undefined) === (folderRef === undefined)) {
        throw new ManagementError("invalid_destination", "Specify either folderId or folderRef. Use a null folderId for the top level.");
      }
      if (folderRef) {
        folderId = refs.get(folderRef);
        if (!folderId) throw new ManagementError("missing_target", "That folderRef must be defined by an earlier folder creation.");
      }
    }
    if (folderId) scopedTarget(targets.folder, original.folder, folderId, accountId, "Folder", operation === "remove_empty_folder");
    if (operation === "create_folder" && folderRef && refs.has(folderRef)) {
      throw new ManagementError("duplicate_reference", "Each folderRef may be defined only once in a preview.");
    }
    if (operation === "remove_feed" && retainedDuplicates.has(feedId)) {
      throw new ManagementError("conflicting_edit", "An earlier duplicate removal keeps this feed. Choose which subscription the batch should retain.");
    }
    if (keepFeedId) {
      const keep = scopedTarget(targets.feed, original.feed, keepFeedId, accountId, "Feed to keep");
      const url = normalizeFeedURL(original.feed(feedId)?.url);
      if (!url || keep.id === feedId || url !== normalizeFeedURL(keep.url)) {
        throw new ManagementError("different_feeds", "Duplicate removal requires two different subscriptions with the same feed URL in this account.");
      }
    }

    const change = previewTargetEdit(targets, { ...edit, folderId, accountId });
    if (keepFeedId) retainedDuplicates.add(keepFeedId);
    if (operation === "create_folder") {
      // Synthetic IDs are checked against real IDs and only used in this projection.
      let id = change.existingFolderId ?? `preview-folder:${index + 1}`;
      if (!change.existingFolderId) {
        while (original.folder(id) || folders.has(id)) id += "_";
        folders.set(id, { id, title: edit.title, accountId, feedIds: [], previewOnly: true });
      }
      if (folderRef) refs.set(folderRef, id);
      return { ...change, folderId: id, ...(folderRef ? { folderRef } : {}) };
    }
    if (change.status === "already_set") return change;

    switch (operation) {
    case "rename_folder":
      folders.set(folderId, { ...folders.get(folderId), title: edit.title });
      break;
    case "remove_empty_folder":
      folders.delete(folderId);
      break;
    case "move_feed":
      setPlacement(feedId, folderId);
      break;
    case "remove_feed": {
      const impact = library.feedRemovalImpact(feedId);
      const currentFolders = targets.folders().filter(folder => folder.feedIds.includes(feedId))
        .map(folder => ({ id: folder.id, title: folder.title }));
      feeds.delete(feedId);
      setPlacement(feedId, null);
      return { ...change, keepFeedId: keepFeedId ?? null, impact: { feed: impact.feed, folders: currentFolders,
        retained: impact.retained, retentionAfterUnsubscribe: impact.retentionAfterUnsubscribe } };
    }
    }
    return change;
  }

  const results = edits.map((edit, index) => {
    try {
      return { index, ...previewEdit(edit, index) };
    } catch (error) {
      if (!(error instanceof ManagementError)) throw error;
      return { index, operation: edit.operation, status: "rejected", code: error.code, message: error.message };
    }
  });
  const placements = targets.folders().map(folder => ({ id: folder.id, title: folder.title,
    feedIds: [...new Set(folder.feedIds)].filter(id => feeds.has(id)), ...(folder.previewOnly ? { previewOnly: true } : {}) }));
  const placed = new Set(placements.flatMap(folder => folder.feedIds));
  return { accountId, state: results.some(result => result.status === "rejected") ? "has_rejections" : "preview",
    results, layout: { folders: placements, feeds: targets.feeds().map(({ id, title }) => ({ id, title })),
      topLevelFeedIds: [...feeds.keys()].filter(id => !placed.has(id)) } };
}

// A website can advertise several different feeds. Even if only one of
// them is new, the others may be the one the user actually meant.
export async function subscribeWebsite(provider, management, input, discover = discoverFeeds) {
  const { library, status } = await provider.get({ fresh: true });
  if (status.stale) throw new ManagementError("stale", "A fresh subscription list is unavailable.");
  const { accountId, folderId, newFolderTitle } = input;
  if (folderId && newFolderTitle) throw new ManagementError("invalid_destination", "Choose one destination folder.");
  const preview = await previewWebsiteSubscription(library, input, discover);
  const available = preview.candidates.filter(candidate => candidate.state === "reachable_feed");
  const urls = new Set(available.map(candidate => candidate.finalUrl));
  if (preview.state !== "checked" || urls.size !== 1 || preview.ignoredLinks || preview.omittedCandidates ||
      available.length !== preview.candidates.length) {
    throw new ManagementError("ambiguous_feed", "The site did not identify one verified feed. Use preview_website_subscription to review the choices, then add_feed with the intended feed URL.");
  }
  const aliases = [...new Set(available.flatMap(candidate => [candidate.url, candidate.finalUrl]))];
  return management.perform({ operation: "add_feed", url: available[0].finalUrl, accountId, folderId, newFolderTitle, aliases });
}

// Build stable actions from the document, not the subset currently missing.
// This makes retries resolve to the same journal entry after a partial import.
export async function importOPML(provider, management, { accountId, opml, requestId }) {
  if (!requestId) throw new ManagementError("invalid_request_id", "An OPML import needs a stable request ID for retries.");
  const { library, status } = await provider.get({ fresh: true });
  if (status.stale) throw new ManagementError("stale", "A fresh subscription list is unavailable.");
  const { subscriptions, invalidEntries } = previewAccountOPML(library, { accountId, opml });
  if (invalidEntries || !subscriptions.length) {
    throw new ManagementError("invalid_opml", "The OPML must include feeds and no invalid URLs. Check preview_opml_import before importing.");
  }
  const actions = new Map();
  const names = new Map();
  for (const { url, folders, destination } of subscriptions) {
    const [name] = folders;
    if (folders.length > 1 || (name && !validTitle(name))) {
      throw new ManagementError("invalid_destination", "Use a single level of folders with names up to 120 characters. No import was started.");
    }
    if (name) {
      const key = name.normalize("NFC").toLowerCase();
      if (["ambiguous_folder", "name_collision"].includes(destination.status) || (names.has(key) && names.get(key) !== name)) {
        throw new ManagementError("ambiguous_folder", "A folder name is ambiguous or conflicts with an existing name. No import was started.");
      }
      names.set(key, name);
    }
    if (!isPublicFeedCandidate(url)) {
      throw new ManagementError("invalid_url", "Import requires direct public HTTPS feed URLs. No import was started.");
    }
    if (actions.has(url) && actions.get(url).newFolderTitle !== name) {
      throw new ManagementError("conflicting_destination", "The same feed appears in different folders. Choose one destination per URL before importing.");
    }
    actions.set(url, { operation: "add_feed", accountId, url, newFolderTitle: name, importOnly: true });
  }
  const result = await management.batch([...actions.values()], false, requestId);
  return { ...result, repeatedEntries: subscriptions.length - actions.size };
}
