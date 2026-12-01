// 用这个文件试一下：把光标放在 format_record 上，连按两次 Ctrl+Shift+R。
// 试着把 verbose 拖到最前面，再点「应用修改」。

#include <string>

struct Record {
    std::string name;
    int score;
};

std::string format_record(const Record &record, int indent, bool verbose) {
    std::string out(static_cast<std::size_t>(indent), ' ');
    out += record.name;
    if (verbose) {
        out += " score=" + std::to_string(record.score);
    }
    return out;
}

int main() {
    Record alice{"alice", 42};
    Record bob{"bob", 7};

    auto first = format_record(alice, 2, true);
    auto second = format_record(bob, 0, false);
    auto third = format_record(format_record(alice, 1, false), 4, true);
    return first.empty() ? 1 : 0 + static_cast<int>(second.size() + third.size());
}
