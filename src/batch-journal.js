import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";

const ownerId = randomUUID();

function ownerIsRunning(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if (error.code === "ESRCH") return false;
    if (error.code === "EPERM") return true;
    throw error;
  }
}

function serializeActions(actions) {
  return JSON.stringify(actions.map(action =>
    Object.fromEntries(Object.keys(action).sort().map(key => [key, action[key]]))));
}

function status(row) {
  return {
    id: row.id, state: row.state, total: JSON.parse(row.actions).length, results: JSON.parse(row.results),
    ...(row.stop_reason ? { stopReason: row.stop_reason } : {})
  };
}

export class BatchJournal {
  constructor(database = new DatabaseSync(":memory:")) {
    this.database = database;
    database.exec(`
      CREATE TABLE IF NOT EXISTS article_batches (
        id TEXT PRIMARY KEY, request_id TEXT UNIQUE,
        owner_pid INTEGER NOT NULL, owner_id TEXT NOT NULL, state TEXT NOT NULL,
        actions TEXT NOT NULL, results TEXT NOT NULL,
        active_index INTEGER, stop_reason TEXT
      );
      CREATE UNIQUE INDEX IF NOT EXISTS one_running_article_batch
        ON article_batches(state) WHERE state = 'running';
    `);
    this.find = database.prepare("SELECT * FROM article_batches WHERE id = ?");
    this.findRequest = database.prepare("SELECT * FROM article_batches WHERE request_id = ?");
    this.running = database.prepare("SELECT * FROM article_batches WHERE state = 'running'");
    this.insert = database.prepare(`
      INSERT INTO article_batches (id, request_id, owner_pid, owner_id, state, actions, results)
      VALUES (?, ?, ?, ?, 'running', ?, '[]')
    `);
    this.startEdit = database.prepare(`
      UPDATE article_batches SET active_index = ? WHERE id = ? AND state = 'running' AND owner_id = ?
    `);
    this.finishEdit = database.prepare(`
      UPDATE article_batches SET results = ?, active_index = NULL WHERE id = ? AND state = 'running' AND owner_id = ?
    `);
    this.finishBatch = database.prepare(`
      UPDATE article_batches SET state = 'finished', results = ?, active_index = NULL, stop_reason = ?
      WHERE id = ? AND state = 'running'
    `);
  }

  #recover(row) {
    if (row?.state === "running" && (row.owner_pid === process.pid
      ? row.owner_id !== ownerId : !ownerIsRunning(row.owner_pid))) {
      this.finish(row.id, "interrupted");
      return this.find.get(row.id);
    }
    return row;
  }

  lookup(id) {
    const row = this.#recover(this.find.get(id));
    return row ? status(row) : null;
  }

  submit(actions, requestId) {
    const payload = serializeActions(actions);
    this.database.exec("BEGIN IMMEDIATE");
    try {
      const active = this.#recover(this.running.get());
      const existing = requestId ? this.findRequest.get(requestId) : null;
      let result;
      if (existing) {
        result = existing.actions === payload
          ? { kind: "existing", batch: status(existing) }
          : { kind: "conflict" };
      } else if (active?.state === "running") {
        result = { kind: "busy", batch: status(active) };
      } else {
        const id = randomUUID();
        this.insert.run(id, requestId ?? null, process.pid, ownerId, payload);
        result = { kind: "created", batch: status(this.find.get(id)) };
      }
      this.database.exec("COMMIT");
      return result;
    } catch (error) {
      this.database.exec("ROLLBACK");
      throw error;
    }
  }

  beginEdit(id, index) {
    if (this.startEdit.run(index, id, ownerId).changes !== 1) {
      throw new Error("The Reeder batch was interrupted before this edit.");
    }
  }

  recordEdit(id, result) {
    const row = this.find.get(id);
    const results = [...JSON.parse(row.results), result];
    if (this.finishEdit.run(JSON.stringify(results), id, ownerId).changes !== 1) {
      throw new Error("The Reeder batch could not record this edit.");
    }
  }

  finish(id, reason = null) {
    const row = this.find.get(id);
    if (row?.state !== "running") return;
    const actions = JSON.parse(row.actions);
    const results = JSON.parse(row.results);
    for (let index = results.length; index < actions.length; index++) {
      const { articleId, tagId, operation, url } = actions[index];
      const interruptedEdit = index === row.active_index;
      results.push({
        ...(articleId ? { articleId } : {}), ...(url ? { url } : {}), ...(tagId ? { tagId } : {}), operation,
        status: interruptedEdit ? "unverified" : "not_started",
        message: interruptedEdit ? "Check Reeder before retrying this interrupted edit." : "The batch stopped before this edit."
      });
    }
    this.finishBatch.run(JSON.stringify(results), reason, id);
  }
}
