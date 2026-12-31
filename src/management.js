import { setTimeout as delay } from "node:timers/promises";
import { BatchJournal } from "./batch-journal.js";
import { isReadLaterAccount } from "./library.js";
import { renderOPML } from "./opml.js";

const articleState = {
  set_article_read: ["readState", command => command.read],
  set_article_starred: ["starred", command => command.starred]
};

export class ManagementError extends Error {
  constructor(code, message) {
    super(message);
    this.name = "ManagementError";
    this.code = code;
  }
}

function present(target, label) {
  if (!target) throw new ManagementError("missing_target", `${label} was not found in Reeder's latest snapshot.`);
  return target;
}

export function normalizeFeedURL(value) {
  try {
    const url = new URL(value);
    if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || url.hash) return null;
    return url.href;
  } catch {
    return null;
  }
}

function sameMembers(actual, expected) {
  const members = new Set(actual);
  const wanted = new Set(expected);
  return members.size === wanted.size && [...wanted].every(id => members.has(id));
}

function preservesArticle(current, previous, field) {
  return current && current.accountId === previous.accountId && current.feedId === previous.feedId &&
    (field === "readState" || current.readState === previous.readState) &&
    (field === "starred" || current.starred === previous.starred) &&
    (field === "readLater" || current.readLater === previous.readLater) &&
    (field === "tags" || sameMembers(current.tagIds, previous.tagIds));
}

function articlePlan(input, targets) {
  const article = present(targets.article(input.articleId), "Article");
  const [field, requested] = articleState[input.operation];
  const desired = requested(input);
  const wanted = field === "readState" ? (desired ? "read" : "unread") : desired;
  const target = { article, account: targets.account(article.accountId), feed: targets.feed(article.feedId) };
  const isLater = isReadLaterAccount(article.accountId);
  const matchingIDs = article.url ? targets.articlesAtURL(article.url, isLater) : [];
  const navigationReference = field === "readState" && matchingIDs.length > 1
    ? targets.readNavigationReference(article.accountId, article.url)
    : null;
  const relatedIDs = article.url ? [...matchingIDs, ...targets.articlesAtURL(article.url, !isLater)] : [];
  const peers = relatedIDs.filter(id => id !== article.id).map(id => targets.article(id));
  return {
    command: {
      operation: input.operation, wanted: desired, ...target,
      isLater, uniqueURL: matchingIDs.length === 1, navigationReference
    },
    reached: state => {
      const current = state.article(article.id);
      return current?.[field] === wanted && preservesArticle(current, article, field) &&
        peers.every(peer => preservesArticle(state.article(peer.id), peer));
    },
    readingStateChanged: state => field !== "readState" && article.readState !== "unknown" &&
      state.article(article.id) != null && state.article(article.id).readState !== article.readState,
    audit: { articleId: article.id, field, previous: article[field], current: wanted },
    result: { articleId: article.id, [field]: wanted }
  };
}

function laterPlan(input, targets) {
  const requested = present(targets.article(input.articleId), "Article");
  if (!requested.url) throw new ManagementError("unverified_target", "This article has no verifiable web URL.");
  const saved = targets.laterAtURL(requested.url);
  if (!input.readLater && saved.length > 1) {
    throw new ManagementError("ambiguous_target", "More than one Read Later item has this URL.");
  }
  const article = !input.readLater && saved.length === 1 ? targets.article(saved[0]) : requested;
  const isLater = isReadLaterAccount(article.accountId);
  const originals = targets.articlesAtURL(requested.url, false).map(id => targets.article(id));
  return {
    command: {
      operation: input.operation, wanted: input.readLater, article, isLater,
      uniqueURL: targets.articlesAtURL(article.url, isLater).length === 1
    },
    reached: state => {
      const copies = state.laterAtURL(requested.url);
      const correctCopies = input.readLater
        ? saved.length > 0 ? sameMembers(copies, saved) : copies.length === 1
        : copies.length === 0;
      return correctCopies && originals.every(original =>
        preservesArticle(state.article(original.id), original, "readLater"));
    },
    readingStateChanged: state => input.readLater && requested.readState !== "unknown" &&
      state.article(requested.id) != null && state.article(requested.id).readState !== requested.readState,
    audit: { articleId: requested.id, field: "readLater", previous: requested.readLater, current: input.readLater },
    result: { articleId: input.articleId, readLater: input.readLater },
    confirmedDetails: state => {
      const copies = state.laterAtURL(requested.url);
      return { savedArticleId: input.readLater && copies.length === 1 ? copies[0] : null };
    }
  };
}

function sourcePlan(input, state) {
  if (input.operation === "add_feed") {
    const account = present(state.account(input.accountId), "Account");
    if (isReadLaterAccount(account.id)) throw new ManagementError("wrong_account", "Choose a subscriptions account for the feed.");
    const url = normalizeFeedURL(input.url);
    if (!url) throw new ManagementError("invalid_url", "Use the full HTTP or HTTPS feed URL without credentials or a fragment.");
    const folder = input.folderId ? present(state.folder(input.folderId), "Folder") : null;
    if (folder && folder.accountId !== account.id) throw new ManagementError("wrong_account", "The folder belongs to a different account.");
    const matching = targets => targets.feeds().filter(feed => feed.accountId === account.id && normalizeFeedURL(feed.url) === url);
    const duplicates = matching(state);
    if (duplicates.length > 1) throw new ManagementError("already_subscribed", "This account already has multiple subscriptions using this URL.");
    const [existing] = duplicates;
    if (existing && folder && !folder.feedIds.includes(existing.id)) {
      throw new ManagementError("already_subscribed", "This account already follows the feed. Move the existing feed to the folder instead.");
    }
    return {
      command: { operation: input.operation, account, folder, url },
      reached: targets => {
        const matches = matching(targets);
        if (matches.length !== 1) return false;
        const [feed] = matches;
        if (existing) return feed.id === existing.id && (!folder || targets.folder(folder.id)?.feedIds.includes(feed.id));
        const placements = targets.folders().filter(candidate => candidate.feedIds.includes(feed.id));
        return folder ? placements.length === 1 && placements[0].id === folder.id : placements.length === 0;
      },
      result: { accountId: account.id, folderId: folder?.id ?? null, url, existingFeedId: existing?.id ?? null },
      confirmedDetails: targets => ({ feedId: matching(targets)[0].id })
    };
  }

  const feed = state.feed(input.feedId);
  if (input.operation === "remove_feed") {
    return {
      command: { operation: input.operation, feed, account: feed ? state.account(feed.accountId) : null },
      reached: targets => !targets.feed(input.feedId),
      result: { feedId: input.feedId }
    };
  }

  present(feed, "Feed");
  const folder = input.folderId ? present(state.folder(input.folderId), "Folder") : null;
  if (folder && folder.accountId !== feed.accountId) throw new ManagementError("wrong_account", "The folder belongs to a different account.");
  const memberships = targets => targets.folders().filter(candidate => candidate.feedIds.includes(feed.id));
  return {
    command: {
      operation: input.operation, feed, folder, currentFolders: memberships(state), account: state.account(feed.accountId)
    },
    reached: targets => {
      const membershipsNow = memberships(targets);
      return targets.feed(feed.id) && (folder
        ? membershipsNow.length === 1 && membershipsNow[0].id === folder.id
        : membershipsNow.length === 0);
    },
    result: { feedId: feed.id, folderId: folder?.id ?? null, currentFolderIds: memberships(state).map(folder => folder.id) }
  };
}

function folderPlan(input, state) {
  if (input.operation === "create_folder") {
    const account = present(state.account(input.accountId), "Account");
    if (isReadLaterAccount(account.id)) throw new ManagementError("wrong_account", "Choose a subscriptions account for the folder.");
    const find = targets => targets.folders().filter(folder => folder.accountId === account.id && sameName(folder.title, input.title));
    const existing = find(state);
    if (existing.length > 1 || (existing.length === 1 && existing[0].title !== input.title)) {
      throw new ManagementError("duplicate_folder", "A folder with this name already exists in the account.");
    }
    return {
      command: { operation: input.operation, account, title: input.title },
      reached: targets => {
        const folders = find(targets);
        return folders.length === 1 && folders[0].title === input.title &&
          (existing.length === 1 ? folders[0].id === existing[0].id : folders[0].feedIds.length === 0);
      },
      result: { accountId: account.id, title: input.title, existingFolderId: existing[0]?.id ?? null }
    };
  }

  const folder = state.folder(input.folderId);
  if (input.operation === "remove_empty_folder") {
    if (folder?.feedIds.length) throw new ManagementError("folder_not_empty", "Move the feeds out of the folder before removing it.");
    return {
      command: { operation: input.operation, folder, account: folder ? state.account(folder.accountId) : null },
      reached: targets => !targets.folder(input.folderId),
      result: { folderId: input.folderId }
    };
  }

  present(folder, "Folder");
  if (state.folders().some(candidate =>
    candidate.id !== folder.id && candidate.accountId === folder.accountId && sameName(candidate.title, input.title))) {
    throw new ManagementError("duplicate_folder", "A folder with this name already exists in the account.");
  }
  return {
    command: { operation: input.operation, folder, account: state.account(folder.accountId), title: input.title },
    reached: targets => {
      const current = targets.folder(folder.id);
      return current?.title === input.title && current.accountId === folder.accountId &&
        sameMembers(current.feedIds, folder.feedIds);
    },
    result: { folderId: folder.id, previousTitle: folder.title, title: input.title, feedCount: new Set(folder.feedIds).size }
  };
}

function sameName(left, right) {
  return left.normalize("NFC").trim().toLowerCase() === right.normalize("NFC").trim().toLowerCase();
}

function tagMembershipPlan(input, state) {
  const requested = present(state.article(input.articleId), "Article");
  const add = new Set(input.addTagIds);
  const remove = new Set(input.removeTagIds);
  if (![...add, ...remove].length || [...add].some(id => remove.has(id))) {
    throw new ManagementError("invalid_tags", "Specify tags to add or remove. Each tag may appear in only one list.");
  }
  const tags = [...add, ...remove].map(id => present(state.tag(id), "Tag"));
  const { accountId } = tags[0];
  if (!state.account(accountId) || tags.some(tag => tag.accountId !== accountId)) {
    throw new ManagementError("wrong_account", "Choose tags from one Reeder account for each preview.");
  }
  let article = requested;
  if (requested.accountId !== accountId) {
    if (!isReadLaterAccount(accountId) || isReadLaterAccount(requested.accountId)) {
      throw new ManagementError("wrong_account", "The article and tags belong to different accounts.");
    }
    const copies = state.laterAtURL(requested.url).map(state.article).filter(copy => copy?.accountId === accountId);
    if (copies.length > 1) {
      throw new ManagementError("ambiguous_target", "More than one Read Later item uses this URL. Use the saved article ID.");
    }
    if (!copies.length) throw new ManagementError("read_later_required", "Save the article in the tags' Read Later account before tagging it.");
    [article] = copies;
  }
  const isLater = isReadLaterAccount(article.accountId);
  const wanted = [...new Set([...article.tagIds.filter(id => !remove.has(id)), ...add])];
  const relatedIds = article.url ? [...state.articlesAtURL(article.url, false), ...state.articlesAtURL(article.url, true)] : [];
  const peers = relatedIds.filter(id => id !== article.id).map(state.article);
  return {
    command: { operation: input.operation, article, tags, addTagIds: [...add], removeTagIds: [...remove] },
    reached: targets => {
      const current = targets.article(article.id);
      return preservesArticle(current, article, "tags") && sameMembers(current.tagIds, wanted) &&
        tags.every(tag => {
          const updated = targets.tag(tag.id);
          const members = tag.articleIds.filter(id => id !== article.id);
          if (add.has(tag.id)) members.push(article.id);
          return updated?.title === tag.title && updated.accountId === tag.accountId && sameMembers(updated.articleIds, members);
        }) && peers.every(peer => preservesArticle(targets.article(peer.id), peer));
    },
    result: { articleId: requested.id, savedArticleId: isLater ? article.id : null, previousTagIds: article.tagIds,
      tagIds: wanted, addedTagIds: wanted.filter(id => !article.tagIds.includes(id)),
      removedTagIds: article.tagIds.filter(id => !wanted.includes(id)) }
  };
}

function tagPlan(input, state) {
  if (input.operation === "set_article_tags") return tagMembershipPlan(input, state);
  const tag = input.operation === "create_tag" ? null : present(state.tag(input.tagId), "Tag");
  const accountId = tag ? tag.accountId : input.accountId;
  const account = present(state.account(accountId), "Account");

  const members = [...new Set(tag?.articleIds ?? [])];
  if (input.operation === "delete_tag" || input.operation === "merge_tags") {
    const destination = input.operation === "merge_tags" ? present(state.tag(input.intoTagId), "Destination tag") : null;
    if (destination && (destination.id === tag.id || destination.accountId !== accountId)) {
      throw new ManagementError("invalid_destination", "Choose a different tag in the same account.");
    }
    const expectedMembers = [...new Set([...members, ...(destination?.articleIds ?? [])])];
    const articles = expectedMembers.map(state.article).filter(Boolean);
    return {
      command: { operation: input.operation, tag, destination, account },
      reached: targets => {
        if (targets.tag(tag.id) || !articles.every(previous => {
          const current = targets.article(previous.id);
          const wanted = previous.tagIds.filter(id => id !== tag.id);
          if (destination) wanted.push(destination.id);
          return preservesArticle(current, previous, "tags") && sameMembers(current.tagIds, wanted);
        })) return false;
        if (!destination) return true;
        const updated = targets.tag(destination.id);
        return updated?.title === destination.title && updated.accountId === accountId &&
          sameMembers(updated.articleIds, expectedMembers);
      },
      result: { tagId: tag.id, title: tag.title, articleCount: members.length,
        ...(destination ? { intoTagId: destination.id, resultingArticleCount: expectedMembers.length } : {}) }
    };
  }

  const matches = targets => targets.tags().filter(candidate =>
    candidate.accountId === accountId && sameName(candidate.title, input.title) && candidate.id !== tag?.id);
  const existing = matches(state);
  if (existing.length > 1 || (existing.length === 1 && (tag || existing[0].title !== input.title))) {
    throw new ManagementError("duplicate_tag", "A tag with this name already exists in the account.");
  }
  return {
    command: { operation: input.operation, tag, account, title: input.title },
    reached: targets => {
      if (!tag) {
        const found = matches(targets);
        return found.length === 1 && found[0].title === input.title &&
          (existing.length === 1 ? found[0].id === existing[0].id : found[0].articleIds.length === 0);
      }
      const current = targets.tag(tag.id);
      return current?.title === input.title && current.accountId === accountId && sameMembers(current.articleIds, members);
    },
    result: tag ? { tagId: tag.id, previousTitle: tag.title, title: input.title, articleCount: members.length }
      : { accountId, title: input.title, existingTagId: existing[0]?.id ?? null }
  };
}

function plan(input, targets) {
  if (Object.hasOwn(articleState, input.operation)) return articlePlan(input, targets);
  if (input.operation === "set_article_read_later") return laterPlan(input, targets);
  if (["add_feed", "remove_feed", "move_feed"].includes(input.operation)) return sourcePlan(input, targets);
  if (["create_folder", "rename_folder", "remove_empty_folder"].includes(input.operation)) return folderPlan(input, targets);
  if (["set_article_tags", "create_tag", "rename_tag", "merge_tags", "delete_tag"].includes(input.operation)) return tagPlan(input, targets);
  throw new ManagementError("unsupported", "This management operation is unavailable.");
}

export function previewTargetEdit(targets, input, operations = [], supports) {
  const change = plan(input, targets);
  const alreadySet = change.reached(targets);
  const result = { operation: input.operation, status: alreadySet ? "already_set" : "planned",
    writeAvailable: operations.includes(input.operation) && (supports?.(change.command) ?? true), ...change.result,
    ...(alreadySet ? change.confirmedDetails?.(targets) : {}) };
  if (input.operation !== "add_feed" || alreadySet) return result;

  const { account, folder, url } = change.command;
  const feed = { title: url, url };
  if (!folder) return { ...result, opml: renderOPML({ feeds: [feed] }) };
  const matches = targets.folders().filter(candidate => candidate.accountId === account.id && sameName(candidate.title, folder.title));
  if (matches.length !== 1) return { ...result, opmlUnavailable: "ambiguous_folder_name" };
  if (!folder.title.trim() || /\p{Cc}/u.test(folder.title) || folder.title.length > 300) {
    return { ...result, opmlUnavailable: "unsupported_folder_name" };
  }
  return { ...result, opml: renderOPML({ groups: [{ title: folder.title, feeds: [feed] }] }) };
}

export function previewLibraryEdit(library, input, operations, supports) {
  const result = previewTargetEdit(library.managementTargets(), input, operations, supports);
  if (input.operation === "remove_feed") return { ...result, impact: library.feedRemovalImpact(input.feedId) };
  return result;
}

export class ReederManagement {
  #tail = Promise.resolve();
  #lastRefreshRequestedAt = null;

  constructor(provider, controller, { verificationWaits = [0, 250, 750, 1500] } = {}) {
    this.provider = provider;
    this.controller = controller;
    this.verificationWaits = verificationWaits;
    this.batchJournal = provider.ledger?.batches ?? new BatchJournal();
  }

  get operations() { return this.controller.operations; }

  supports(command) {
    return this.controller.supports?.(command) ?? this.operations.includes(command.operation);
  }

  async readiness() {
    return this.controller.readiness?.() ?? "unknown";
  }

  perform(input) {
    return this.#enqueue(() => this.#perform(input));
  }

  #enqueue(work) {
    const action = this.#tail.then(work);
    this.#tail = action.catch(() => {});
    return action;
  }

  requestRefresh() {
    return this.#enqueue(async () => {
      const result = await this.controller.requestRefresh();
      this.#lastRefreshRequestedAt = new Date().toISOString();
      return { ...result, requestedAt: this.#lastRefreshRequestedAt, upstreamCompletion: "unknown" };
    });
  }

  get canRefresh() { return typeof this.controller.requestRefresh === "function"; }
  get lastRefreshRequestedAt() { return this.#lastRefreshRequestedAt; }

  batchStatus(id) {
    const batch = this.batchJournal.lookup(id);
    if (!batch) throw new ManagementError("missing_batch", "This batch is no longer available. Check the current article state.");
    return batch;
  }

  async batch(actions, dryRun, requestId) {
    if (dryRun) {
      const before = await this.provider.get({ fresh: true });
      if (before.status.stale) throw new ManagementError("stale", "Reeder's current state is unavailable.");
      const targets = before.library.managementTargets();
      const results = [];
      for (const input of actions) results.push(await this.#batchItem(input, targets));
      return { state: "preview", total: actions.length, results };
    }
    const submission = this.batchJournal.submit(actions, requestId);
    if (submission.kind === "conflict") {
      throw new ManagementError("request_id_conflict", "This request ID is already associated with different article edits.");
    }
    if (submission.kind === "busy") {
      throw new ManagementError("batch_running", `An article batch is already running. Check batch ${submission.batch.id} first.`);
    }
    if (submission.kind === "existing") return submission.batch;
    const { id } = submission.batch;
    void this.#enqueue(async () => {
      try {
        for (const [index, input] of actions.entries()) {
          this.batchJournal.beginEdit(id, index);
          const result = await this.#batchItem(input);
          this.batchJournal.recordEdit(id, result);
          if (result.status === "unverified" && index + 1 < actions.length) {
            this.batchJournal.finish(id, "unverified_edit");
            return;
          }
        }
        this.batchJournal.finish(id);
      } catch (error) {
        try {
          this.batchJournal.finish(id, "interrupted");
        } finally {
          console.error("Reeder article batch stopped while recording progress.", error.code ?? "journal_error");
        }
      }
    });
    return submission.batch;
  }

  async #batchItem(input, previewTargets) {
    const { operation, articleId } = input;
    try {
      if (!previewTargets) return { operation, articleId, ...await this.#perform({ ...input, batch: true }) };
      const change = this.#prepare(input, previewTargets);
      const alreadySet = change.reached(previewTargets);
      if (!alreadySet) this.controller.validate?.(change.command);
      return { operation, articleId, status: alreadySet ? "already_set" : "planned", ...change.result,
        ...(alreadySet ? change.confirmedDetails?.(previewTargets) : {}) };
    } catch (error) {
      return { operation, articleId, status: "rejected", message: error.message };
    }
  }

  async #verify(change) {
    let latest;
    for (const wait of this.verificationWaits) {
      if (wait) await delay(wait);
      try {
        const after = await this.provider.get({ fresh: true });
        if (after.status.stale) continue;
        latest = after.library.managementTargets();
        if (change.reached(latest)) return { verified: true, latest, capturedAt: after.capturedAt };
      } catch {
        // Keep the most recent successful capture if a later one fails.
      }
    }
    return { verified: false, latest };
  }

  #prepare(input, targets) {
    if (!this.operations.includes(input.operation)) {
      throw new ManagementError("unsupported", "This Reeder action is not enabled.");
    }
    const change = plan(input, targets);
    if (input.expected !== undefined && input.expected !== change.audit?.previous && !change.reached(targets)) {
      throw new ManagementError("precondition", "The current state differs from the expected state. Check the article before editing it.");
    }
    return change;
  }

  #verified(change, before, after, input, dispatchSucceeded) {
    const response = { status: "verified", ...change.result, ...change.confirmedDetails?.(after.latest) };
    if (dispatchSucceeded && change.audit && before.capturedAt && after.capturedAt) {
      try {
        this.provider.ledger?.verified(change.audit, before.capturedAt, after.capturedAt);
      } catch {
        response.historyAttribution = "unavailable";
        console.error("Reeder could not attribute the verified article change in local history.");
      }
    }
    if (input.batch && change.audit && change.audit.previous !== "unknown") {
      const { field, previous, current } = change.audit;
      // Recreating a deleted saved copy would not recover its original metadata.
      if (field === "readState" || field === "starred") {
        response.undo = { operation: input.operation, articleId: input.articleId, expected: current,
          [field === "readState" ? "read" : field]: field === "readState" ? previous === "read" : previous };
      }
    }
    return response;
  }

  async #perform(input) {
    const before = await this.provider.get({ fresh: true });
    if (before.status.stale) throw new ManagementError("stale", "Reeder's current state is unavailable. No change was attempted.");
    const targets = before.library.managementTargets();
    const change = this.#prepare(input, targets);
    if (change.reached(targets)) return { status: "already_set", ...change.result, ...change.confirmedDetails?.(targets) };

    let actionError;
    try {
      await this.controller.execute(change.command);
    } catch (error) {
      if (error instanceof ManagementError && error.code === "not_dispatched") throw error;
      actionError = error;
    }

    let result = await this.#verify(change);
    if (result.verified) return this.#verified(change, before, result, input, !actionError);
    if (result.latest && change.readingStateChanged?.(result.latest) && this.controller.restoreReadingState) {
      try {
        await this.controller.restoreReadingState(change.command);
      } catch (error) {
        actionError ??= error;
      }
      result = await this.#verify(change);
      if (result.verified) return this.#verified(change, before, result, input, !actionError);
    }

    return {
      status: "unverified", ...change.result,
      message: actionError instanceof ManagementError
        ? actionError.message
        : "Reeder's final state could not be verified. Check the current state before trying again."
    };
  }
}
