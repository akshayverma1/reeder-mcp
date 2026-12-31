import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { setTimeout as delay } from "node:timers/promises";
import { ManagementError } from "./management.js";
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
            throw new ManagementError(code, result.message || "Reeder did not accept the operation.");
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

export class NativeReederController {
  operations = [...Object.keys(fields), "add_feed"];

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

  requestRefresh() {
    return this.control({ command: "sync" });
  }

  supports(command) {
    if (command.operation !== "add_feed") return this.operations.includes(command.operation);
    return command.folder === null && command.account?.service === "Feeds" &&
      command.account.title === "Feeds" && command.url.startsWith("https://");
  }

  validate(command) {
    if (command.operation === "add_feed") {
      if (!this.supports(command)) {
        throw new ManagementError("not_dispatched", "Automatic subscribing needs a direct HTTPS feed at the top level of Reeder’s built-in Feeds account.");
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
    this.validate(command);
    if (command.operation === "add_feed") {
      if (!await this.verifyFeed(command.url)) {
        throw new ManagementError("not_dispatched", "Use a reachable public RSS or Atom URL that returns the feed directly. Check the website subscription preview for the final feed URL.");
      }
      await this.control({ command: "subscribe_feed", value: command.url });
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
