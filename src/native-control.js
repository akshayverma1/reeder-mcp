import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { setTimeout as delay } from "node:timers/promises";
import { ManagementError, validTitle } from "./edit-guards.js";
import { isExactPublicFeed } from "./publisher.js";

const run = promisify(execFile);

export function nativeControl(app) {
  return async (request, { timeoutMs = 12_000 } = {}) => {
    const directory = await mkdtemp(join(tmpdir(), "reeder-control-"));
    try {
      const input = join(directory, "request");
      const output = join(directory, "reply");
      const diagnostic = join(directory, "diagnostic");
      await writeFile(input, JSON.stringify(request), { mode: 0o600 });
      await writeFile(output, "", { mode: 0o600 });
      await writeFile(diagnostic, "", { mode: 0o600 });
      await run("/usr/bin/open", [
        "-g", "-n", "--stdin", input, "--stdout", output, "--stderr", diagnostic, app, "--args", "--ui"
      ], { timeout: Math.min(5000, timeoutMs) });
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        const response = await readFile(output, "utf8");
        if (response.endsWith("\n")) {
          let result;
          try { result = JSON.parse(response); }
          catch { throw new ManagementError("control_failed", "Reeder control returned an invalid response."); }
          if (!result.ok) {
            const code = ["permission", "closed", "locked", "not_active", "changed", "unsupported_action",
              "action_unavailable", "unsupported_input"].includes(result.code) ? "not_dispatched" : "control_failed";
            const stopReason = result.code === "locked" ? "screen_locked" :
              result.code === "permission" ? "permission_required" : undefined;
            throw new ManagementError(code, result.message || "Reeder did not accept the operation.", { stopReason });
          }
          return result;
        }
        await delay(100);
      }
      throw new ManagementError("control_timeout", "Reeder control timed out. Check Reeder before repeating the operation.");
    } catch (error) {
      if (error instanceof ManagementError) throw error;
      throw new ManagementError("control_failed", "The installed Reeder control helper could not complete the request.");
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  };
}

const fields = {
  set_article_read: "read",
  set_article_starred: "starred",
  set_article_read_later: "readLater"
};

const tagActions = ["set_article_tags", "create_tag", "rename_tag", "delete_tag", "merge_tags"];
const sidebarActions = ["move_feed", "rename_feed", "remove_feed", "rename_folder", "remove_empty_folder", "delete_folder"];

function supportsTagEdit(command) {
  if (command.steps) return command.steps.length > 0 && command.steps.every(supportsTagEdit);
  const { article, tagEdit, isLater, account, uniqueURL } = command;
  if (!article?.url || !uniqueURL || article.readState === "unknown" || !tagEdit ||
      account?.service !== (isLater ? "Read Later" : "Feeds")) return false;
  const { catalog, assign, toggle } = tagEdit;
  if (assign !== undefined && !validTitle(assign)) return false;
  if (catalog.length > 250 || !catalog.every(validTitle) ||
      new Set(catalog.map(s => s.normalize("NFC").toLowerCase())).size !== catalog.length) return false;
  if (!toggle.length) return assign !== undefined;
  if (toggle.length > 40 || !toggle.every(s => catalog.includes(s))) return false;
  const sorted = [...catalog].sort((a, b) => a.toLowerCase() < b.toLowerCase() ? -1 : 1);
  const natural = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });
  return sorted.every((name, i) => i === 0 || natural.compare(sorted[i - 1], name) < 0);
}

export class NativeReederController {
  operations = [...Object.keys(fields), "add_feed", "create_folder", ...tagActions, ...sidebarActions];
  #sidebarState = "unknown";

  constructor(app, control = nativeControl(app), verifyFeed = isExactPublicFeed) {
    this.control = control;
    this.verifyFeed = verifyFeed;
  }

  async readiness() {
    try {
      const { state } = await this.control({ command: "write_readiness" }, { timeoutMs: 2500 });
      return ["ready", "screen_locked", "permission_required", "reeder_closed", "reeder_hidden", "window_closed",
        "dialog_blocking", "multiple_windows", "window_unrecognized"].includes(state)
        ? state
        : "unknown";
    } catch {
      return "unknown";
    }
  }

  async capabilities() {
    try {
      const result = await this.control({ command: "write_capabilities" }, { timeoutMs: 3000 });
      this.#sidebarState = result.sidebar === true ? "available" :
        result.sidebar === false ? "event_access_required" : "unknown";
    } catch {
      this.#sidebarState = "unknown";
    }
    return { sidebar: this.#sidebarState, sidebarTools: sidebarActions };
  }

  requestRefresh() {
    return this.control({ command: "sync" });
  }

  supports(command) {
    if (command.sidebar) {
      const { catalog, siblings, title, assign } = command.sidebar;
      return this.#sidebarState === "available" && !command.blocked &&
        command.account.service === "Feeds" && command.account.title === "Feeds" && validTitle(title) &&
        catalog.length <= 250 && catalog.every(validTitle) && siblings.length <= 1000 &&
        (assign === undefined || validTitle(assign));
    }
    if (sidebarActions.includes(command.operation)) return false;
    if (tagActions.includes(command.operation)) return supportsTagEdit(command);
    if (command.operation === "create_folder") return false;
    if (command.operation !== "add_feed") return this.operations.includes(command.operation);
    const choice = command.subscriptionFolder;
    return command.account?.service === "Feeds" && command.account.title === "Feeds" &&
      command.url.startsWith("https://") && !command.ambiguousFolder &&
      (!command.folder || (choice?.name === command.folder.title && command.folder.accountId === command.account.id)) &&
      (!choice || (validTitle(choice.name) && Number.isInteger(choice.count) && choice.count >= 0 && choice.count <= 250));
  }

  validate(command) {
    if (command.sidebar) {
      if (command.blocked) throw new ManagementError("not_dispatched", command.blocked);
      if (this.#sidebarState !== "available") {
        throw new ManagementError("not_dispatched", "The Reeder helper cannot open sidebar menus with its current macOS access. No edit was attempted.");
      }
      if (!this.supports(command)) {
        throw new ManagementError("not_dispatched", "This sidebar edit requires the built-in Feeds account and unambiguous names.");
      }
      return;
    }
    if (tagActions.includes(command.operation)) {
      if (!command.article && command.operation === "create_tag") {
        throw new ManagementError("not_dispatched", "Choose the first article for this tag. Reeder hides tags without articles.");
      }
      if (!command.tagEdit || !supportsTagEdit(command)) {
        throw new ManagementError("not_dispatched", "Tag editing needs a unique article URL, a known read state, and an unambiguous tag list in Feeds or Read Later.");
      }
      return;
    }
    if (command.operation === "create_folder") {
      throw new ManagementError("not_dispatched", "Choose a first feed for the folder. Reeder hides folders without subscriptions.");
    }
    if (command.operation === "add_feed") {
      if (!this.supports(command)) {
        throw new ManagementError("not_dispatched", "Automatic subscribing needs a direct HTTPS feed in the built-in Feeds account and an unambiguous folder name or top level.");
      }
      return;
    }
    const field = fields[command.operation];
    const { article, wanted, isLater } = command;
    const navigationReference = field === "read" ? command.navigationReference : null;
    if (!field || typeof wanted !== "boolean") {
      throw new ManagementError("not_dispatched", "Reeder requires a supported article action and a Boolean desired state.");
    }
    if (!article.url || (!command.uniqueURL && !navigationReference)) {
      throw new ManagementError("not_dispatched", field === "read"
        ? "Reeder could not verify navigation to this exact article ID."
        : "Reeder could not identify a unique article with this URL in the requested collection.");
    }
    if (field !== "read" && article.readState === "unknown" && !(field === "readLater" && !wanted)) {
      throw new ManagementError("not_dispatched", "Reeder does not expose the current read state of this article.");
    }
  }

  async execute(command) {
    if (command.sidebar) await this.capabilities();
    this.validate(command);
    if (command.sidebar) {
      await this.control({ command: "edit_sidebar", sidebar: command.sidebar }, { timeoutMs: 30_000 });
      return;
    }
    if (command.tagEdit) {
      const { article, tagEdit, isLater } = command;
      await this.control({
        command: "edit_article", articleId: article.id, value: article.url, field: "tags",
        originalRead: article.readState === "read", isLater, tagEdit
      }, { timeoutMs: 20_000 });
      return;
    }
    if (command.operation === "add_feed") {
      if (!await this.verifyFeed(command.url)) {
        throw new ManagementError("not_dispatched", "Use a reachable public RSS or Atom URL that returns the feed directly. Check the website subscription preview for the final feed URL.");
      }
      await this.control({ command: command.subscriptionFolder ? "subscribe_in_folder" : "subscribe_feed", value: command.url,
        ...(command.subscriptionFolder ? { subscriptionFolder: command.subscriptionFolder } : {}) }, { timeoutMs: 20_000 });
      return;
    }
    const field = fields[command.operation];
    const { article, wanted, isLater } = command;
    const navigationReference = field === "read" ? command.navigationReference : null;
    await this.control({
      command: "edit_article", articleId: article.id, value: article.url, field, desired: wanted, isLater,
      originalRead: article.readState === "unknown" ? undefined : article.readState === "read",
      ...(navigationReference ? { navigationReference } : {})
    });
  }

  async restoreReadingState(command) {
    await this.control({
      command: "reconcile_article_read", articleId: command.article.id, value: command.article.url,
      desired: command.article.readState === "read", isLater: command.isLater
    });
  }
}
