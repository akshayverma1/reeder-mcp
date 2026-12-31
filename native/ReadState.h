#pragma once

#include <cstdint>

namespace reeder {
enum class ReadState { unknown, unread, read };

// The same UI transition produced 1 -> 9 -> 1 and 1 -> 19 -> 1.
// If all unread slots in the same active feed are already accounted for,
// an unfamiliar positive value cannot describe another unread article.
constexpr ReadState readState(std::int64_t flag, std::int64_t listedUnread = -1,
                              std::int64_t countedUnread = -1)
{
    switch (flag) {
        case 1: return ReadState::unread;
        case 0: case 3: case 7: case 9: case 19: case 32: return ReadState::read;
        default: return flag > 1 && listedUnread >= 0 && listedUnread == countedUnread
            ? ReadState::read : ReadState::unknown;
    }
}
}
