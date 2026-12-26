# Changelog

## 0.8.0

Python 专用支持（第一阶段）：`#` 注释与字符串词法、缩进感知函数解析、`name: type` 签名与 keyword/解包调用处映射、f-string 插值护栏，以及面板 / 宿主 / 跨文件扫描接入；C/C++/TS/JS/Java/C#/Dart 既有行为保持不变。

- **词法（Python）**：新增 `family: 'py'`（`LANGUAGE_TABLE.python = { family: 'py', style: 'py', label: 'Python' }`）。`#` 任意位置起行注释；**禁用 `//` 与 `/*`**（保持 CODE）；单/双引号字符串与三引号多行字符串（`\` 转义跳过；未闭合单/双引号字符串止于未转义换行，`\`+换行仍跨行续接，未闭合三引号到 EOF）；`r/b/f/u/rb/br/fr/rf` 前缀（大小写均可）与引号一起标为 STRING；f-string 整体按 STRING 处理，由护栏层解析插值。
- **解析（Python）**：新增 `style: 'py'`，`parseDeclaration` / `parseParamList` 分派 Python 实现。支持 `def` / `async def`（同行空格/Tab、`(` 紧跟函数名）、`@staticmethod` / `@classmethod` / `@overload` 等装饰器（紧邻同缩进的 `@property` / `cached_property` / `.setter` / `.getter` / `.deleter` 安全失败）、`->` 返回注解、类方法 `qualifier`（不同类同名方法不联动同步，嵌套函数 qualifier 为 `''`）、单行体与按逻辑行缩进栈 / 括号 / 三引号 / 反斜杠续行推进的块体（错位缩进、tab/空格混用、非法 dedent 与缺失缩进 suite 一律 fail-closed，合法嵌套控制流 / 装饰器 / 单行 suite / 列 0 多行续行保持通过）；参数支持 `name`、`name: ann`、`name = default`、`name: ann = default`、`*args` / `**kwargs`（可带注解、禁止默认值，`*args` 后只能接 `**kwargs` 或结束、`**kwargs` 必须最后），新增 `star` 字段。裸 `*` / `/`、解包或非 ASCII 参数、PEP 695 `def f[T]`、参数列表 / 返回注解中的 CODE 反斜杠续行、非法参数顺序等整体 fail-closed，`explainFailure` 给出本地化原因。
- **编辑与调用处**：开启函数改名；参数改名（函数体内引用 + 调用处 `name=` keyword 标签同步，扫描跳过 keyword 标签，`other(a=1)` 的标签不误改而 `x = 1` / `f(x)` / `(x := 1)` / `{x: 1}` 正常识别）；参数类型注解编辑与从无到有插入（`: T`，`*args: T`）；返回类型注解编辑与从无到有插入（` -> T`，清空拒绝）；重排仅普通形参（`self` / `cls` 首参钉死首位且不可删除，尾部连续 `*args` / `**kwargs` 固定在末尾且不可删除，planner 严格校验伪造载荷）；删除普通形参；新增形参（带默认值调用不变；必填插入前导 positional 段末尾、keyword 前、`*args` 吸收实参前，支持零参函数 / `*args` / `**kwargs` 组合）；草稿插在首个 variadic 前；已有默认值不提供编辑；调用列表重建后不保留尾逗号。
- **Python 调用处分类与映射**：新增 `src/core/pyargs.js`：`classifyPyChunks`（positional / keyword / starred / empty / ambiguous；尾空块与尾逗号丢弃；注释块标 ambiguous）、`keywordLabelAt`、`mapPyCallArguments`（前导连续 positional 段重排、keyword 块保持相对顺序、含 starred/ambiguous 块且实参需变化时 skip 原因 `starred-args` / `ambiguous-args`、删除位置实参与同名 keyword 块、新增必填校验、绑定方法调用省略隐式 `self` / `cls`、`*args` 吸收实参泛化、extras 索引兼容 `makeListRegion`）；`collectFStringSpans` / `fstringInterpolationHasIdentifier` 解析 f-string 插值（处理转义花括号、嵌套括号/字符串，失败宁可全当插值区间）；`usage.js` 将 f-string 插值内引用计为参数使用；`initialPreviews`、`buildCallSitePlan`、`planner.js`、`verifyRendered`（`paramTypeShape` 含 `star`，渲染树相邻同偏移插入不被 atom 吞掉）、`previewSignature`、`text.js` 有效块选项、`render.js` 对 `#` 行注释的处理全部接入。
- **宿主 / 面板 / 跨文件**：`workspace-calls.js` 的 `GENERIC_EXTENSIONS.python = ['py']`；`panel.js` boot state 传 `star` 与 `pinned`；QuickPick、调用处 Code Action、relocate 与 `initialPreviews` 对 Python 可用；webview `editor.js` 复用 after 布局并显示 `->` 与空返回注解占位，`params.js` 显示 `*args` / `**kwargs`、pinned 组禁止拖动与键盘移动、草稿采用 `name : type = default` 布局。
- **安全与已知限制**：本地函数 / 参数改名若会漏改 f-string 插值内同名标识符则 fail-closed 并报告行号；远程 `.py` 文件 f-string 内的调用/引用不作静态改写；`**kw` 字典键不改写；已有默认值不提供编辑；参数列表/返回注解中的反斜杠续行安全失败；Python 仅做跨文件调用处扫描（不参与跨文件声明同步或 import 绑定）。
- **验收修复（P1 / P2 / P3）**：未闭合单/双引号及带前缀字符串止于未转义换行，不再吞掉后续 `def`（`\`+换行续行仍保持同一 STRING；未闭合三引号仍到 EOF）；块体解析增加逻辑行缩进栈校验，修复 tab/空格混用或错位缩进被截断/接受的问题，非法缩进声明整体 fail-closed 且不进入 `listDeclarations` / planner；README 中 PEP 695 泛型示例改为 `def f[T] (…)`（方括号与圆括号之间留空格），避免行内代码被 vsce 误改写为 GitHub 链接。
- **审查修复（高-1 / 高-2 / 中-1 / 低-1~低-5）**：
  - **高-1 f-string 调用护栏**：实参结构变化（删除形参、非恒等 permutation 重排、新增必填 / 带 `callArg` 形参）时，全文件 f-string 插值内出现 `函数名(` 调用形态即 fail-closed 并报行号；参数改名或删除时，插值内同时出现调用形态与旧参数名（如 `f"{f(a=1)}"` keyword 实参）也 fail-closed。仅改注解/返回注解、新增带默认值形参、模块级普通变量插值不拦截；函数体内原有 f-string 参数改名护栏保持（扫描范围收紧到函数体）。新增 en/zh 对齐错误键 `core.plan.pyFstringCall`。
  - **高-2 / 低-4 参数改名与 usage**：Python 参数改名（主声明与联动声明）扫描范围限定为函数体，仅保留 `.` 成员访问与 keyword 标签跳过，`:` 不再视为成员访问——切片上界 `items[start:end]`、紧凑字典 `{"k":x}`、`lambda q:x`、单行 suite `if c:x` 均正确改名；header 注解 / 默认值 / 返回注解按 Python 外层作用域语义不再被参数改名改写，usage 也不再把 header 引用计为体内使用（删除确认与改名语义一致）。`usage.js` 同步调整。
  - **中-1 完整作用域链**：解析器改用前向逻辑行缩进栈计算完整作用域链（`scopeKey` + `qualifier`）：嵌套类 `A.C.` vs `B.C.`、函数内局部类 `f.C.` vs `g.C.`、不同外层函数内同名嵌套函数均可区分，不再错误联动同步；`if`/`for`/`with`/`try`/`match` 等控制流块透明，同一类/同一函数内（含 `if/else` 分支重复 `def`）仍联动；`syntax: 'method'` 仅直接处于类作用域时为 true，嵌套函数对外 `qualifier` 保持 `''` 并由内部 `scopeKey` 区分。
  - **低-1 同引号嵌套 f-string**：新增 `findUnclosedFStringInterpolation` 护栏，检测到 f-string 插值未闭合（如 Python 3.12 `f"{d["k"]}"`，词法会把内部文本暴露为 CODE）时函数/参数改名 fail-closed 并报行号（新错误键 `core.plan.pyFstringUnsafe`），绝不改写字符串内容；README 记录该写法不在支持范围。
  - **低-2 纯注释参数块**：尾逗号后的纯注释尾块、参数表内独立注释行、空注释参数表按 fail-closed 处理并返回新增专门原因/文案 `core.cursor.pyCommentParam`（不再误报为解包/复杂参数）；README/CHANGELOG 安全失败清单补齐。
  - **低-3 多行装饰器**：`pyHasForbiddenDecorator` 向上扫描支持跨行装饰器（按 mask 追踪括号深度 / 反斜杠续行），`@property` 与 `def` 之间夹跨行 `@decorator(...)` 仍 fail-closed；普通多行装饰器仍正常解析。
  - **低-5 已知限制**：README 明确接收者识别仅按首参名称 `self`/`cls`；将其改名为其它名称后重新打开时不再识别隐式接收者/锁定首参，绑定方法调用映射可能跳过或错位一参，需改回才能恢复。
- **复审修复（中-1 / 低-1）**：
  - **中-1 同作用域联动声明 body**：planner 在联动声明参数改名扫描前新增 Python f-string 插值护栏（`findFStringInterpolationMatches(text, mask, oldName, decl.bodyStart, decl.bodyEnd)`），命中即 push `core.plan.pyFstringRename`（含行号）并拒绝计划，覆盖 `if/else` 重复 `def` 与不同参数名的同槽位联动声明；正常无 f-string 的重复 `def` 仍同步改名两处 body。`usage.js` 自动发现同签名同作用域联动声明，按其同槽位参数名合并统计联动 body 的普通 CODE 与 f-string 插值引用（`count` / `lines` 合并，`names` 保持主声明参数名），删除确认弹窗随之覆盖联动 body（核心与宿主测试覆盖）。
  - **低-1 函数体内变量注解文档化**：实测 `def f(T, x): y: T = x` 参数 `T→U` 仍输出 `y: U = x`（与切片/字典/lambda/单行 suite 的冒号后引用共用词法规则，未做语句级变量注解解析）；README「已知限制」与「Python 边界说明」如实说明改名后需检查体内注解；切片/字典/lambda/单行 suite 改名行为与测试保持不变。
- **版本 / 工程 / 文档**：`package.json` / `package-lock.json` 版本同步为 0.8.0；`activationEvents` 加 `onLanguage:python`（共 13 个语言）；keywords 加 `python`；`test:ui` 追加 `scripts/test-python-webview.mjs`；新增 `samples/demo.py` 并接入 `scripts/smoke.mjs`；README 支持范围、Python 边界说明、结构、已知限制、tag 示例与测试数更新。
- **测试**：`node:test` 新增 Python 套件（词法（未闭合字符串停于行尾 / 反斜杠续行）/ 解析正反例（含缩进栈合法正例与非法缩进 fail-closed、多行装饰器、纯注释参数块）/ 编辑 / 校验 / usage（含联动声明 body 合并与宿主删除确认）/ f-string 调用、同引号嵌套与联动声明护栏 / 切片·字典·lambda·单行 suite 改名 / header 注解默认值不改写 / 作用域链去歧义 / qualifier 不联动 / call-site plan / 跨文件扫描）共 57 个，总用例 **338** 个；无头 UI 新增 `scripts/test-python-webview.mjs` 27 项检查（原型 after 布局与 `->`、空返回注解占位、`*args` / `**kwargs` 显示、pinned 不可拖动/键盘移动、重排载荷、草稿 `name : type = default`、keyword-only 改名预览），无头 UI 检查共 **328** 项。

## 0.7.0

LSP 语义校验升级（`off` / `hint` / `filter` 三模式）、交互入口与可观测性增强、Java / C# / Dart 基础支持，以及语言支持如实化与正确性修复。

- **语义校验升级**：
  - 新增 `signatureRefactor.semanticCheck`（`off` / `hint` / `filter`，默认 `hint`）与 `signatureRefactor.semanticTimeoutMs`
    （默认 1500，范围 200–10000，`scope: window`）。`off` 不发送任何 definition 请求、不显示标签；`hint` 只显示
    `语义 / 未验证 / 不匹配` 标签，绝不改变勾选；`filter` 自动取消勾选并锁定所有 `不匹配` 调用处（本地 + 跨文件），
    行上显示“语义不匹配：已按语义过滤排除”并带可读 `aria-label`/`title`，`语义` 与 `未验证` 仍可勾选。
  - 自动排除与用户手动取消勾选分开记录：切回 `hint`/`off` 时只释放自动排除项，手动选择保持不变；自动排除变化会
    重新触发 preview，实际发送给宿主的 `excluded` / `excludedRemote`（preview/diff/apply）始终包含自动排除项；
    文件级全选只统计非自动排除的可勾选行，`indeterminate` 状态正确。全部可勾选调用处均为 `未验证` 时显示
    “语言服务器未返回定义，未应用语义过滤”提示；只要有 `semantic` 或 `mismatch` 结果即隐藏。
  - 宿主端 `filter` 强制：`applyEdit` 在等待扫描、状态检查与 `session.refresh()` 之后，等待当前状态的语义置信度任务
    至多 `semanticTimeoutMs`；预算内完成且 key（文档版本 + 函数名 + 参数个数 + 远程扫描 token/status）一致时，把所有
    `mismatch` 的本地 id 与远程 `{file, id}` 强制并入本次排除（远程 TS/JS 绑定因此自动走别名回退）；超时则按用户已有
    勾选继续并在诊断日志记录。`hint`/`off` 不等待也不强制。配置热更新切换 `semanticCheck` / `semanticTimeoutMs` 会
    立即重跑语义任务（`off` 清空标签），`maxImpactItems` 变化不再触发置信度刷新。
  - 置信度引擎（`confidence.js`）：每个 definition 请求增加 `timeoutMs` 超时（`Promise.race` + `finally` 清理计时器，
    超时记为 `unverified`）；连续 8 次超时触发熔断，其余目标立即按 `unverified` 返回，非超时结果重置连续计数；
    两个 resolver 返回 `{ items, stats }`，`stats = { total, semantic, mismatch, unverified, timeouts, aborted }`。
  - 同步声明感知：本地 resolver 接受 `acceptedRanges`（活动声明 + 同文件同签名声明名区间），远程 resolver 接受
    `accepted` 文档/区间列表（活动文件同签名声明 + 每个 `paired` 远程文件的同签名声明）；命中任一接受范围即
    `semantic`，落在活动/远程文件但不匹配为 `mismatch`，其它位置保持 `unverified`（省略 `accepted` 时向后兼容）。
  - `maxImpactItems` 语义统一：仅限制预览列表长度（`0` = 全部），本地与远程语义检查始终覆盖全部调用处（移除远程
    硬编码上限 120 与本地按预览截断的旧行为），同步更新设置文案与文档。
- **交互入口与可观测性**：
  - `signatureRefactor.open` 的 QuickPick 回退：光标不在声明/调用上（`no-identifier` / `not-a-function`）时枚举当前
    文件可解析函数声明（含重载/原型与定义，新增 core `listDeclarations`）并弹出 QuickPick；选中后打开对应函数，
    取消不做事，无声明时给出本地化提示；显式 `options.target = { uri, offset }` 可精确打开指定声明。
  - 调用处 Code Action「编辑 `name` 的签名…」：调用处灯泡返回指向被调用声明名偏移的 `signatureRefactor.open`
    命令参数（重载时按实参个数选择对应声明）；声明处 action 保持不变；provider 改用轻量 `analyzeAt` 分析，
    不支持语言返回 `[]`。
  - 跨文件扫描状态栏进度：`scanWorkspaceCallSites` 新增 `onProgress({done,total})`（每个候选文件完成时回调，含跳过、
    读取失败与预过滤）；扫描期间显示 `$(sync~spin) Signature Refactor: 已完成/总数`（未收到进度前显示本地化进行中文案），
    扫描 ready/error/cancel/停止或面板关闭时隐藏并释放。
  - 诊断日志：新增 `src/host/log.js` 懒创建 `Signature Refactor` Output 通道，记录 `[scan]` / `[confidence]` /
    `[apply]` 结构化英文摘要（耗时、候选/扫描文件数、条目数、站点数、置信度计数、超时/熔断、应用结果与原因码，
    `filter` 等待超时也记录），不含源码、参数名、表达式、函数体或文件路径，无遥测/网络；新增命令
    `signatureRefactor.showOutput`（查看诊断日志 / Show Diagnostics Log）调用 `channel.show(true)`。
  - 扫描顺序确定性：对**同一候选集合**，候选 URI 先按归一化路径排序再应用文件上限与扫描/汇总，因此不同 `findFiles`
    返回顺序会得到相同的文件顺序与达到 `scanMaxSites` 时保留的完整文件前缀；当匹配文件数超过 `fileLimit + 1` 时，
    `findFiles` 返回哪个子集由 VS Code 决定，本扩展不保证跨不同子集的结果相同。修复 `waitForRemoteScan` 超时计时器
    未清理的潜在悬挂计时器。
- **语言支持**：
  - Java：支持前导修饰符、注解（`@Override`、`@SuppressWarnings("...")`、全限定注解，可同行/单独行/多个）、方法级
    类型参数、泛型返回/参数类型、`throws A, B.C` 后缀与接口声明；返回类型只替换类型部分，修饰符/注解/throws 保留。
  - C#：支持前导修饰符、前导特性 `[Attr]` / `[Attr(...)]`（可多个）、方法名后泛型与泛型返回类型、默认参数
    （并启用默认参数顺序校验）；`where` 约束与表达式体成员安全失败为 `not-a-function`。
  - Dart：支持参数列表后 `async` / `async*` / `sync*` 再进入函数体，并避免把 `await f(...)` 误判为声明。
  - 安全失败栅栏（返回 `not-a-function`，不生成非法原型）：`=>` 箭头/表达式体在 C 风格参数后分类中直接拒绝；
    Dart 箭头函数体（含 `async =>`）、命名参数组 `{...}` / 可选位置参数组 `[...]`（含嵌套函数类型中的括号）、
    各类构造器（`A(...)`、`A.named(...)`、`const`/`factory`/`external`）、新式 `typedef X = ... Function(...)`、
    getter/setter、带 `@` 注解的方法、`external`/`abstract` 声明；Java 带括号头的类型声明（`record`/`enum`/
    `interface`/`class`）、`@interface` 与 `new` 表达式；C# `record`/`record struct`/`record class`、C# 12 主构造器
    （`class`/`struct`/`interface`/`enum Foo(...)`）、`delegate`、显式接口实现（`IFoo.Bar(...)`）、析构器、`where`
    约束与表达式体成员；点号/箭头限定的成员调用（`obj.foo(...)`、`p->foo(...)`）不再被误判为函数声明。
  - 移除未安全支持的语言：`LANGUAGE_TABLE`、`activationEvents` 与扫描扩展名只保留 12 个语言 id（C/C++/CUDA/
    Objective-C(++)/TS/JS/TSX/JSX/Java/C#/Dart），移除 Rust/Kotlin/Swift/Go/PHP/Python 激活与 `python` 关键词；
    未知/不支持语言由 `analyzeAt` 返回 `unsupported-language`（本地化提示含语言 id），Code Action 返回 `[]`，`open` 命令
    走警告路径、不弹 QuickPick。README 支持范围改为“完整支持 / 基础支持（已测试）/ 暂不支持”三档。
- **正确性修复**：
  - 解析安全栅栏扩展（均为 `not-a-function`，不进入 QuickPick/声明列表）：C 风格声明前缀以 `,` 结尾或包含 `{`/`}`/`;`
    时拒绝（C++ 构造初始化列表尾项 `: x(a), y(0)`、Java/Dart 带参枚举常量）；Java/Dart 表达式前缀加入 `assert`
    （`static_assert` 仍由既有保护处理）；Dart 返回类型前缀含 `=>`（顶层箭头函数体内的调用不再继承箭头前缀）；
    Java 剥离注解后的返回类型前缀只要包含 `(` 或 `)` 即拒绝（覆盖 `base + (int) foo(1)`、`c ? (Foo) f() : b`、
    `(List<String>) get(1)`，`@Anno(x = (1 + 2))` 注解括号先剥离）；C# 对前缀做结构判定——尖括号外层不出现圆括号，
    唯一例外是整个前缀恰好是一个带顶层逗号的完整元组组（保留 `(int, int)`、命名/多行/嵌套元组、`Task<(int, int)>`，
    拒绝 `(Foo)`、`(Dictionary<int, string>)`、`(ValueTuple<int, int>)`、`((int, int))` 后接调用、`count + (int)Compute(3)`、
    `(Foo)Bar(1) + Other(2)`、`c ? (Foo)Bar(1) : b`）；C++ 仅当无返回类型的限定名末段与函数名相同（`Foo::Foo(...)`、
    `ns::Foo::Foo(...)`、`Box<T>::Box(...)`）才识别为构造器，`Math::add(5, 6)` 等静态限定调用不再误判；实参为字面量/
    表达式的 C++ 变量括号初始化（`Widget w(1, 2)`、`w("x")`、`w(a + b)`）被过滤；析构器与成员调用不再误判为声明。
    模板类外定义限定符 `Box<T>::get(...)` / `ns::Box<std::vector<T>>::get(...)` 现可正常解析编辑。
  - 重载调用处定位：`pickCallSiteDeclaration` 顺序调整为「参数列表包含 → 实参个数匹配 → 函数体包含兜底」，
    位于另一重载函数体内的 `log(x)` 会正确指向单参数重载（Code Action 与 `open` 一致）。
  - 置信度全局并发闸门：`host/confidence.js` 增加模块级 4 槽信号量包裹 `executeDefinitionProvider` 调用，跨 resolver、
    跨代重叠时**同一时刻占槽或被等待的 definition 请求峰值 ≤ 4**；等待槽位受请求剩余 `timeoutMs` 与取消轮询约束
    （超时按 `unverified` 并计超时，取消不计超时），`finally` 幂等释放槽位，无死锁或槽位泄漏。已超时的底层
    `executeDefinitionProvider` 调用无法取消，槽位释放/移交后可能短暂残留，由连续超时熔断在 8 次后停止继续发送。
  - 文档收窄：README/CHANGELOG 明确扫描排序只对同一候选集合确定、`findFiles` 超限子集由 VS Code 决定；补充成员调用
    调用处灯泡的文本启发式局限与 C++ most vexing parse（`Widget w(x)` / `w(a * b)` / `w()`）例外说明。
  - 修复 TS/JS 排除远程调用处 + import 本地改名生成悬空标识：`planModuleBindings` 新增按文件排除信息
    `excludedByFile`，`canRenameLocal` 不再把被排除调用处的名字区间视为可改名；存在被排除调用时 import/本地再导出
    自动回退为别名 `新名 as 旧名`（`add as combine`），被排除与未排除调用都保持合法；`host/remote.js` 的
    `computeRemoteView` 传入归一化排除集合。`filter` 模式自动排除的远程 `mismatch` 同样触发该回退。
  - 修复 C#/Dart 等语言中 `await f(...)` 被误识别为函数声明的问题；C# 默认参数重排遵循“必填参数在前，默认参数在后”。
  - `package.json` / `package-lock.json` / `CHANGELOG.md` 版本同步为 `0.7.0`。
- **测试**：`node:test` 用例扩到 **281** 个（新增 Java/C#/Dart 解析与计划、Dart 箭头体/参数组/构造器/typedef、
  Dart 顶层箭头与 Java/C# 强转上下文矩阵（复合表达式、三元、泛型/ValueTuple/双括号强转；C# 元组正例与
  `Task<(int, int)>` 计划保留）的安全失败、构造初始化列表/枚举常量/assert/变量括号初始化/限定构造成员等伪声明过滤、
  模板类限定符、重载体内调用定位、QuickPick 过滤伪声明与回退/取消/英文/目标偏移、调用处 Code Action 与重载定位、
  置信度超时/熔断/计数重置/全局占槽 ≤4 并发闸门/槽位等待超时与取消/同文件与配对声明接受范围、`filter` 本地与远程
  强制、别名回退端到端、运行期语义模式切换、apply 等待超时、扫描确定性/进度/取消、状态栏、诊断日志与 `showOutput`、
  配置与 manifest 校验等）；无头 UI 新增 `scripts/test-semantic-webview.mjs` 32 项检查（hint 不改勾选、filter 自动取消
  并锁定与原因可见、载荷包含自动排除、切回 hint 释放自动项保留手动项、全未验证提示、off 隐藏标签、文件级不确定态等），
  无头 UI 检查共 **301** 项。

## 0.6.1

同文件多声明同步，以及 C/C++ `#include` 与 TS/JS `import`/`export` 跨文件配对同步。

- **同文件多声明同步**：同一文件里签名相同的同名声明（典型的函数原型 + 定义）自动同步参数顺序、参数类型、
  返回类型、函数与参数改名以及参数增删；未显式改名时保留各声明原有参数名，参数改名同步到目标声明作用域内
  的代码引用（跳过注释、字符串与成员访问），新增参数的默认值不重复写入多个声明，布局与注释各自保留。
  每个同步声明渲染后都会重新解析校验，任一处不安全、默认参数顺序冲突、参数重名或校验失败则整体拒绝；
  同名但签名不同的声明（可能是重载）保持原样并提示。
- **面板提示与摘要**：打开面板时区分“可同步的同签名声明”与“签名不同的同名声明（重载）”提示；
  应用摘要、预览摘要与校验统计新增同步声明数量（`syncedDeclarations`）。
- **跨文件配对同步（C/C++ `#include`、TS/JS `import`/`export`）**：
  - C/C++：扫描工作区时解析直接 `#include "..."` / `<...>`（忽略注释、字符串、宏 include），按相对目录、
    工作区根目录与唯一路径后缀双向配对头文件与实现文件。配对文件里签名相同的声明按同文件多声明规则同步
    参数顺序、类型、返回类型、改名与增删参数，调用处一并重排/改名；同名但签名不同的声明保持原样并在面板显示为
    跳过行，只含不同签名声明的配对文件完全不动。
  - TS/JS：解析静态相对路径 ES `import`/`export`（扩展名/`index` 回退与 `.js` → `.ts/.tsx/.d.ts/.mts/.cts` 映射，
    忽略注释、字符串、动态 `import()`、`import.meta` 与 type-only 导入导出），建立模块图并传播活动导出改名：
    具名 import 在局部名仅出现于绑定与调用点时同步改名导入名与调用点，否则回退为 `新名 as 旧局部名`；
    `export { ... } from`、本地 `export { ... }` 与 `export *` 链路把改名传播到下游 importer；
    显式别名（`as`）只改来源名并保留别名本身，默认导入与命名空间导入保持局部名。
  - 面板在文件头与远程计数中统计同步项，新增不可勾选的同步行（声明 / 绑定，显示改前 → 改后或跳过原因）；
    预览、diff 与应用仍共用一次原子 `WorkspaceEdit`，跨文件计划冲突/校验失败会并入校验并阻止应用。
- **测试**：新增同文件多声明同步与跨文件配对的模块解析/绑定计划单测、扫描器配对/模块解析单测与宿主端到端用例
  （共 237 个 `node:test` 用例）；跨文件无头 UI 检查扩到 49 项（共 269 项无头 UI 检查）。

## 0.6.0

参数增删、信任层（Code Action、完整 diff、调用点勾选与置信度）、跨文件调用处，以及扫描性能与工程结构升级。

- **参数增删**：每个可删除的参数组带删除按钮，每个可添加的位置带添加按钮。
  - 删除前分析函数体与默认值里的参数使用（忽略注释、字符串与 `obj.a` / `p->a` 成员访问）：正在使用的形参弹窗确认，
    未使用的直接删除；删除可变参数时提示调用处多余实参。删除形参与重排、改名可在同一次应用里完成，声明与调用处的
    实参同步裁剪，存活参数的边界注释原样保留。
  - 添加参数先在本地生成草稿参数组（负 id），实时校验类型/名字/默认值与默认参数顺序；草稿未提交前锁定拖动排序，
    可单独丢弃。支持默认值的语言（C/C++/TypeScript 等）填写默认值时调用处保持不变；必填参数把新实参写入调用处，
    校验实参表达式并跳过依赖默认值的调用。
- **信任层**：
  - 在函数名上直接提供「编辑函数签名」Code Action（灯泡入口），与快捷键打开同一个面板。
  - 「预览 diff」展示整文件前后对比（跨文件时拼接多文件），未勾选的调用处保持原样，关闭 diff 不会修改文档。
  - 每个能安全改写的调用处（含跨文件）都有独立复选框；排除项同时作用于预览、diff 与应用。
  - 调用点置信度用语言服务器语义信息标注「语义 / 未验证 / 不匹配」（单文件 + 跨文件定义比对），只作提示，
    绝不自动改变用户的勾选。
- **跨文件调用处**：面板打开后在后台扫描工作区中同语言族的源文件（`signatureRefactor.crossFileCallSites`，可关闭），
  复用同一套调用点与编辑计划逻辑，预览、diff 与应用共用一份勾选结果；所有文件合成**一次** `WorkspaceEdit`。
  应用前逐个重开文件核对 version / 全文 / mtime / size，扫描后任何变化都会原子取消并重扫；扫描失败时拒绝应用，
  不会悄悄只改当前文件。默认上限 120 个文件 / 300 处调用 / 2 MB（可由 `signatureRefactor.scanMaxFiles` /
  `scanMaxSites` / `scanMaxFileSizeKB` 调整），达到上限会停在完整文件边界并在面板中提示“部分文件未检查”。
- **其它改进**：`signatureRefactor.maxImpactItems` 设为 `0` 表示全部列出（预览与置信度检查不再被截断）；
  跨文件扫描尚未完成或失败时阻止应用并提示；应用进行中忽略重复请求，失败/被拒后释放锁可重试。
  TypeScript 显式泛型调用（如 `pick<Map<string, number>>(1, 2)`）会被识别、改名并重排参数（比较表达式保持跳过）；
  `initialPreviews` 严格遵守预览上限（含 0）；macOS 默认大小写不敏感路径比较；`docs/release-audit.md` 标注为历史归档。
  CI 的 Linux 无头 UI 测试为 Chrome for Testing 增加 `--no-sandbox --disable-dev-shm-usage` 并安装系统依赖，
  修复 Ubuntu 23.10+ AppArmor 阻止下载版 Chrome 启动 user-namespace 沙箱导致的 `Headless UI tests` 失败。
- **性能**：工作区扫描先用 `text.includes(函数名)` 预过滤，命中后才进入词法与调用点解析；
  文件读取与置信度请求共用有界并发池（默认 4 / 上限 8，结果保序、协作取消）；
  `MaskCache` 按文本内容指纹缓存词法屏蔽层。新增 `signatureRefactor.scanMaxFiles` /
  `scanMaxSites` / `scanMaxFileSizeKB` / `scanTimeoutMs` 配置扫描上限与应用等待时间。
- **可维护性**：`core/plan.js` 拆分为 `plan/{editable,render,callsites,planner,verify}.js`（保留原导出）；
  宿主跨文件逻辑拆到 `host/remote.js`；小窗源码拆为 `src/webview/client/` ES modules 并用 esbuild
  打包为 `media/panel.js`；新增 `npm run typecheck`（tsc checkJs）与 `npm run lint`（ESLint）并接入 CI；
  新增 `npm run clean`。
- **打包与工程结构**：打包统一为固定在 `devDependencies` 的 `@vscode/vsce 4.1.1`（`scripts/package.mjs` 移除手写 zip，
  支持 `--out <path>`；CI 与 release job 统一用 `npm run vsix` 和本地 pinned `vsce publish --oidc`，不再调用
  `npx @vscode/vsce@latest`，workflow 的 checkout/setup-node 统一为 v4）。测试临时 bundle、VSIX 验证产物、
  无头 UI 的浏览器 profile 与 HTML 页面全部改写到系统临时目录（`os.tmpdir()`）并在退出时清理，移除仓库内
  `.preview/`/`test/.tmp/` 测试产物与遗留 `.exe` 文件（`.preview/` 仅保留给 `npm run preview`）。
  manifest 新增 `engines.node >= 22` 与显式的 `capabilities.untrustedWorkspaces` / `virtualWorkspaces`（不支持，
  附中英文原因），新增 `test/manifest.test.js` 校验语言集合、能力声明、Node 版本与打包/发布路径一致性。
- **测试**：新增无头 UI 检查 `test-add-webview.mjs`、`test-delete-webview.mjs`、`test-remote-webview.mjs`
  与对应的参数增删、信任层、跨文件调用计划、宿主端到端用例；新增 `test/p3-units.test.js`
  覆盖并发池、工作区扫描上限/截断/语言族/排除/取消、置信度并发、diff 虚拟文档与 40 条缓存淘汰、
  配置清洗边界、VSIX 产物结构与 `.vscodeignore` 一致性。共 210 个 `node:test` 用例（含 `test/manifest.test.js` 的发布元数据校验）、260 项无头 UI 检查。

## 0.5.1

提取 typedef 的两个快捷设置。

- **提取 typedef 快捷设置**：新增 `signatureRefactor.typedefExtractPrompt`（`always` / `never`，默认 `always`）
  与 `signatureRefactor.typedefPlacement`（`top` / `declaration`，默认 `declaration`）；`top` 把生成的 typedef
  放在 `#include` 与文件顶部已有 typedef 之后，且仍不会插在其依赖之前。

## 0.5.0

把嵌套的形参类型一键提取为当前文件的 typedef，应用前重新解析校验，一次撤销即可回退。

- **提取形参类型为 typedef**：新增命令 `signatureRefactor.extractTypedef`（命令面板中对当前函数的嵌套形参
  quick-pick）与小窗里每个可提取参数组上的提取按钮；为函数指针形参、函数指针数组等嵌套声明生成别名
  （如 `typedef void (*HandlerType)(int);`），并用别名替换原形参类型。
- **命名**：根据参数名与类型自动建议别名（已存在时追加数字后缀），输入框可改成自定义名称；非法标识符、
  与已有 typedef 或文件内标识符冲突、空名称都有校验和可读提示。
- **安全插入位置**：默认插在当前函数声明上方、且在它引用的 typedef 依赖之后；不会越过 `#include` 等预处理指令
  或插进前置函数内部，保留 CRLF 与空行；无法满足依赖顺序时拒绝提取并说明原因。
- **保留声明细节**：声明符内部的注释、多行缩进与形参边界注释随提取原样保留；普通参数、匿名参数、可变参数、
  模板参数、嵌套作用域与不支持的语言不提供提取。
- **写后校验与原子编辑**：应用前用新文本重新解析，确认别名引用、placement（位于依赖之后且不在函数之后）、
  注释集合与类型树完全一致；任何不一致都拒绝写入。插入 typedef 与替换形参类型合并为一次 `WorkspaceEdit`。
- **测试与样本**：新增 `test/typedef-extract.test.js` 与无头 UI 检查 `scripts/test-typedef-webview.mjs`；
  新增 `samples/human-test.c` 与 `test/fixtures/c/commented-prototype.c`。

## 0.4.2

嵌套形参类型的位置重排：函数指针形参作为一个完整块移动，注释严格跟随，校验器能识别假阳性。

- **原子切片**：新增共享契约 `splitParamListChunks`（`text.js`），原型解析、面板可编辑性与编辑计划
  统一按顶层逗号切分。`int (*stage)(StageCallback, int)`、`void (*signal(int, void (*)(int)))(int)`
  等嵌套声明符整体提取，内部 `(StageCallback, int)` 的逗号绝不会被当成外层参数分隔符。
- **嵌套形参重排**：支持 `int (*stage)(StageCallback, int), int flags` 这类混合列表的位置重排；
  调用处实参同步换序，函数指针形参内部的类型结构完全不变，也不会自动提取 typedef。
- **注释归属**：尾随注释跟随原参数；紧贴下一个参数的前置注释/注释组跟随下一个参数
  （`int a, /* ? */ int b` 中 `/* ? */` 归 `b`，已同步更新旧测试与文档）。多个块注释按原顺序保留。
- **行注释安全渲染**：`//` 注释渲染时逗号一定在 `//` 之前，右括号另起一行，绝不吞掉后续代码；
  多行参数列表按原缩进一参数一行渲染，注释不换行、不重复。
- **校验器加固（先于渲染放宽完成）**：只要发生参数重排，`verifyRendered` 强制用新文本重新解析并对比
  移动前后的完整类型声明符结构（`typeNode`）；结构不符返回 `structure`，注释集合丢失/改变返回 `comments`。
  修复了「`int (*stage)(int, int), int flags` 被渲染成 `int (*flags)(int, int), int stage`
  仍能通过校验」的假阳性。
- **测试**：新增混合嵌套列表、函数指针形参块移动、多个块注释、行注释、注释内含 `,`/`)`、
  多行调用实参注释与校验器假阳性回归用例；共 99 个 `node:test` 用例、140 项无头 UI 检查
  （新增 20 项带注释的嵌套形参面板测试，逐项核对面板交互与宿主渲染出的完整代码）。
- **样本与文档**：新增 `test/fixtures/c/nested-comments.c`；README 更新注释归属、行注释渲染、
  嵌套形参原子重排与已知限制。

## 0.4.1

复杂 C/C++ 声明符：新增函数层级视图、当前文件 typedef 展开，以及复杂声明的按字段安全编辑。

- **声明符解析**：新增递归下降的 C/C++ 声明符解析器（`ctype.js`），按右左法则处理
  `int (*Function_shift(int (*srcF)(int,int), int shift))(int,int)`、`signal`、
  函数指针形参（具名/匿名）、`int (*handlers[3])(int)`、`int (*(*factory(void))[4])(int)`
  与 `int (*p)[3]` 等嵌套声明；每个类型节点保留原文偏移，解析失败不抛异常。
- **层级视图**：`hierarchy.js` 从声明符类型节点生成可序列化的树，小窗新增可折叠的
  「函数层级结构」区域。支持鼠标与 APG 键盘模式（方向键、`Home`/`End`、`Enter`/空格）、
  `aria-expanded`/`aria-level` 与带 `aria-label` 的真实展开按钮；窄至 320px 无横向滚动。
- **当前文件 typedef 展开**：新增 `typedefs.js`，收集文件顶层 typedef 并递归展开函数指针别名、
  typedef 链与函数指针数组（数组尺寸原文保留）；循环与 12 层深度截断带可读标记。
  只影响层级视图，绝不改写源码；跨文件/头文件、函数内与 namespace 内的别名不展开。
- **复杂声明按字段编辑**：返回函数指针或带 `(*name(...))` 嵌套声明符的函数不再整面板只读，
  可在小窗内修改函数名、参数名、参数顺序与普通参数类型；返回类型保持只读并说明原因。
  改动基于原始声明符 token 区间，参数边界注释跟随原参数移动，归属不清时安全拒绝重排。
- **写后校验**：应用前用渲染后的新文本重新解析（重新生成词法屏蔽层，不复用旧 mask），
  校验函数名偏移、参数顺序/名字、改动过的类型与返回类型；任何不一致都拒绝写入。
- **命令与配置**：新增 `signatureRefactor.showStructure`（`Ctrl+Shift+R Ctrl+Shift+L` / 右键菜单）、
  `signatureRefactor.showHierarchy`（默认 `true`）与 `expandHierarchy`（默认 `false`），
  均支持已打开小窗的热更新。
- **可读错误**：成员指针、`decltype`/`typeof`、括号不配对等无法结构化时给出明确原因，
  不再只报“不是函数”；单个参数无法结构化时仍按原文展示。
- **测试与文档**：新增 typedef 展开、按字段编辑、渲染后校验、注释保留与宿主端到端用例；
  共 89 个 `node:test` 用例、120 项无头 UI 检查（49 项交互 + 42 项响应式 + 29 项复杂声明）。
  更新中英文案、README（支持范围、已知限制、快捷键、配置）与明暗截图。

## 0.3.0

发布前打磨：在不改变编辑行为的前提下统一视觉、补齐键盘/无障碍、加载反馈与窄栏布局，并把仓库整理为可发布状态。

- **视觉系统**：间距统一到 4/8/12/16/24/32 阶梯，圆角与字号收敛为少量令牌；参数组、卡片、按钮、提示条
  全部改用 `--vscode-*` / `contributes.colors` 或 `color-mix()`，去掉写死的灰色；修正浅色主题下警告文字对比度不足
  （WCAG AA）。
- **响应式**：新增 640 / 480 / 360px 断点，原型、调用处行与页脚在窄栏自动换行/堆叠；320px 起无横向滚动。
  响应式测试把真实小窗放进固定 320/400/640px 的 iframe 验证，不再受无头浏览器最小视口影响。
- **键盘与无障碍**：所有可交互元素恢复 `1px solid var(--vscode-focusBorder)` 焦点环，不再使用 `outline: none`；
  参数胶囊支持 `Enter` / `F2` / 空格激活，调用处标题支持 `Enter` / 空格和 `aria-expanded`；
  编辑输入框通过 `aria-describedby` 关联隐藏帮助文本；消息、状态与忙态使用 live region/`aria-busy`；
  主按钮 44×44，触控指针下胶囊与拖动柄同样放大。
- **反馈**：应用期间禁用按钮、显示行内 spinner 与「正在应用修改…」；成功与「无需修改」改用状态栏轻提示，
  不再弹通知；失败、校验错误和无法重新定位函数仍使用通知；写编辑加入异常保护。
- **manifest / 发布**：`publisher`、`repository`、`homepage`、`bugs`、`galleryBanner`、关键词与 256×256 PNG 图标；
  `LICENSE` 落盘为根文件并补 `SUPPORT.md`；README 重写为 Marketplace 详情页（明暗 https 截图、完整配置表、
  安装方式、边界与隐私说明）；新增 `.github/workflows/publish.yml`：PR 跑 `npm ci` + `npm test` + `npm run build`，
  tag 生成 GitHub Release 附件并通过 Trusted Publishing（OIDC）发布，无需存储 PAT。
- **测试**：59 个 `node:test` 用例保持不变并通过；无头 UI 检查从 17 项扩到 26 项（键盘激活、忙态、aria），
  新增 15 项 320/400/640px 响应式检查，共 41 项 UI 检查。

## 0.2.0

外观、语言与颜色全面可配置，且全部**保存即生效**（无需重启，已打开的小窗同步刷新）：

- **字体**：新增 `signatureRefactor.fontFamily` / `fontSize`（小窗 UI）与
  `codeFontFamily` / `codeFontSize`（代码区域）。留空时跟随 VSCode 注入的界面/编辑器字体；
  面板内所有字号改为相对基础字号缩放，`codeFontSize: 0` 时自动推算。
- **语言**：新增 `signatureRefactor.language`（`auto` / `en` / `zh-cn`）。新增运行时字典
  `src/i18n.js`，小窗、提示消息、校验错误、核心解析/计划层文案全部可切换；`auto` 跟随
  VSCode 显示语言（`zh*` → 简体中文）。小窗静态文案通过 `data-i18n` 标记热切换，不丢失正在编辑的内容。
- **颜色**：新增 `signatureRefactor.colorTheme`（`auto` / `light` / `dark` / `highContrast`，仅覆盖小窗内部调色板）、
  `accentColor`、`groupBorderColor`；新增三个可被主题覆盖的颜色 ID：
  `signatureRefactor.accent`、`signatureRefactor.groupBorder`、`signatureRefactor.groupBackground`。
  所有颜色按「用户配置 > 主题色 > 内置亮暗回退」取值，并做了 CSS 注入清洗。
- **manifest 国际化**：新增 `package.nls.json` / `package.nls.zh-cn.json`，命令标题、设置名称与描述
  随 VSCode 显示语言切换。
- 新增配置读取与清洗层 `src/host/config.js`，监听 `onDidChangeConfiguration` 实时下发设置；
  切换语言时提示「命令标题/设置描述跟随 VSCode 显示语言」并可一键重新加载窗口。
- 测试：新增 i18n 与配置热更新用例，共 59 个 `node:test` 用例；无头浏览器 UI 检查扩到 17 项
  （语言/字号/字体/主题/强调色热更新），并渲染明暗两套预览截图核对布局。
- 打包：新增离线 zip 打包脚本支持 `package.nls*.json`，产物 `signature-refactor-0.2.0.vsix`。

## 0.1.1

- 修复：`else`、`return`、`if (…)`、`case` 等语句关键字后面的调用被误判成函数声明（把 `else` 当成返回类型），
  导致快捷键不跳到函数原型，并且那个调用处会被当成“声明”而不参与重排。现在会正确回落到同文件中的函数定义。
- 「参数组」改为淡黄色尖角矩形边框（浅色主题下自动换成更深的金黄色以保持对比度）。
- 「参数组」前部长按/拖动区域由 9px 加宽到 15px（约 1.5 倍）。
- 长按进入拖动的判定时间由 320ms 缩短到 200ms（仍可用 `signatureRefactor.longPressMs` 调整）。
- 测试：新增 `else` / `return` 后调用的解析与重排回归用例（共 48 个 node:test 用例）。

## 0.1.0

首个可用版本。

- 新增命令 `signatureRefactor.open`（`Ctrl+Shift+R` 连按两次 / 右键菜单 / 命令面板）。
- 小窗把函数原型渲染为可编辑的圆角卡片：返回类型、函数名、每个参数的「类型 + 名字」分组。
- 单击圆角框就地改名 / 改类型；长按参数组拖动排序，支持 `Alt+←/→` 键盘移动。
- 应用后一次性改写：函数声明、函数体与默认值里的参数引用、函数名全部出现处、当前文件内所有调用处的实参顺序（含嵌套调用）。
- 实时校验（非法标识符、重复参数名、保留字、类型文本括号）与调用处影响预览；无法安全改写的调用会跳过并说明原因。
- 文档在面板打开期间被修改时自动重新定位函数，定位不到则提示重新打开。
- 支持 C/C++/CUDA/Objective-C(++)、TypeScript/JavaScript/TSX/JSX，其它语言走通用回退解析。
- 42 个 `node:test` 用例覆盖词法、原型解析、调用点扫描、编辑计划与宿主端到端链路。
