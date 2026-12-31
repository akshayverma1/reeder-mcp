export class ManagementError extends Error {
  constructor(code, message, { stopReason } = {}) {
    super(message);
    this.name = "ManagementError";
    this.code = code;
    this.stopReason = stopReason;
  }
}

export function present(target, label) {
  if (!target) throw new ManagementError("missing_target", `${label} was not found in Reeder's latest snapshot.`);
  return target;
}

export function sameMembers(actual, expected) {
  const members = new Set(actual);
  const wanted = new Set(expected);
  return members.size === wanted.size && [...wanted].every(id => members.has(id));
}

function sameArticle(current, previous) {
  return current && current.id === previous.id && current.url === previous.url &&
    current.accountId === previous.accountId && current.feedId === previous.feedId;
}

export function canRestoreReadState(state, { article, isLater }) {
  if (article.readState === "unknown" || !article.url) return false;
  const current = state.article(article.id);
  if (!sameArticle(current, article) || current.readState === article.readState) return false;
  const matches = state.articlesAtURL(article.url, isLater);
  return matches.length === 1 && matches[0] === article.id;
}

export function preservesArticle(current, previous, field) {
  return sameArticle(current, previous) &&
    (field === "readState" || current.readState === previous.readState) &&
    (field === "starred" || current.starred === previous.starred) &&
    (field === "readLater" || current.readLater === previous.readLater) &&
    (field === "tags" || sameMembers(current.tagIds, previous.tagIds));
}

export function sameName(left, right) {
  return left.normalize("NFC").trim().toLowerCase() === right.normalize("NFC").trim().toLowerCase();
}

export const validTitle = title => typeof title === "string" && title.length > 0 && title.length <= 120 &&
  title.trim() === title && !/\p{Cc}/u.test(title);
