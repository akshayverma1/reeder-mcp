#import "RealmSnapshot.h"
#include <realm/group.hpp>
#include <realm/link_view.hpp>
#include <cmath>
#include <stdexcept>

namespace {
using realm::ConstTableRef;

ConstTableRef table(const realm::Group& group, const char *name)
{
    auto result = group.get_table(name);
    if (!result) throw std::runtime_error(std::string("Missing Realm table ") + name);
    return result;
}

size_t column(ConstTableRef table, const char *name, realm::DataType expected)
{
    const size_t index = table->get_column_index(name);
    if (index == realm::npos || table->get_column_type(index) != expected)
        throw std::runtime_error(std::string("Missing or incompatible Realm column ") + name);
    return index;
}

NSString *text(realm::StringData value)
{
    if (!value.size()) return @"";
    NSString *result = [[NSString alloc] initWithBytes:value.data()
                                               length:value.size()
                                             encoding:NSUTF8StringEncoding];
    if (!result) throw std::runtime_error("A Realm string is not valid UTF-8");
    return result;
}

id linkID(ConstTableRef source, size_t link, size_t row, ConstTableRef target, size_t targetID)
{
    if (source->is_null_link(link, row)) return NSNull.null;
    const size_t targetRow = source->get_link(link, row);
    if (targetRow >= target->size()) throw std::runtime_error("Realm link points outside its target table");
    return text(target->get_string(targetID, targetRow));
}

id dateValue(double value)
{
    if (!std::isfinite(value)) throw std::runtime_error("Realm date is not finite");
    return value == 0 ? NSNull.null : @(value);
}

struct StreamMetadata {
    NSDictionary<NSString *, NSString *> *titles;
    NSSet<NSString *> *listedFeeds;
};

StreamMetadata readStreams(const realm::Group& group)
{
    const auto streams = table(group, "class_Stream");
    const size_t idColumn = column(streams, "id", realm::type_String);
    const size_t titleColumn = column(streams, "title", realm::type_String);
    const size_t typeColumn = column(streams, "representedObjectType", realm::type_String);
    const size_t listedColumn = column(streams, "listed", realm::type_Bool);
    auto titles = [NSMutableDictionary<NSString *, NSString *> dictionary];
    auto listedFeeds = [NSMutableSet<NSString *> set];
    for (size_t row = 0; row < streams->size(); ++row) {
        NSString *key = text(streams->get_string(idColumn, row));
        titles[key] = text(streams->get_string(titleColumn, row));
        if (streams->get_bool(listedColumn, row) && [text(streams->get_string(typeColumn, row)) isEqualToString:@"Feed"]) {
            [listedFeeds addObject:key];
        }
    }
    return {titles, listedFeeds};
}

NSDictionary *readLibrary(const realm::Group& group)
{
    const auto metadata = table(group, "metadata");
    if (metadata->size() != 1 || metadata->get_int(column(metadata, "version", realm::type_Int), 0) != 1)
        throw std::runtime_error("Unsupported Reeder application schema");

    auto users = table(group, "class_User");
    auto services = table(group, "class_Service");
    auto feeds = table(group, "class_Feed");
    auto folders = table(group, "class_Folder");
    auto tags = table(group, "class_Tag");
    auto items = table(group, "class_Item");
    const auto streams = readStreams(group);

    const size_t userID = column(users, "id", realm::type_String);
    const size_t userTitle = column(users, "title", realm::type_String);
    const size_t userDeleted = column(users, "deleted", realm::type_Bool);
    const size_t serviceLink = column(users, "service", realm::type_Link);
    const size_t serviceTitle = column(services, "title", realm::type_String);
    auto accounts = [NSMutableArray array];
    for (size_t row = 0; row < users->size(); ++row) {
        if (users->get_bool(userDeleted, row)) continue;
        [accounts addObject:@{
            @"id": text(users->get_string(userID, row)),
            @"title": text(users->get_string(userTitle, row)),
            @"service": linkID(users, serviceLink, row, services, serviceTitle)
        }];
    }

    const size_t feedID = column(feeds, "id", realm::type_String);
    const size_t feedUser = column(feeds, "user", realm::type_Link);
    const size_t feedURL = column(feeds, "url", realm::type_String);
    auto subscriptions = [NSMutableArray array];
    for (size_t row = 0; row < feeds->size(); ++row) {
        NSString *key = text(feeds->get_string(feedID, row));
        // Reeder keeps feed records after unsubscribing so retained articles can still refer to them.
        [subscriptions addObject:@{
            @"id": key, @"accountId": linkID(feeds, feedUser, row, users, userID),
            @"title": streams.titles[key] ?: @"", @"url": text(feeds->get_string(feedURL, row)),
            @"active": @([streams.listedFeeds containsObject:key])
        }];
    }

    const size_t folderID = column(folders, "id", realm::type_String);
    const size_t folderUser = column(folders, "user", realm::type_Link);
    const size_t folderFeeds = column(folders, "feeds", realm::type_LinkList);
    auto collections = [NSMutableArray array];
    for (size_t row = 0; row < folders->size(); ++row) {
        NSString *key = text(folders->get_string(folderID, row));
        auto links = folders->get_linklist(folderFeeds, row);
        auto ids = [NSMutableArray arrayWithCapacity:links->size()];
        for (size_t index = 0; index < links->size(); ++index) {
            const size_t targetRow = links->get(index).get_index();
            if (targetRow >= feeds->size()) throw std::runtime_error("Invalid folder-to-feed link");
            [ids addObject:text(feeds->get_string(feedID, targetRow))];
        }
        [collections addObject:@{
            @"id": key, @"accountId": linkID(folders, folderUser, row, users, userID),
            @"title": streams.titles[key] ?: @"", @"feedIds": ids
        }];
    }

    const size_t itemID = column(items, "id", realm::type_String);
    const size_t tagID = column(tags, "id", realm::type_String);
    const size_t tagUser = column(tags, "user", realm::type_Link);
    const size_t tagItems = column(tags, "descending", realm::type_LinkList);
    auto categories = [NSMutableArray array];
    for (size_t row = 0; row < tags->size(); ++row) {
        NSString *key = text(tags->get_string(tagID, row));
        auto links = tags->get_linklist(tagItems, row);
        auto ids = [NSMutableArray arrayWithCapacity:links->size()];
        for (size_t index = 0; index < links->size(); ++index) {
            const size_t targetRow = links->get(index).get_index();
            if (targetRow >= items->size()) throw std::runtime_error("Invalid tag-to-article link");
            [ids addObject:text(items->get_string(itemID, targetRow))];
        }
        [categories addObject:@{
            @"id": key, @"accountId": linkID(tags, tagUser, row, users, userID),
            @"title": streams.titles[key] ?: @"", @"articleIds": ids
        }];
    }

    const size_t itemUser = column(items, "user", realm::type_Link);
    const size_t itemFeed = column(items, "feed", realm::type_Link);
    const size_t deleted = column(items, "deleted", realm::type_Bool);
    const size_t unread = column(items, "unread", realm::type_Int);
    const size_t starred = column(items, "starred", realm::type_Int);
    const size_t readLater = column(items, "readLater", realm::type_Int);
    const size_t published = column(items, "publishedDate", realm::type_Double);
    const size_t starredDate = column(items, "starredDate", realm::type_Double);
    const size_t title = column(items, "title", realm::type_String);
    const size_t author = column(items, "author", realm::type_String);
    const size_t summary = column(items, "summary", realm::type_String);
    const size_t url = column(items, "link", realm::type_String);
    const size_t fullHTML = column(items, "fullHtmlContent", realm::type_String);
    const size_t fullText = column(items, "fullContent", realm::type_String);
    const size_t html = column(items, "htmlContent", realm::type_String);
    const size_t content = column(items, "content", realm::type_String);
    auto articles = [NSMutableArray arrayWithCapacity:items->size()];
    for (size_t row = 0; row < items->size(); ++row) {
        if (items->get_bool(deleted, row)) continue;
        const auto flag = items->get_int(unread, row);
        // Reeder's native control offered "Mark as Unread" for flags 3, 7 and 32.
        // Flag 7 was also observed after marking the selected article read again.
        const bool isRead = flag == 0 || flag == 3 || flag == 7 || flag == 32;
        NSString *state = flag == 1 ? @"unread" : (isRead ? @"read" : @"unknown");
        [articles addObject:@{
            @"id": text(items->get_string(itemID, row)),
            @"accountId": linkID(items, itemUser, row, users, userID),
            @"feedId": linkID(items, itemFeed, row, feeds, feedID),
            @"pageTitle": text(items->get_string(title, row)),
            @"author": text(items->get_string(author, row)),
            @"summary": text(items->get_string(summary, row)),
            @"url": text(items->get_string(url, row)),
            @"publishedAt": dateValue(items->get_double(published, row)),
            @"starredAt": dateValue(items->get_double(starredDate, row)),
            @"readState": state,
            @"starred": @(items->get_int(starred, row) == 1),
            @"readLater": @(items->get_int(readLater, row) == 1),
            @"fullHtml": text(items->get_string(fullHTML, row)),
            @"fullText": text(items->get_string(fullText, row)),
            @"html": text(items->get_string(html, row)),
            @"body": text(items->get_string(content, row))
        }];
    }
    return @{
        @"accounts": accounts, @"feeds": subscriptions, @"folders": collections,
        @"tags": categories, @"articles": articles
    };
}
}

NSData *ReederReadSnapshot(NSString *path, NSString **failure)
{
    @autoreleasepool {
        try {
            const realm::Group group(path.fileSystemRepresentation, nullptr, realm::Group::mode_ReadOnly);
            NSError *error = nil;
            NSData *json = [NSJSONSerialization dataWithJSONObject:readLibrary(group) options:0 error:&error];
            if (!json) *failure = error.localizedDescription ?: @"Could not serialize decoded Realm.";
            return json;
        } catch (const std::exception& error) {
            *failure = [NSString stringWithUTF8String:error.what()] ?: @"Could not read the Realm snapshot.";
            return nil;
        }
    }
}
