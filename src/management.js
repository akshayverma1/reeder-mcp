import { setTimeout as delay } from "node:timers/promises";
import { BatchJournal } from "./batch-journal.js";
import { isReadLaterAccount } from "./library.js";
import { renderOPML } from "./opml.js";
import { ManagementError, present, sameMembers, sameName, preservesArticle, canRestoreReadState } from "./edit-guards.js";
import { tagPlan } from "./tag-management.js";
import { sourcePlan, folderPlan } from "./feed-management.js";
import { observeAccountSync, readSyncSignals } from "./status.js";

export { normalizeFeedURL } from "./feed-management.js";
export { ManagementError };

const verificationMessages = {
  snapshot_unavailable: "Reeder's current snapshot could not be captured after the edit.",
  snapshot_stale: "Only an older snapshot was available for the final check.",
  verification_failed: "The final snapshot could not be compared with the original target.",
  state_mismatch: "The latest snapshot shows a different result or an unintended change."
};

function unverified(change, reason, error) {
  const detail = error instanceof ManagementError ? error.message + " " : "";
  return { status: "unverified", ...change.result, reason,
    message: detail + verificationMessages[reason] + " Check the current state before trying again." };
}

const articleState = {
  set_article_read: ["readState", command => command.read],
  set_article_starred: ["starred", command => command.starred]
};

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
    preserveReadState: field !== "readState",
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
    preserveReadState: input.readLater,
    audit: { articleId: requested.id, field: "readLater", previous: requested.readLater, current: input.readLater },
    result: { articleId: input.articleId, readLater: input.readLater },
    confirmedDetails: state => {
      const copies = state.laterAtURL(requested.url);
      return { savedArticleId: input.readLater && copies.length === 1 ? copies[0] : null };
    }
  };
}

function plan(input, targets) {
  if (Object.hasOwn(articleState, input.operation)) return articlePlan(input, targets);
  if (input.operation === "set_article_read_later") return laterPlan(input, targets);
  if (["add_feed", "remove_feed", "move_feed", "rename_feed"].includes(input.operation)) return sourcePlan(input, targets);
  if (["create_folder", "rename_folder", "remove_empty_folder", "delete_folder"].includes(input.operation)) return folderPlan(input, targets);
  if (["set_article_tags", "create_tag", "rename_tag", "merge_tags", "delete_tag"].includes(input.operation)) return tagPlan(input, targets);
  throw new ManagementError("unsupported", "This management operation is unavailable.");
}

export function previewTargetEdit(targets, input, management) {
  const change = plan(input, targets);
  const alreadySet = change.reached(targets);
  const enabled = management?.operations.includes(input.operation) ?? false;
  const blocker = enabled && !alreadySet ? management.previewBlocker(change.command) : null;
  const result = { operation: input.operation, status: alreadySet ? "already_set" : "planned",
    writeAvailable: enabled && !blocker, ...(blocker ? { writeUnavailableReason: blocker } : {}), ...change.result,
    ...(alreadySet ? change.confirmedDetails?.(targets) : {}) };
  if (input.operation !== "add_feed" || alreadySet) return result;

  const { account, folder, url, subscriptionFolder } = change.command;
  const feed = { title: url, url };
  if (!folder && subscriptionFolder) {
    return { ...result, opml: renderOPML({ groups: [{ title: subscriptionFolder.name, feeds: [feed] }] }) };
  }
  if (!folder) return { ...result, opml: renderOPML({ feeds: [feed] }) };
  const matches = targets.folders().filter(candidate => candidate.accountId === account.id && sameName(candidate.title, folder.title));
  if (matches.length !== 1) return { ...result, opmlUnavailable: "ambiguous_folder_name" };
  if (!folder.title.trim() || /\p{Cc}/u.test(folder.title) || folder.title.length > 300) {
    return { ...result, opmlUnavailable: "unsupported_folder_name" };
  }
  return { ...result, opml: renderOPML({ groups: [{ title: folder.title, feeds: [feed] }] }) };
}

export function previewLibraryEdit(library, input, management) {
  const result = previewTargetEdit(library.managementTargets(), input, management);
  if (input.operation === "remove_feed") return { ...result, impact: library.feedRemovalImpact(input.feedId) };
  return result;
}

export class ReederManagement {
  #tail = Promise.resolve();
  #pending = 0;
  #lastRefreshRequestedAt = null;
  #lastRefreshBaseline = null;

  constructor(provider, controller, { verificationWaits = [0, 250, 750, 1500], refreshWaits = [250, 650, 1400, 2400] } = {}) {
    this.provider = provider;
    this.controller = controller;
    this.verificationWaits = verificationWaits;
    this.refreshWaits = refreshWaits;
    this.batchJournal = provider.ledger?.batches ?? new BatchJournal();
  }

  get operations() { return this.controller.operations; }
  get busy() { return this.#pending > 0; }

  async capabilities() {
    return this.controller.capabilities?.();
  }

  #validate(command) {
    if (command.steps?.length === 0) throw new ManagementError("empty_tag", "This Reeder tag has no addressable articles.");
    for (const item of command.steps ?? [command]) this.controller.validate?.(item);
  }

  previewBlocker(command) {
    try {
      this.#validate(command);
      return null;
    } catch (error) {
      if (error instanceof ManagementError && ["not_dispatched", "empty_tag"].includes(error.code)) return error.message;
      throw error;
    }
  }

  async readiness() {
    return this.controller.readiness?.() ?? "unknown";
  }

  perform(input) {
    return this.#enqueue(() => this.#perform(input));
  }

  #enqueue(work) {
    this.#pending++;
    const action = this.#tail.then(work).finally(() => { this.#pending--; });
    this.#tail = action.catch(() => {});
    return action;
  }

  requestRefresh({ waitForAccountSync = true } = {}) {
    return this.#enqueue(async () => {
      const before = waitForAccountSync ? await readSyncSignals(this.provider) : null;
      const result = await this.controller.requestRefresh();
      this.#lastRefreshRequestedAt = new Date().toISOString();
      this.#lastRefreshBaseline = before?.accounts ?? null;
      const accountSync = before ? await observeAccountSync(this.provider, before, this.refreshWaits) : { state: "not_checked" };
      return { ...result, requestedAt: this.#lastRefreshRequestedAt, upstreamCompletion: "unknown", accountSync };
    });
  }

  get canRefresh() { return typeof this.controller.requestRefresh === "function"; }
  get lastRefreshRequestedAt() { return this.#lastRefreshRequestedAt; }
  get lastRefreshBaseline() { return this.#lastRefreshBaseline; }

  batchStatus(id) {
    const batch = this.batchJournal.lookup(id);
    if (!batch) throw new ManagementError("missing_batch", "This batch is no longer available. Check the current state in Reeder.");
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
      throw new ManagementError("request_id_conflict", "This request ID is already associated with different article edits or subscriptions.");
    }
    if (submission.kind === "busy") {
      throw new ManagementError("batch_running", `A Reeder batch is already running. Check batch ${submission.batch.id} first.`);
    }
    if (submission.kind === "existing") return submission.batch;
    const { id } = submission.batch;
    void this.#enqueue(async () => {
      try {
        for (const [index, input] of actions.entries()) {
          this.batchJournal.beginEdit(id, index);
          const result = await this.#batchItem(input);
          this.batchJournal.recordEdit(id, result);
          const stop = result.status === "unverified" ? "unverified_edit" : result.stopReason;
          if (stop && index + 1 < actions.length) {
            this.batchJournal.finish(id, stop);
            return;
          }
        }
        this.batchJournal.finish(id);
      } catch (error) {
        try {
          this.batchJournal.finish(id, "interrupted");
        } finally {
          console.error("Reeder batch stopped while recording progress.", error.code ?? "journal_error");
        }
      }
    });
    return submission.batch;
  }

  async #batchItem(input, previewTargets) {
    const { operation, articleId } = input;
    const identity = { operation, ...(articleId ? { articleId } : {}), ...(input.url ? { url: input.url } : {}),
      ...(input.tagId ? { tagId: input.tagId } : {}) };
    try {
      if (!previewTargets) return { ...identity, ...await this.#perform({ ...input, batch: true }) };
      const change = this.#prepare(input, previewTargets);
      const alreadySet = change.reached(previewTargets);
      if (!alreadySet) this.#validate(change.command);
      return { ...identity, status: alreadySet ? "already_set" : "planned", ...change.result,
        ...(alreadySet ? change.confirmedDetails?.(previewTargets) : {}) };
    } catch (error) {
      return { ...identity, status: "rejected", message: error.message,
        ...(error instanceof ManagementError && error.stopReason ? { stopReason: error.stopReason } : {}) };
    }
  }

  async #verify(change) {
    let result = { verified: false, reason: "snapshot_unavailable" };
    for (const wait of this.verificationWaits) {
      if (wait) await delay(wait);
      let after;
      try {
        after = await this.provider.get({ fresh: true });
      } catch {
        result = { verified: false, reason: "snapshot_unavailable" };
        continue;
      }
      if (after?.status?.stale !== false) {
        result = { verified: false, reason: "snapshot_stale" };
        continue;
      }
      try {
        const latest = after.library.managementTargets();
        if (change.reached(latest)) {
          return { verified: true, latest, capturedAt: after.capturedAt, details: change.confirmedDetails?.(latest) };
        }
        // Only the final, valid readback may authorize a separate read-state
        // repair. A failed later capture invalidates any earlier evidence.
        result = { verified: false, reason: "state_mismatch",
          restoreRead: change.preserveReadState && canRestoreReadState(latest, change.command) };
      } catch {
        result = { verified: false, reason: "verification_failed" };
      }
    }
    return result;
  }

  #prepare(input, targets) {
    if (!this.operations.includes(input.operation)) {
      throw new ManagementError("unsupported", "This Reeder action is not enabled.");
    }
    if (input.operation === "remove_feed" && (input.confirm !== true || !input.confirmUrl)) {
      throw new ManagementError("confirmation_required", "Unsubscribing requires confirmation and the exact current feed URL.");
    }
    if (input.operation === "delete_folder" && input.confirm !== true) {
      throw new ManagementError("confirmation_required", "Deleting a folder requires confirmation of the requested folder.");
    }
    const change = plan(input, targets);
    if (input.expected !== undefined && input.expected !== change.audit?.previous && !change.reached(targets)) {
      throw new ManagementError("precondition", "The current state differs from the expected state. Check the article before editing it.");
    }
    return change;
  }

  #verified(change, before, after, input, dispatchSucceeded) {
    const response = { status: "verified", ...change.result, ...after.details };
    if (dispatchSucceeded && (change.audit || change.tagAudit) && before.capturedAt && after.capturedAt) {
      try {
        this.provider.ledger?.verified(change.audit ?? change.tagAudit(after.latest), before.capturedAt, after.capturedAt);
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
    if (change.step) return this.#editTagGroup(input, change, before);
    return this.#dispatch(input, change, before);
  }

  async #editTagGroup(input, change, before) {
    const { steps } = change.command;
    // Reject unusable members before any UI interaction. Rebuild the picker
    // plan from a fresh catalog after each verified article change.
    this.#validate(change.command);
    let completed = 0;
    let snapshot = before;
    try {
      for (const [index] of steps.entries()) {
        const step = change.step(snapshot.library.managementTargets(), index);
        const result = await this.#dispatch(input, step, snapshot);
        if (result.status !== "verified") {
          return { status: "unverified", ...change.result, completed, reason: result.reason, message: result.message };
        }
        completed++;
        if (completed < steps.length) {
          snapshot = await this.provider.get({ fresh: true });
          if (snapshot.status.stale) throw new ManagementError("stale", "The next article could not be checked against a current snapshot.");
        }
      }
      const after = await this.#verify(change);
      if (after.verified) return this.#verified(change, before, after, input, true);
      return { ...unverified(change, after.reason), completed };
    } catch (error) {
      if (!completed) throw error;
      return { status: "unverified", ...change.result, completed,
        message: error instanceof ManagementError ? error.message : "Tag editing stopped before the next article could be checked." };
    }
  }

  async #dispatch(input, change, before) {
    let actionError;
    try {
      await this.controller.execute(change.command);
    } catch (error) {
      if (error instanceof ManagementError && error.code === "not_dispatched") throw error;
      actionError = error;
    }

    let result = await this.#verify(change);
    if (result.verified) return this.#verified(change, before, result, input, !actionError);
    if (result.restoreRead && this.controller.restoreReadingState) {
      try {
        await this.controller.restoreReadingState(change.command);
      } catch (error) {
        actionError ??= error;
      }
      result = await this.#verify(change);
      if (result.verified) return this.#verified(change, before, result, input, !actionError);
    }

    return unverified(change, result.reason, actionError);
  }
}
