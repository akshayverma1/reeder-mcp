import { isReadLaterAccount } from "./library.js";
import { ManagementError, present, sameMembers, sameName } from "./edit-guards.js";

export function normalizeFeedURL(value) {
  try {
    const url = new URL(value);
    if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || url.hash) return null;
    return url.href;
  } catch {
    return null;
  }
}

const accountFolders = (state, id) => state.folders().filter(f => f.accountId === id);
const memberships = (state, id) => state.folders().filter(f => f.feedIds.includes(id));
const named = (state, id, title) => accountFolders(state, id).filter(f => sameName(f.title, title));

function subscriptionAccount(state, id) {
  const account = present(state.account(id), "Account");
  if (isReadLaterAccount(id)) throw new ManagementError("wrong_account", "Choose a subscriptions account.");
  return account;
}

function uniqueFolder(state, accountId, title) {
  const matches = named(state, accountId, title);
  if (matches.length > 1 || (matches.length && matches[0].title !== title)) {
    throw new ManagementError("duplicate_folder", "A folder with this name already exists in the account.");
  }
  return matches[0] ?? null;
}

// A successful write must also preserve the other subscriptions, their
// folder placements, and the reading state of previously retained articles.
function intact(before, after, { addedFeed, removedFeed, changedFeed, newFolder, replacedFolder, placement } = {}) {
  const feeds = before.feeds();
  if (after.feeds().length !== feeds.length + Number(!!addedFeed) - Number(!!removedFeed)) return false;
  if (addedFeed && before.feed(addedFeed.id)) return false;
  for (const feed of feeds) {
    const actual = after.feed(feed.id);
    if (feed.id === removedFeed) {
      if (actual) return false;
    } else if (!actual || actual.accountId !== feed.accountId || actual.url !== feed.url ||
        actual.title !== (changedFeed?.id === feed.id ? changedFeed.title : feed.title)) return false;
  }
  const allowed = new Set();
  for (const folder of before.folders()) {
    if (folder.id === replacedFolder) continue;
    const members = new Set(folder.feedIds);
    if (removedFeed) members.delete(removedFeed);
    if (placement) {
      if (placement.folderIds.includes(folder.id)) members.add(placement.feedId);
      else members.delete(placement.feedId);
    }
    const actual = after.folder(folder.id);
    if (!actual && !members.size && folder.feedIds.length) continue;
    if (!actual || actual.accountId !== folder.accountId || actual.title !== folder.title ||
        !sameMembers(actual.feedIds, members)) return false;
    allowed.add(folder.id);
  }
  if (newFolder) {
    if (before.folder(newFolder.id) && newFolder.id !== replacedFolder) return false;
    allowed.add(newFolder.id);
  }
  if (!sameMembers(after.folders().map(f => f.id), allowed)) return false;
  if (!before.articleStates) return true;
  const current = after.articleStates();
  for (const [id, previous] of before.articleStates()) {
    const article = current.get(id);
    if (!article && removedFeed && previous.feedId === removedFeed) continue;
    if (!article || previous.feedId !== article.feedId || previous.accountId !== article.accountId ||
        previous.readState !== article.readState || previous.starred !== article.starred ||
        previous.readLater !== article.readLater || !sameMembers(previous.tagIds, article.tagIds)) return false;
  }
  return true;
}

function addPlan(input, state) {
  const { accountId, folderId, newFolderTitle } = input;
  const account = subscriptionAccount(state, accountId);
  const url = normalizeFeedURL(input.url);
  if (!url || url.length > 2048) {
    throw new ManagementError("invalid_url", "Use the full HTTP or HTTPS feed URL without credentials or a fragment.");
  }
  if (folderId && newFolderTitle !== undefined) {
    throw new ManagementError("invalid_destination", "Choose an existing folder ID or a new folder name.");
  }
  if (newFolderTitle !== undefined && !newFolderTitle.trim()) {
    throw new ManagementError("invalid_destination", "A subscription folder needs a nonempty name.");
  }
  const folder = folderId ? present(state.folder(folderId), "Folder")
    : newFolderTitle ? uniqueFolder(state, accountId, newFolderTitle) : null;
  if (folder && folder.accountId !== accountId) throw new ManagementError("wrong_account", "The folder belongs to a different account.");
  const name = folder?.title ?? newFolderTitle;
  if (folder && !name.trim()) {
    throw new ManagementError("invalid_destination", "Reeder did not provide a name for the selected folder.");
  }
  const matching = targets => targets.feeds().filter(f => f.accountId === accountId && normalizeFeedURL(f.url) === url);
  const urls = new Set([url, ...(input.aliases ?? [])].map(normalizeFeedURL).filter(Boolean));
  const duplicates = state.feeds().filter(f => f.accountId === accountId && urls.has(normalizeFeedURL(f.url)));
  if (duplicates.length > 1) throw new ManagementError("already_subscribed", "This account already has multiple subscriptions using this URL.");
  const [existing] = duplicates;
  if (existing && input.importOnly) {
    return {
      command: { operation: "add_feed", account, url, folder: null },
      reached: after => after.feed(existing.id)?.url === existing.url,
      result: { accountId, url, feedId: existing.id, skippedExisting: true,
        folderIds: memberships(state, existing.id).map(f => f.id) }
    };
  }
  if (existing && name && !folder?.feedIds.includes(existing.id)) {
    throw new ManagementError("already_subscribed", "This account already follows the feed. Move the existing feed to the folder instead.");
  }
  if (existing && normalizeFeedURL(existing.url) !== url) {
    return addPlan({ ...input, url: existing.url, aliases: [] }, state);
  }
  const subscriptionFolder = name ? { name, count: accountFolders(state, accountId).length } : null;
  const destination = after => {
    if (!name) return null;
    const found = named(after, accountId, name);
    return found.length === 1 && found[0].title === name ? found[0] : null;
  };
  return {
    command: { operation: "add_feed", account, folder, url, subscriptionFolder,
      ambiguousFolder: !!folder && named(state, accountId, folder.title).length !== 1 },
    reached: after => {
      const matches = matching(after);
      if (matches.length !== 1) return false;
      const [feed] = matches;
      if (existing) return feed.id === existing.id && (!folder || after.folder(folder.id)?.feedIds.includes(feed.id));
      const target = destination(after);
      if (name && (!target || (folder && target.id !== folder.id))) return false;
      if (target && !folder && !sameMembers(target.feedIds, [feed.id])) return false;
      return intact(state, after, { addedFeed: feed, newFolder: !folder && target,
        placement: { feedId: feed.id, folderIds: target ? [target.id] : [] } });
    },
    result: { accountId, folderId: folder?.id ?? null, url, existingFeedId: existing?.id ?? null,
      ...(newFolderTitle ? { newFolderTitle } : {}) },
    confirmedDetails: after => ({ feedId: matching(after)[0].id, folderId: destination(after)?.id ?? folder?.id ?? null })
  };
}

function website(feed) {
  try {
    const url = new URL(feed.siteURL);
    return ["http:", "https:"].includes(url.protocol) && !url.username && !url.password && !url.port
      ? url.hostname.replace(/^www\./u, "") : null;
  } catch {
    return null;
  }
}

// Only derive menu identities, row candidates and picker names from the
// freshly captured account. Never accept any of them as MCP parameters.
function sidebarCommand(state, account, action, { feed, folder, assign, toggle = [] }) {
  const operation = action;
  const catalog = accountFolders(state, account.id).map(f => f.title);
  let blocked;
  const duplicateNames = new Set(catalog.map(name => name.normalize("NFC").toLowerCase())).size !== catalog.length;
  if (duplicateNames) blocked = "This account has ambiguous folder names.";
  const site = feed ? website(feed) : null;
  const feeds = state.feeds().filter(f => f.accountId === account.id);
  const parent = feed && memberships(state, feed.id)[0];
  let siblings = [];
  if (feed) {
    const shared = feeds.filter(f => site && website(f) === site);
    if (!site || !normalizeFeedURL(feed.url) ||
        shared.filter(f => action === "remove_feed" || sameName(f.title, feed.title)).length !== 1) {
      blocked = "Reeder's menu cannot uniquely identify this subscription by its website and current title.";
    }
    if (action === "remove_feed" && feeds.some(f => !website(f))) {
      blocked = "A subscription in this account has no verified website. Unsubscribe cannot safely match a single menu.";
    }
    siblings = feeds.filter(f => parent ? parent.feedIds.includes(f.id) : !memberships(state, f.id).length).map(f => f.title);
  }
  const sidebar = { action, title: feed?.title ?? folder.title, site, catalog, memberCount: folder?.feedIds.length ?? 0,
    parent: parent?.title, siblings, toggle, assign };
  return { operation, account, feed, folder, sidebar, blocked };
}

export function sourcePlan(input, state) {
  if (input.operation === "add_feed") return addPlan(input, state);
  const { feedId, operation } = input;
  const feed = state.feed(feedId);
  if (!feed && operation === "remove_feed") {
    return { command: { operation }, reached: after => !after.feed(feedId), result: { feedId } };
  }
  present(feed, "Feed");
  const account = subscriptionAccount(state, feed.accountId);
  const currentFolders = memberships(state, feedId);
  const emptied = currentFolders.filter(f => f.feedIds.length === 1 && f.id !== input.folderId).map(f => f.id);
  if (operation === "remove_feed") {
    if (input.confirmUrl !== undefined && (!normalizeFeedURL(input.confirmUrl) ||
        normalizeFeedURL(input.confirmUrl) !== normalizeFeedURL(feed.url))) {
      throw new ManagementError("changed", "The confirmed URL differs from the current subscription. Preview the removal again.");
    }
    return {
      command: sidebarCommand(state, account, operation, { feed }),
      reached: after => !after.feed(feedId) && intact(state, after, { removedFeed: feedId }),
      result: { feedId, emptiedFolderIds: emptied }
    };
  }
  if (operation === "rename_feed") {
    const { title } = input;
    if (state.feeds().some(f => f.id !== feed.id && f.accountId === account.id && sameName(f.title, title))) {
      throw new ManagementError("duplicate_feed", "A subscription already has that title in this account.");
    }
    return {
      command: sidebarCommand(state, account, operation, { feed, assign: title }),
      reached: after => intact(state, after, { changedFeed: { id: feed.id, title } }),
      result: { feedId, previousTitle: feed.title, title }
    };
  }
  if (input.folderId !== undefined && input.newFolderTitle) {
    throw new ManagementError("invalid_destination", "Choose a folder ID, a new folder name or a null folderId for the top level.");
  }
  if (input.folderId === undefined && !input.newFolderTitle) {
    throw new ManagementError("invalid_destination", "Choose a destination. Use a null folderId for the top level.");
  }
  const folder = input.folderId ? present(state.folder(input.folderId), "Folder") :
    input.newFolderTitle ? uniqueFolder(state, account.id, input.newFolderTitle) : null;
  if (folder && folder.accountId !== account.id) throw new ManagementError("wrong_account", "The folder belongs to a different account.");
  const assign = folder?.feedIds.includes(feedId) ? undefined : folder?.title ?? input.newFolderTitle;
  const removed = currentFolders.filter(f => f.id !== folder?.id);
  const target = after => folder ? after.folder(folder.id)
    : input.newFolderTitle ? named(after, account.id, input.newFolderTitle).find(f => f.title === input.newFolderTitle) : null;
  return {
    command: sidebarCommand(state, account, operation, { feed, assign, toggle: removed.map(f => f.title) }),
    reached: after => {
      const destination = target(after);
      if ((folder || input.newFolderTitle) && !destination) return false;
      if (destination && !folder && !sameMembers(destination.feedIds, [feedId])) return false;
      return intact(state, after, { newFolder: !folder && destination,
        placement: { feedId, folderIds: destination ? [destination.id] : [] } });
    },
    result: { feedId, folderId: folder?.id ?? null, currentFolderIds: currentFolders.map(f => f.id),
      emptiedFolderIds: removed.filter(f => f.feedIds.length === 1).map(f => f.id),
      ...(input.newFolderTitle ? { newFolderTitle: input.newFolderTitle } : {}) },
    confirmedDetails: after => ({ folderId: target(after)?.id ?? null })
  };
}

export function folderPlan(input, state) {
  const { folderId, title, operation } = input;
  if (operation === "create_folder") {
    const { accountId } = input;
    const account = subscriptionAccount(state, accountId);
    const existing = uniqueFolder(state, accountId, title);
    const result = { accountId, title, existingFolderId: existing?.id ?? null };
    if (input.url && input.feedId) throw new ManagementError("invalid_destination", "Choose one first feed.");
    if (input.feedId) {
      const feed = present(state.feed(input.feedId), "Feed");
      if (feed.accountId !== accountId) throw new ManagementError("wrong_account", "The first feed is in a different account.");
      const move = sourcePlan({ operation: "move_feed", feedId: input.feedId, newFolderTitle: title }, state);
      return { ...move, result: { ...result, ...move.result } };
    }
    if (input.url) {
      const add = addPlan({ accountId, url: input.url, newFolderTitle: title }, state);
      return { ...add, result: { ...result, ...add.result } };
    }
    return {
      command: { operation, account, title },
      reached: () => !!existing,
      result: { ...result, firstFeedRequired: !existing }
    };
  }
  const folder = state.folder(folderId);
  if (operation === "remove_empty_folder" || operation === "delete_folder") {
    if (operation === "remove_empty_folder" && folder?.feedIds.length) {
      throw new ManagementError("folder_not_empty", "Move the feeds out of the folder before removing it.");
    }
    return {
      command: folder ? sidebarCommand(state, subscriptionAccount(state, folder.accountId), "delete_folder", { folder }) : { operation },
      reached: after => !after.folder(folderId) && (!folder || intact(state, after, { replacedFolder: folderId })),
      result: { folderId, preservedFeedIds: folder?.feedIds ?? [] }
    };
  }
  present(folder, "Folder");
  const account = subscriptionAccount(state, folder.accountId);
  if (named(state, account.id, title).some(f => f.id !== folderId)) {
    throw new ManagementError("duplicate_folder", "A folder with this name already exists in the account.");
  }
  const target = after => {
    const matches = named(after, account.id, title);
    return matches.length === 1 && matches[0].title === title ? matches[0] : null;
  };
  return {
    command: sidebarCommand(state, account, operation, { folder, assign: title }),
    reached: after => {
      const current = target(after);
      return !!current && sameMembers(current.feedIds, folder.feedIds) &&
        intact(state, after, { replacedFolder: folderId, newFolder: current });
    },
    result: { folderId, previousTitle: folder.title, title, feedCount: new Set(folder.feedIds).size },
    confirmedDetails: after => ({ resultingFolderId: target(after).id })
  };
}
