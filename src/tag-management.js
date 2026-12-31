import { ManagementError, present, preservesArticle, sameMembers, sameName } from "./edit-guards.js";
import { isReadLaterAccount } from "./library.js";

const tagsFor = (state, accountId) => state.tags().filter(t => t.accountId === accountId);
const matches = (state, accountId, name) => tagsFor(state, accountId).filter(t => sameName(t.title, name));

function exactName(state, accountId, name) {
  const found = matches(state, accountId, name);
  if (found.length > 1 || (found.length && found[0].title !== name)) {
    throw new ManagementError("duplicate_tag", "A tag with this name already exists in the account.");
  }
  return found[0] ?? null;
}

function resolveArticle(requested, accountId, state) {
  if (requested.accountId === accountId) return requested;
  if (!isReadLaterAccount(accountId) || isReadLaterAccount(requested.accountId)) {
    throw new ManagementError("wrong_account", "The article and tags belong to different accounts.");
  }
  const copies = state.laterAtURL(requested.url).map(state.article).filter(copy => copy?.accountId === accountId);
  if (copies.length > 1) {
    throw new ManagementError("ambiguous_target", "More than one Read Later item uses this URL. Use the saved article ID.");
  }
  if (!copies.length) throw new ManagementError("read_later_required", "Save the article in the tags' Read Later account before tagging it.");
  return copies[0];
}

function tagMembershipPlan(input, state) {
  const requested = present(state.article(input.articleId), "Article");
  const add = new Set(input.addTagIds);
  const remove = new Set(input.removeTagIds);
  const name = input.newName;
  if ((!name && !add.size && !remove.size) || [...add].some(id => remove.has(id))) {
    throw new ManagementError("invalid_tags", "Specify tags to add or remove. Each tag may appear in only one list.");
  }
  const tags = [...add, ...remove].map(id => present(state.tag(id), "Tag"));
  const accountId = input.accountId ?? tags[0]?.accountId;
  const account = present(state.account(accountId), "Account");
  if (tags.some(tag => tag.accountId !== accountId)) {
    throw new ManagementError("wrong_account", "Choose tags from one Reeder account for each edit.");
  }
  const article = resolveArticle(requested, accountId, state);
  const catalog = tagsFor(state, accountId);
  const isLater = isReadLaterAccount(article.accountId);
  const relatedIds = article.url ? [...state.articlesAtURL(article.url, false), ...state.articlesAtURL(article.url, true)] : [];
  const peers = relatedIds.filter(id => id !== article.id).map(state.article);
  const wanted = [...new Set([...article.tagIds.filter(id => !remove.has(id)), ...add])];
  const added = wanted.filter(id => !article.tagIds.includes(id));
  const removed = article.tagIds.filter(id => !wanted.includes(id));
  // Use the text field for a new name or an isolated assignment. Confirming
  // an existing name after deselecting another row can close the picker
  // without applying the transfer. Stage existing rows together and Save.
  const single = !name && added.length === 1 && !removed.length;
  const assign = name ?? (single ? state.tag(added[0]).title : undefined);
  const toggle = [...removed, ...(single ? [] : added)].map(id => state.tag(id).title);
  const findNew = after => {
    const found = name ? matches(after, accountId, name) : [];
    return found.length === 1 && found[0].title === name ? found[0] : null;
  };
  return {
    command: { operation: input.operation, article, account, isLater, tags,
      uniqueURL: state.articlesAtURL(article.url, isLater).length === 1,
      tagEdit: { catalog: catalog.map(t => t.title), toggle, assign }
    },
    reached: after => {
      const current = after.article(article.id);
      const created = findNew(after);
      if (name && (!created || !sameMembers(created.articleIds, [article.id]))) return false;
      if (!preservesArticle(current, article, "tags") || !sameMembers(current.tagIds, created ? [...wanted, created.id] : wanted) ||
          !peers.every(peer => preservesArticle(after.article(peer.id), peer))) return false;
      // Verify all existing associations. Reeder unlists a tag when its last
      // member is removed, although the backing record may survive.
      if (tagsFor(after, accountId).some(t => t.id !== created?.id && !state.tag(t.id))) return false;
      return catalog.every(tag => {
        const updated = after.tag(tag.id);
        const members = new Set(tag.articleIds);
        if (remove.has(tag.id)) members.delete(article.id);
        if (add.has(tag.id)) members.add(article.id);
        if (!updated) return removed.includes(tag.id) && !members.size;
        return updated.title === tag.title && updated.accountId === accountId && sameMembers(updated.articleIds, members);
      });
    },
    preserveReadState: true,
    tagAudit: after => ({ articleId: article.id, field: "tagIds", previous: [...article.tagIds].sort(),
      current: [...after.article(article.id).tagIds].sort() }),
    result: { articleId: requested.id, savedArticleId: isLater ? article.id : null, previousTagIds: article.tagIds,
      tagIds: wanted, addedTagIds: added, removedTagIds: removed },
    confirmedDetails: after => {
      const created = findNew(after);
      return created ? { tagId: created.id, tagIds: [...wanted, created.id], addedTagIds: [...added, created.id] } : {};
    }
  };
}

function createTag(input, state) {
  const { accountId, title, articleId } = input;
  const account = present(state.account(accountId), "Account");
  const existing = exactName(state, accountId, title);
  const result = { accountId, title, existingTagId: existing?.id ?? null };
  if (!articleId) {
    return {
      command: { operation: "create_tag", account, title },
      reached: () => !!existing,
      result: { ...result, firstArticleRequired: !existing }
    };
  }
  const change = tagMembershipPlan({ operation: "create_tag", accountId, articleId,
    ...(existing ? { addTagIds: [existing.id] } : { newName: title }) }, state);
  return { ...change, result: { ...change.result, ...result, ...(existing ? { tagId: existing.id } : {}) } };
}

export function tagPlan(input, state) {
  if (input.operation === "set_article_tags") return tagMembershipPlan(input, state);
  if (input.operation === "create_tag") return createTag(input, state);
  const { operation, tagId } = input;
  const tag = present(state.tag(tagId), "Tag");
  const { accountId } = tag;
  const account = present(state.account(accountId), "Account");
  const rename = operation === "rename_tag";
  const destination = operation === "merge_tags" ? present(state.tag(input.intoTagId), "Destination tag") : null;
  if (destination && (destination.id === tag.id || destination.accountId !== accountId)) {
    throw new ManagementError("invalid_destination", "Choose a different tag in the same account.");
  }
  if (rename && input.title !== tag.title && matches(state, accountId, input.title).length) {
    throw new ManagementError("duplicate_tag", "A tag with this name already exists in the account.");
  }
  const members = [...new Set(tag.articleIds)];
  const initial = destination?.articleIds ?? [];
  const union = [...new Set([...members, ...initial])];
  const articles = union.map(id => present(state.article(id), "Tagged article"));
  if (articles.some(article => article.accountId !== accountId)) {
    throw new ManagementError("wrong_account", "This tag references an article outside its account.");
  }
  const destinationTitle = rename ? input.title : destination?.title;
  const target = after => {
    if (destination) return after.tag(destination.id);
    if (!rename) return null;
    const found = matches(after, accountId, input.title);
    return found.length === 1 ? found[0] : null;
  };
  const result = { tagId, title: rename ? input.title : tag.title, articleCount: members.length,
    ...(rename ? { previousTitle: tag.title } : {}),
    ...(destination ? { intoTagId: destination.id, resultingArticleCount: union.length } : {}) };
  const noChange = rename && tag.title === input.title;
  // Reeder's built-in accounts derive a tag ID from its name. A rename is
  // a verified transfer to a new name, with the old tag unlisted at the end.
  function step(after, index) {
    const source = after.tag(tagId);
    const dest = target(after);
    const expectedDestination = [...initial, ...members.slice(0, index)];
    if (source?.accountId !== accountId || source.title !== tag.title ||
        !sameMembers(source.articleIds, members.slice(index)) ||
        (destination && dest?.id !== destination.id) ||
        (rename && index === 0 && dest) ||
        (destinationTitle && index > 0 && !dest) ||
        (dest && (dest.title !== destinationTitle || dest.accountId !== accountId ||
          !sameMembers(dest.articleIds, expectedDestination))) ||
        !preservesArticle(after.article(members[index]), articles[index])) {
      throw new ManagementError("changed", "Tag membership changed during the edit. Review the current tags before continuing.");
    }
    return tagMembershipPlan({ operation: "set_article_tags", articleId: members[index],
      removeTagIds: [tag.id], addTagIds: dest ? [dest.id] : [], newName: rename && !dest ? input.title : undefined }, after);
  }
  const steps = members.map(articleId => tagMembershipPlan({ operation: "set_article_tags", articleId,
    removeTagIds: [tag.id], addTagIds: destination ? [destination.id] : [], newName: rename ? input.title : undefined }, state).command);
  return {
    command: { operation, tag, destination, account, steps },
    step,
    reached: after => {
      if (noChange) return after.tag(tagId)?.title === input.title;
      if (after.tag(tagId)) return false;
      const dest = target(after);
      if (destinationTitle && (dest?.title !== destinationTitle || dest.accountId !== accountId ||
          !sameMembers(dest.articleIds, union))) return false;
      return articles.every(previous => {
        const current = after.article(previous.id);
        const wanted = previous.tagIds.filter(id => id !== tag.id);
        if (dest) wanted.push(dest.id);
        return preservesArticle(current, previous, "tags") && sameMembers(current.tagIds, wanted);
      });
    },
    result,
    confirmedDetails: after => rename ? { resultingTagId: target(after).id } : {}
  };
}
