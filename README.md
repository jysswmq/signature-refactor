# Signature Refactor — 函数原型重排

> 在函数名上连按两次 `Ctrl+Shift+R`，像编辑卡片一样改函数名、返回类型和参数，
> 应用后**声明、函数体引用、当前文件与工作区里的调用处一次改好**，一次 `Ctrl+Z` 全部撤销。

C/C++ 与 TypeScript/JavaScript 完整支持；Java、C#、Dart、Python 提供已测试的基础支持；未安全支持的语言（Rust、Kotlin、Swift、Go、PHP）不再激活，避免生成错误原型。

安装：[Visual Studio Marketplace](https://marketplace.visualstudio.com/items?itemName=jysswmq.signature-refactor) ·
[GitHub Releases](https://github.com/jysswmq/signature-refactor/releases) ·
[MIT License](LICENSE)

## 它解决什么问题

改一个函数的参数顺序，本来要同步改声明、函数体、以及文件里每一处调用——漏一处就是编译错误，
手工搬参数还容易把 `a, b` 抄成 `b, b`。这个扩展把函数原型画成一张卡片，改完直接给出**每个调用处的前后对照**，
确认后再一次性写入：

- **就地编辑**：单击返回类型、函数名、参数的类型/名字即可修改，`Enter` 确认、`Esc` 取消。
- **拖动排序**：长按参数组 0.2 秒后拖动，或用 `Alt` + `←/→` 键盘移动。
- **调用处自动重排**：`combine(1, 2)` → `subtract(2, 1)`，嵌套调用由内向外正确改写。
- **跨文件同步（项目层）**：面板打开后在后台扫描工作区（`signatureRefactor.crossFileCallSites`，可关闭），
  按 `#include`（C/C++）或相对路径 `import`/`export`（TS/JS）配对声明与引用：头文件/实现文件里的同签名声明、
  `import`/`export` 绑定与重导出改名，以及其它文件里的 `name(...)` 调用一起同步；按文件分组，可整文件全选或逐条勾选，
  预览、diff 与应用共用同一份勾选结果，所有文件合成**一次** `WorkspaceEdit`。
- **同文件多声明同步**：同一文件里签名相同的同名声明（典型的函数原型 + 定义）会一起改写——
  参数顺序、类型、返回类型、改名与增删参数同步到每一处；未显式改名时保留各声明自己的参数名，
  布局与注释不串位。同名但签名不同的声明（如重载）保持原样并在面板中提示。
- **只改能确定等价的地方**：实参个数对不上、可变参数位置不明确的调用会**保持原样**并在预览里说明原因。
- **可核对、可控**：函数名与调用处都直接提供「编辑函数签名」灯泡入口；应用前可打开**整文件 diff**；每个能安全改写的调用处都能单独勾选，并用语言服务器标注“语义 / 未验证 / 不匹配”置信度。默认 `hint` 模式只做提示、绝不自动改变勾选；可选 `filter` 模式自动取消并锁定“不匹配”的调用处（应用时宿主端强制同一规则）；没有语言服务器时自动退化为不排除。
- **函数层级结构**：返回函数指针、参数是函数指针或函数指针数组时，额外展示可折叠的层级树；当前文件顶部的 `typedef` 别名会在树中标注并递归展开。返回函数指针的复杂声明仍可改名、改参数，只有返回类型保持只读。
- **主题与配置**：跟随 VS Code 明暗主题，可单独配置字号、字体、语言、强调色；保存即生效。
- **键盘可用、窄栏可用**：可见焦点环、`Esc` 统一取消、320px 起无横向滚动。

## 界面

深色主题（当前文件 typedef 展开 + 复杂声明的可编辑视图）：

![深色主题下的函数层级结构](https://raw.githubusercontent.com/jysswmq/signature-refactor/main/docs/screenshot-dark.png)

浅色主题：

![浅色主题下的函数层级结构](https://raw.githubusercontent.com/jysswmq/signature-refactor/main/docs/screenshot-light.png)

拖动排序时，蓝色竖线表示插入位置：

![拖动参数组排序](https://raw.githubusercontent.com/jysswmq/signature-refactor/main/docs/screenshot-drag.png)

## 快速开始

1. 安装扩展（见下方「安装」）。
2. 把光标放在函数名上，例如 `void function(int a, int b)` 的 `function` 处。
3. 点击函数名或调用处灯泡里的「编辑函数签名…」，或连按两次 `Ctrl+Shift+R`（双段快捷键：第一段按下后 1 秒内再按一次）。
4. 在小窗里修改，确认下方调用处预览与「预览 diff」无误后点「应用修改」。

也可以从命令面板执行 `Signature Refactor: 重构函数原型（重命名 / 重排参数）…`，或在编辑器右键菜单中选择。
当光标不在任何函数声明/调用上时，命令会弹出 QuickPick 列出当前文件里所有可编辑的函数声明供选择；
文件里没有可解析声明时会给出明确提示。新版本还会在跨文件扫描期间显示状态栏进度，并用
`Signature Refactor: Show Diagnostics Log` / `Signature Refactor: 查看诊断日志` 命令打开本地诊断日志
（只记录扫描耗时、文件数、站点数、置信度统计与应用结果摘要，不记录源码内容）。

只想查看嵌套声明时，把光标放在函数名上，连按 `Ctrl+Shift+R`、`Ctrl+Shift+L`（或执行
`Signature Refactor: 查看函数层级结构…`），小窗会直接展开「函数层级结构」区域。

## 小窗里的操作

| 操作 | 效果 |
| --- | --- |
| 单击圆角框 / 聚焦后按 `Enter`、`F2` 或空格 | 就地输入；未命名参数可以在这里补名字 |
| 输入时 `Enter` / `Tab` | 确认当前编辑 |
| 输入时 `Esc` | 放弃当前编辑，恢复原值 |
| **长按参数组**（默认 0.2 秒）后拖动 | 调整参数顺序，蓝色竖线表示插入位置 |
| 拖动组左侧的 `⋮` 手柄 | 立即进入拖动，不用等长按 |
| `Alt` + `←` / `→` | 键盘移动当前聚焦的参数组 |
| 点击「受影响的调用处」标题 / 聚焦后 `Enter` 或空格 | 展开或折叠预览列表 |
| 勾选 / 取消勾选调用处左侧的复选框 | 决定这一处调用是否参与本次重排；`hint` 模式置信度标签只作提示，`filter` 模式会自动取消并锁定“不匹配”的调用处 |
| 点击「预览 diff」 | 在 VS Code 的 diff 编辑器里查看整个文件的修改前后对比（不写入磁盘） |
| 点击「函数层级结构」标题 / 聚焦后 `Enter` 或空格 | 展开或折叠整棵层级树 |
| 层级树内 `↑` / `↓` / `Home` / `End` | 在可见节点间移动焦点 |
| 层级树内 `←` / `→` | 折叠当前节点 / 展开当前节点或进入第一个子节点 |
| 层级树内 `Enter` / 空格 | 展开或折叠当前节点 |
| 点击层级树右上角的展开/折叠图标 | 一次展开或收起所有节点 |
| `Esc`（不在编辑状态时） | 取消，什么都不改 |
| `Ctrl/Cmd` + `Enter` | 应用修改 |
| 单击「应用修改」 | 应用修改并关闭小窗 |

所有可交互元素都有可见焦点环（`--vscode-focusBorder`）；主按钮最小 44×44 CSS px，
触控指针下参数组与拖动柄同样放大到 44px 高。

小窗实时显示：

- **校验结果**：非法标识符、重复参数名、参数名与函数名相同、类型文本括号不配对等；出错时「应用修改」禁用。
- **受影响的调用处**：逐条列出 `L行号  改前 → 改后`；无法安全改写的调用会标注原因并保持原样；可安全改写的行带复选框和语言服务器置信度标签（`语义` / `未验证` / `不匹配`）。`filter` 模式下“不匹配”行会显示“语义不匹配：已按语义过滤排除”，复选框保持禁用状态；若语言服务器对所有可勾选调用处都没有返回定义，会显示“语言服务器未返回定义，未应用语义过滤”的提示。
- **完整 diff**：应用前可打开只读的整文件前后对比，未勾选的调用处保持原样；关闭 diff 不会修改文档。
- **加载状态**：应用期间按钮禁用并显示行内 spinner，同时用状态栏提示进度，不会弹出打扰式通知。

## 语义校验模式与诊断

调用处按“函数名 + 实参个数”做文本级匹配，再用语言服务器的 definition provider 只读确认每个调用处实际指向的声明，
标注 `语义`（指向正在重构的声明，或同文件/配对文件中将同步的同签名声明）、`不匹配`（指向当前文件里的其它声明）或
`未验证`（没有返回可用定义）。`signatureRefactor.semanticCheck` 提供三种模式：

- `hint`（默认）：只显示置信度标签，绝不自动改变勾选——与 0.6.x 行为一致。
- `filter`：在标签基础上自动取消勾选并**锁定**所有“不匹配”的调用处（本地与其它文件），行上显示
  “语义不匹配：已按语义过滤排除”；`语义` 与 `未验证` 行仍可正常勾选。切回 `hint`/`off` 时只释放自动排除项，
  手动取消勾选的选择保持不变。点击“应用修改”时宿主端会再次强制同一规则：先等待当前状态的语义结果至多
  `semanticTimeoutMs`，在预算内完成则把全部 `mismatch` 调用处强制并入本次排除；超时则按用户已有勾选继续并在诊断日志记录。
- `off`：不发送任何 definition 请求、不显示置信度标签，也不做语义过滤。

每个 definition 请求都有 `semanticTimeoutMs` 超时（默认 1500 ms）；连续 8 次超时会触发熔断，剩余调用处立即按
`未验证` 处理，不会对几百个站点逐个等待超时。本地/远程 resolver 与重叠代共享一个模块级 4 槽并发闸门：
**同一时刻占槽或被等待的 definition 请求最多 4 个**；等待槽位计入该请求的 `semanticTimeoutMs` 预算并响应取消。
已超时的底层 `executeDefinitionProvider` 调用无法取消，可能短暂残留（槽位已释放/移交），由连续超时熔断在 8 次后
停止继续发送。所有可勾选调用处（本地 + 跨文件）都会检查，不受 `maxImpactItems`
预览条数限制；同文件的原型/定义与 C/C++ 配对头文件中的同签名声明会被识别为同一函数。若语言服务器不可用或所有
可勾选调用处均为 `未验证`，`filter` 模式不会自动排除任何调用处，只显示“语言服务器未返回定义，未应用语义过滤”的提示。

跨文件扫描期间会在状态栏显示 `$(sync~spin) Signature Refactor: 已完成/总数` 进度，扫描结束、失败或面板关闭时立即
隐藏并释放。`Signature Refactor: 查看诊断日志` 命令打开本地 Output 通道，记录 `[scan]` / `[confidence]` / `[apply]`
结构化英文摘要（耗时、候选/扫描文件数、条目数、站点数、置信度计数、超时/熔断、应用结果与原因码），**绝不记录源码、
参数名、表达式、函数体或文件路径**；日志只在本地内存/输出面板中，不发网络请求、不做遥测。

## 函数层级结构（函数指针 / typedef / 嵌套声明符）

C 的复杂声明按「右左法则」读。`samples/question.c` 里的

```c
typedef int (*Function_Pointer)(int,int);
Function_Pointer Function_shift(int shift, Function_Pointer srcF);
```

表示 `Function_shift` 的返回类型和参数 `srcF` 都是指向 `int (int, int)` 的函数指针。
小窗会同时显示 alias 名、`typedef` 标记和展开后的真实类型：

```text
Function_shift
├─ 返回类型：指向函数的指针 Function_Pointer (typedef) → int (*)(int, int)
│  ├─ 参数 1：int
│  └─ 参数 2：int
└─ 参数
   ├─ shift：int
   └─ srcF：指向函数的指针 Function_Pointer (typedef) → int (*)(int, int)
      ├─ 参数 1：int
      └─ 参数 2：int
```

层级树直接来自声明符语法树，不是针对示例写的规则；`void (*signal(int, void (*)(int)))(int);`、
函数指针形参（具名/匿名）、函数指针数组 `int (*handlers[3])(int)`、
返回「函数指针数组」的 `int (*(*factory(void))[4])(int)` 都会展开对应的子节点。

- **当前文件 typedef 递归展开**：文件顶层的 `typedef` 别名会展开到真实类型，支持函数指针别名、
  typedef 链、函数指针数组和指针组合；数组尺寸按原文保留（如 `[1 << 2]`）。循环别名或超过
  12 层的展开会显示可读的循环/截断标记，不会无限递归，也**绝不改写源码**。
- **复杂声明按字段编辑**：返回函数指针或带 `(*name(...))` 嵌套声明符的函数，函数名、参数名、
  参数顺序（以及普通参数类型）都可以在小窗里修改；改动基于原始声明符 token 区间，不会拿展开后的
  alias 视图去改写源码。返回类型保持只读并说明原因，但「应用修改」仍可用于名称/参数改动。
- **写后校验**：应用前会把渲染结果用新文本重新解析一遍（重新生成词法屏蔽层，不复用旧 mask），
  函数名、参数顺序、改动过的类型与返回类型中任何一项与请求不一致，就拒绝写入并保持文档不变。
- **无注释丢失**：重排参数时，参数边界上的注释跟随原参数移动：尾随注释跟随原参数，紧贴下一个参数
  的前置注释/注释组跟随下一个参数。行注释（`//`；Python 为 `#`）渲染时逗号一定在 `//` 之前，右括号另起一行，
  绝不吞掉后续代码；多个块注释按原顺序保留。重排后校验器会重新统计注释集合，任何丢失或改动都拒绝写入。
- **无障碍**：每个节点是一个 `treeitem`，带 `aria-level` / `aria-expanded`；树支持方向键、`Home` / `End`、
  `Enter` / 空格与 roving tabindex，展开按钮是带 `aria-label` 的真实 `<button>`。
- **配置热更新**：改语言、字体、字号、配色后已展开的树原地刷新，不丢展开状态。

## 应用修改时到底改了什么

以 `int combine(int a, int b)` 改成 `int subtract(int b, int a)` 为例：

1. **函数声明**：返回类型、函数名、每个参数的类型和名字、参数顺序；同一文件里签名相同的其它
   同名声明（如原型与定义）同步改写——未显式改名时各自保留原有参数名，新参数的默认值不重复写入
   多个声明，每个同步声明都会在渲染后重新解析校验。同名但签名不同的声明（可能是重载）保持原样并提示。
2. **函数体与参数默认值**：所有对参数的引用按「旧名 → 新名」重命名；`obj.a`、`p->a`、`Ns::a` 不会被误改。
3. **函数名的所有出现处**：声明、调用、`&f` 取地址、函数指针赋值等。
4. **当前文件内每个调用处**：按新顺序重排实参；嵌套调用 `f(f(1, 2), 3)` 从内到外改写。
5. **工作区其它文件里的调用处、配对声明与模块绑定**：
   - 调用处只重写函数名 token 与实参顺序，不碰远程文件里的 `&f` 取地址或其它同名文本。
   - C/C++：通过直接 `#include` 配对的头文件/实现文件里，签名相同的同名声明（原型/定义）按与同文件多声明
     相同的规则同步——参数顺序、类型、返回类型、改名与增删参数都会改写，未显式改名时保留目标声明自己的参数名；
     同名但签名不同的声明保持原样并显示为跳过行，只含不同签名声明的配对文件完全不动。
   - TS/JS：通过相对路径 `import`/`export` 解析到的绑定同步改名——无别名且局部名可安全重命名的具名 import
     直接改导入名与调用点；局部名还被当作值使用、或被排除/语义过滤保留的调用处仍引用旧局部名时，回退为
     `新名 as 旧局部名`（避免生成悬空标识）；`export { ... } from`、本地 `export { ... }` 与 `export *` 链路把改名
     继续传给下游 importer；显式别名（`as`）只改来源名并保留别名，默认导入与命名空间导入保持局部名，
     `import type` / `export type` 不参与改写。
   - 应用前逐个核对文件版本与 mtime，任何文件在扫描后发生变化就整体取消并重扫。
   - `semanticCheck = filter` 时，应用前会等待当前状态的语义置信度任务至多 `semanticTimeoutMs`，并把所有
     `mismatch` 调用处强制并入本次排除（本地与跨文件）；超时未完成时按用户当前勾选继续并在诊断日志记录。

所有修改（包括跨文件的调用处、配对声明与模块绑定）合成**一次** `WorkspaceEdit`，一次撤销即可整体回退。

**Python 专属改写规则（v0.8.0 第一阶段）**：

- **函数与参数改名**：函数改名扫描整个文件的 CODE token（跳过 keyword 标签与字符串/注释）；参数改名只扫描**函数体**（包含切片上界 `items[start:end]`、紧凑字典 `{"k":x}`、`lambda q:x`、单行 suite `if c:x` 等 `:` 后的引用；`:` 不再当作成员访问）与声明处的参数名本体，跳过 `.` 成员访问与 keyword 标签。参数列表/返回注解按 Python 语义在外层作用域求值，**不改写**参数注解、默认值、返回注解里的同名标识符（例如 `def g(x, y=x)` 重命名 `x` 后默认值 `y=x` 保持不变）。调用处 `name=` 标签同步改名；`other(a=1)` 标签不受影响，`x = 1` / `f(x)` / `(x := 1)` / `{x: 1}` 正常识别。参数类型注解从无到有在 `nameEnd` 插入 `: T`（`*args` → `*args: T`），返回注解从无到有插入 ` -> T`；清空已有注解仍拒绝。
- **重排**：仅普通形参可移动；`self`/`cls` 首参固定在首位、尾部连续 `*args`/`**kwargs` 固定在末尾，二者都不可删除，伪造载荷会被 planner 拒绝。调用处只重排前导连续 positional 实参；keyword 块保持原相对顺序并同步改名后的标签；含 `*`/`**` 解包的调用在实参需要变化时整体跳过（`starred-args`），仅函数名或 keyword 标签改名时仍改名；调用列表重建后不保留尾逗号。绑定方法调用按省略隐式 `self`/`cls` 映射实参。
- **删除与新增**：删除普通形参时按位置裁剪位置实参、删除同名 keyword 块；含解包或注释导致无法安全裁剪的调用跳过。新增带默认值的形参时调用保持不变；新增必填形参时把调用处实参插入前导 positional 段末尾（keyword 块之前、`*args` 吸收的剩余位置实参之前），依赖默认实参或省略实参的调用跳过；已有形参默认值不提供编辑。
- **f-string 护栏**：本地函数改名（全文件）或参数改名（函数体）一旦发现插值 `{...}` 内仍引用旧名，fail-closed 并报告行号；实参结构变化（删除形参、重排、非恒等 permutation、新增必填或带 `callArg` 形参）时，若全文件任一 f-string 插值内出现 `函数名(` 调用形态同样 fail-closed（含行号）；参数改名或删除时，若插值内同时出现 `函数名(` 与旧参数名（如模块级 `f"{f(a=1, b=2)}"` 的 keyword 实参），也 fail-closed 并报告行号。仅修改注解/返回注解、新增带默认值形参（无 `callArg`），以及模块级普通变量插值（如 `f"global {x}"`）不拦截。检测到 f-string 存在未闭合/不受支持的插值（如 Python 3.12 同引号嵌套 `f"{d["k"]}"`，词法会把内部文本暴露为 CODE）时，任何函数/参数改名都 fail-closed，绝不改写字符串内容。**同作用域联动声明**（重复 `def`，如 `if/else` 分支）的 body 同样纳入参数改名 f-string 护栏与 usage 删除确认统计（普通 CODE 与 f-string 插值均按该声明槽位参数名计数）。远程 `.py` 文件 f-string 内的调用 / 引用不做静态改写。
- **作用域与同步**：`qualifier` 与内部 `scopeKey` 基于完整作用域链（嵌套类 `A.C.` vs `B.C.`、函数内局部类 `f.C.` vs `g.C.`、不同外层函数内同名嵌套函数通过 `scopeKey` 区分；`if`/`for`/`with`/`try`/`match` 等控制流块透明）；同一类/同一函数内（含 `if/else` 分支）的同签名重复 `def` 仍联动，不同外层作用域不联动。
- **其它**：`**kw` 字典键不改写；参数表纯注释尾随块（Black 风格尾逗号后的 `# comment`、独立注释行、空注释参数表 `def f( # no params\n):`）按 fail-closed 处理并返回专门的 comment-only 错误文案；多行装饰器（`@deco(\n arg\n)`）参与 `@property` 系列检测；被跳过的调用仍会同步函数改名与显式改名的 keyword 标签（不重排实参），请在预览中核对这些跳过行；Python 跨文件只改调用处，不做声明同步或 `import` 绑定。接收者识别仅按首参名称 `self`/`cls`，将其改名（如 `this`）后重新打开时不再识别隐式接收者/锁定首参。

## 跨文件调用与声明同步（项目层）

- 打开面板后在后台调用 `workspace.findFiles` 扫描工作区，只读取与当前文件同语言族的源文件；
  活动文件本身与 `node_modules` / `.git` / `.svn` / `dist` / `out` / `build` / `target` 等构建输出目录直接跳过。
- 打开文件前先用文本预过滤：不含函数名、也不含相关 `#include` / 模块语法的文件不会进入完整解析。
  文件读取走有界并发池（默认 4、上限 8）；候选 URI 会先按归一化路径排序，再应用站点上限与汇总，因此**对同一候选集合**
  即使 `findFiles` 返回顺序不同，达到 `scanMaxSites` 时保留的完整文件前缀也一致。当工作区匹配文件数超过
  `fileLimit + 1` 时，`findFiles(pattern, exclude, fileLimit + 1)` 返回哪个子集由 VS Code 决定，本扩展只保证
  所收到候选集合内的顺序确定，不保证跨不同 `findFiles` 子集相同。
  扫描期间状态栏显示进度（`已完成/总数`，跳过、读取失败与预过滤的文件也计入完成数），并在完成、失败或取消时释放。
- 每个候选文件用 `workspace.openTextDocument` 读取（拿到正确的编码与换行），复用同一套
  `classifyCode` + `findCallSites`，再交给**只改调用处**的编辑计划器；只有配对成功的文件才会同时同步声明或模块绑定。
- **C/C++ 头文件 ↔ 实现文件配对**：解析直接 `#include "..."` / `#include <...>`（忽略注释、字符串与宏 include），
  按相对目录、工作区根目录与唯一路径后缀解析目标文件，两个方向都生效（活动头文件 ↔ 包含它的实现文件，
  活动实现文件 ↔ 它包含的头文件）。配对文件里签名相同的同名声明随参数顺序、类型、返回类型、改名与增删参数同步，
  调用处一并重排/改名；同名但签名不同的声明保持原样，在面板中以“跳过”行显示原因。
- **TS/JS `import`/`export` 配对**：解析静态 ES 模块相对路径说明符（`./`、`../`），支持扩展名省略、
  `index` 文件与 `.js` → `.ts/.tsx/.d.ts/.mts/.cts` 映射，沿 `import`/`export ... from`/`export *` 建立模块图。
  活动模块导出被改名时，具名 import 的局部名若只在导入 token 与调用点出现，就直接同步导入名与调用点；
  若局部名还被当作值使用或新名字会与已有绑定冲突，则回退为 `新名 as 旧局部名` 并保留调用名。
  `export { name } from` 与本地 `export { name }` 同步改写并继续向下游传播，`export *` 原样透传改名；
  显式别名（`as`）只改来源名、保留别名本身；默认导入、命名空间导入与 type-only 导入/导出不会被改写。
- 默认上限：120 个文件、300 处调用、2 MB 文本，可用 `signatureRefactor.scanMaxFiles` /
  `scanMaxSites` / `scanMaxFileSizeKB` 调整；达到上限会停在完整文件边界并在面板里提示
  “部分文件未检查”，不会悄悄截断。应用前等待运行中扫描的最长时间由 `scanTimeoutMs` 控制。
- **Python 跨文件**：只扫描 `.py` 文件（`findFiles` 模式 `**/*.{py}`，不含 `.pyi`）并按 `python` 语言族过滤；
  只改写调用处（函数名、keyword 标签与前导 positional 实参），不做跨文件声明同步或 `import` 绑定；
  f-string 内的调用按整段 STRING 跳过（见「Python 边界说明」）。
- 文件按相对路径分组；每个可勾选的调用处对应一个复选框，文件头有全选/半选状态（只统计未被语义过滤自动排除的行）；
  同步的声明与 `import`/`export` 绑定以不可勾选的“声明 / 绑定”行列出改前 → 改后（或跳过原因）。
  语言服务器的“语义 / 未验证 / 不匹配”标签同样会出现在远程行上；覆盖全部远程调用处（不受 `maxImpactItems` 或文件数截断影响）。
- 跨文件计划若出现冲突、重叠或渲染后校验失败，错误会并入面板校验并阻止应用，不会只改当前文件。
- 应用前重新打开每个受影响文件，比较扫描时的版本、全文与 mtime/size；任一不一致就整体取消，
  面板自动重新扫描，不会出现“先改一半”的中间状态。
- 关闭 `signatureRefactor.crossFileCallSites` 后不启动扫描，行为与旧版一致（只改当前文件）。

## 安全性设计

- 调用处只在「能确定等价」时改写：实参个数与形参个数一致（或可变参数足够多）才重排，否则跳过并说明原因。
- Python 额外约束：解析层对 `self`/`cls`、尾部 `*args`/`**kwargs` 与参数顺序 fail-closed；planner 校验 pinned 首参与
  variadic 尾，伪造载荷直接拒绝；含解包/注释的调用在实参需变化时跳过；f-string 插值护栏在改名会漏改时 fail-closed 并报行号。
- 参数默认值里的表达式跟着参数一起移动，多行参数列表按**位置**保留缩进与换行；参数边界上的注释跟随原参数移动，
  行注释（C 风格 `//` 与 Python `#`）前先落逗号并把右括号换行，多个块注释按原顺序保留。
- 小窗打开期间文档被修改时，用「同名 + 参数个数 + 参数原文」重新定位函数；定位不到就提示重新打开，绝不猜测。
- 复杂声明在编辑前逐字段确认原始 token 区间（函数名、每个参数名/类型、参数列表边界）；任一字段无法精确定位时，
  只读该字段或整面板只读，并给出可读原因，绝不生成猜测性的替换。
- 每次应用前重新解析渲染后的文本；上下文不完整、解析失败、函数名偏移与请求不一致、参数/返回类型不符合请求时，
  直接拒绝并保持文档不变。
- 构造函数不能单独改名；可变参数 `...` 必须保持在最后；Python 的 `self`/`cls` 与尾部 `*args`/`**kwargs` 固定在原位且不可删除；违反时直接报错并禁用应用。
- 跨文件应用前逐个重开文件核对 version / 全文 / mtime / size；扫描后任何变化都会原子取消并重扫。
- 跨文件只改能确定配对的内容：调用处只重写 `name(...)` 调用 token 与实参顺序；TS/JS 只在模块图解析到活动模块时
  改写 `import`/`export` 绑定（局部名不安全时回退为显式别名，默认/命名空间/类型导入保持原位）；C/C++ 只同步
  直接 `#include` 配对文件中签名相同的声明。未配对的远程文件不会碰声明、`&name`、函数指针赋值等其它出现处。

## 支持范围

| 级别 | 语言 | 说明 |
| --- | --- | --- |
| **完整支持** | C / C++ / CUDA / Objective-C(++) | `Class::method`、构造函数初始化列表、`const`/`noexcept`/`override` 等后缀、模板、默认参数、函数指针形参与返回值、函数指针数组、C 风格 `...`；复杂声明见下 |
| **完整支持** | TypeScript / JavaScript / TSX / JSX | `function`、类方法、箭头函数（含单参数无括号）、返回类型注解、可选参数、剩余参数、泛型、装饰器、类字段箭头函数、解构参数（可整体拖动，不单独改名） |
| **基础支持（已测试）** | Java | 前导修饰符（`public`/`private`/`protected`/`static`/`final`/`abstract`/`synchronized`/`native`/`strictfp`/`default`/`transient`/`volatile`，可重复任意顺序）、注解（`@Override`、`@SuppressWarnings("...")`、全限定注解，可同行或单独行、可多个；注解参数里的括号先被剥离）、方法级类型参数 `<T, U extends X>`、泛型返回/参数类型（如 `List<String>`、`Map<String,Integer>`）、`throws A, B.C` 后缀、接口/抽象方法声明（`int foo(int a);`）。已知不支持（安全失败为 `not-a-function`，不会生成编辑）：构造器；带括号头的类型声明（`record Point(...)`、`enum E(...)`、`interface I(...)`、`class C(...)`，含嵌套/带注解形式）；`@interface` 注解类型；`new` 表达式；**强转/表达式括号前缀**——剥离修饰符/注解后的返回类型前缀只要包含 `(` 或 `)` 即拒绝（如 `base + (int) foo(1)`、`(Foo) f()`、`c ? (Foo) f() : b`、`(List<String>) get(1)`）。其它 Java 新语法细节（如注解内复杂表达式）未专门验证 |
| **基础支持（已测试）** | C# | 前导修饰符（`public`/`private`/`protected`/`internal`/`static`/`abstract`/`virtual`/`sealed`/`override`/`async`/`extern`/`unsafe`/`partial`/`new`/`readonly`/`ref` 等）、前导特性 `[Attr]` / `[Attr(...)]`（可多个）、方法名后泛型 `Foo<T>(...)`、泛型返回类型（如 `Task<int>`）、默认参数（`string b = "x"`，遵循“默认参数必须在后”的排序校验）、**元组返回类型**（`(int, int)`、命名元组、多行元组、嵌套元组 `((int, int), string)`、`Task<(int, int)>` 等）。已知不支持（安全失败为 `not-a-function`）：`where T : ...` 泛型约束、表达式体成员（`=> ...`）、构造器与析构器、`record` / `record struct` / `record class`、带参数列表的类型声明（C# 12 主构造器 `class/struct/interface/enum Foo(...)`）、`delegate` 委托声明、显式接口实现（`IFoo.Bar(...)`）、索引器/属性/运算符声明；**括号前缀按结构判定**——尖括号外层（generic 深度 0）不出现圆括号，唯一例外是整个前缀恰好是一个完整的圆括号组且外层组内有顶层逗号（元组）；因此 `(Foo)`、`(Dictionary<int, string>)`、`(ValueTuple<int, int>)`、`((int, int))` 后接调用、`count + (int)Compute(3)`、`(Foo)Bar(1) + Other(2)`、`c ? (Foo)Bar(1) : b` 等强转/表达式均拒绝，而 `Task<(int, int)>`（括号在尖括号内）与 `(Dictionary<int, string>, List<int>)` 等合法元组保留 |
| **基础支持（已测试）** | Dart | 返回类型在参数前（如 `Future<int>`）、参数列表后的 `async` / `async*` / `sync*` 再进入函数体；普通方法签名改名/重排/改返回类型（含普通 `static` 方法、泛型方法）。已知不支持（均安全失败为 `not-a-function`）：箭头函数体（`=>`，含 `async =>`）；命名参数组 `{...}` 与可选位置参数组 `[...]`（以及内部使用这些括号的函数类型/record 参数）；构造器（`A(...)`、`A.named(...)`、`const`/`factory`/`external` 形式）；新式 `typedef X = ... Function(...)`；getter/setter；带 `@` 注解/metadata 的方法以及 `external`/`abstract` 方法声明；运算符声明 |
| **基础支持（已测试）** | Python | `def` / `async def`（同行空格/Tab、`(` 紧跟函数名）、`@staticmethod` / `@classmethod` / `@overload` 等装饰器、`name` / `name: ann` / `name = default` / `name: ann = default` / `*args` / `**kwargs`、`->` 返回注解、单行体与缩进块体、类方法完整作用域链 `qualifier` / `scopeKey`（不同类、嵌套/局部作用域同名方法不同步）；函数改名、参数改名（函数体引用 + 调用处 `name=` keyword 标签同步）、参数/返回类型注解增改（清空拒绝）、重排（仅普通形参；`self`/`cls` 首位钉死、尾部 `*args`/`**kwargs` 链固定末尾且不可删除）、删除普通形参、新增形参（默认值调用不变 / 必填插入前导 positional 段末尾）。f-string 插值护栏、keyword-only 改名预览与跨文件 `.py` 调用处扫描见下方「Python 边界说明」。安全失败（`not-a-function`，不会生成编辑）：裸 `*`/`/` 分隔符、`@property` / `cached_property` / `.setter` / `.getter` / `.deleter`、PEP 695 `def f[T] (…)`、解包或非 ASCII 参数名、参数列表/返回注解中的反斜杠续行、非法参数顺序、缺失/错误缩进函数体、`(` 未紧跟函数名等 |
| **暂不支持（已从激活语言移除）** | Rust、Kotlin、Swift、Go、PHP | 不再出现在 `activationEvents`，打开面板会明确提示“暂不支持该语言”，不会用错误的通用解析生成非法原型或改写代码 |

### Java / C# / Dart 边界说明

- 这三种语言共用 C 风格 `Type name` 形参拼写，但方法前导修饰符、注解/特性与 `throws` 均为语言专属处理；
  C/C++/TS/JS 的既有行为不变（前置词表与后缀分类按语言分派）。
- 面板只替换返回类型本身：前导修饰符、注解/特性与 `throws` 子句保留在原位；返回类型在参数前的语言支持编辑返回类型。
- Java / Dart 没有默认参数值（添加参数时必须提供调用处实参）；C# 支持默认参数并会校验默认参数必须排在必填参数之后。
- 语言服务器语义校验（`semanticCheck`）对这三种语言同样生效，但准确度取决于对应语言服务器是否提供 definition provider。

### Python 边界说明

Python 为 **v0.8.0 第一阶段基础支持（已测试）**，与 C/C++/TS/JS 一样同时支持面板编辑、本地调用处改写与跨文件 `.py` 调用处扫描：

- **支持**：`def` / `async def`、`@staticmethod` / `@classmethod` / `@overload` 等普通装饰器（含多行装饰器）、`name` / `name: ann` / `name = default` / `name: ann = default` 参数、`*args` / `**kwargs`（可带注解）、`->` 返回注解、单行体与按逻辑行缩进栈 / 括号 / 三引号 / 反斜杠续行推进的块体；函数改名、参数改名（**仅函数体引用** + 调用处 `name=` keyword 标签同步，扫描跳过 `.` 成员访问与 keyword 标签）、参数与返回类型注解增改（从无到有分别插入 `: T` 与 ` -> T`，清空仍拒绝）、重排（仅普通形参；`self`/`cls` 首参钉死首位且不可删除、尾部连续 `*args`/`**kwargs` 固定末尾且不可删除）、删除普通形参、新增形参（带默认值调用不变；必填插入前导 positional 段末尾、keyword 块之前、`*args` 吸收实参之前；支持零参、`*args`、`**kwargs` 组合）。绑定方法调用按省略隐式 `self`/`cls` 映射实参。词法上未闭合的单/双引号字符串止于未转义换行（后续 `def` 仍可正常解析），`\`+换行仍是字符串续行，未闭合三引号到 EOF。
- **keyword 标签、作用域与重排**：参数改名时，调用处 `name=` 的标签同步改名；`other(a=1)` 的标签不会被误改，而 `x = 1`、`f(x)`、`(x := 1)`、`{x: 1}` 中的同名标识符正常识别；`:` 在 Python 中不再视为成员访问，切片上界 `items[start:end]`、紧凑字典 `{"k":x}`、`lambda q:x`、单行 suite `if c:x` 均正确改名并计入 usage。参数注解、默认值与返回注解在外层作用域求值：参数改名**不改写** header 中的同名标识符，usage 也不把 header 注解/默认值计为体内使用。重排只作用于**前导连续 positional 实参段**，keyword 块按原相对顺序保留；含 `*`/`**` 解包（`starred-args`）、注释或位置实参出现在 keyword/解包之后的调用（`ambiguous-args`）在实参需要变化时跳过，仅函数改名 / 参数改名本身仍会生效；依赖默认实参的调用在新增必填参数时跳过（`partial-args`）。调用列表重建后**不保留尾逗号**（合法且被测试/文档覆盖），多行调用的缩进按位置保留。
- **安全失败（解析层 fail-closed）**：裸 `*` / `/` 分隔符；元组/列表解包或非 ASCII 参数名；`*args`/`**kwargs` 带默认值、非法参数顺序（`*args` 后只能接 `**kwargs` 或结束、`**kwargs` 必须最后、必填参数不能排在默认值参数之后）；`@property` / `cached_property` / `.setter` / `.getter` / `.deleter`（含带限定名的末段；向上扫描支持跨行装饰器，如 `@property` 下方/上方的 `@some.decorator(\n arg\n)`）属性声明；PEP 695 `def f[T] (…)` 泛型函数；`(` 未紧跟函数名；参数列表或返回注解中的 CODE 反斜杠续行；顶层换行前缺少 `:` 或空返回注解；**仅含注释的参数块**（Black 风格尾逗号后的 `# last` 注释、参数表内独立注释行、空注释参数表 `def f(  # no params\n):`）——统一 fail-closed 并返回专门的 comment-only 错误文案（不再误报为解包/复杂参数）；函数体缩进校验失败——逻辑行缩进栈要求缩进等于栈顶、仅在上一逻辑行以顶层 `:` 开块时允许更深入栈、合法 dedent 必须落在外层层级，tab/空格混用、错位缩进（含块内 3 空格行）、非法 dedent、缺失缩进 suite 与函数体缩进缺失一律 fail-closed；空白行/纯注释行跳过，括号内/三引号内/反斜杠续行不做缩进检查。以上返回 `not-a-function`，不会生成非法原型或改写代码，合法嵌套 `if`/`for`/`while`/`try`/`with`/`match`/`class`/`def`、装饰器、单行 suite、列 0 多行字符串/括号/反斜杠续行保持通过。
- **作用域链与同步边界**：`qualifier` 与内部 `scopeKey` 基于完整作用域链计算（嵌套类 `A.C.` vs `B.C.`、函数内局部类 `f.C.` vs `g.C.`、不同外层函数内同名嵌套函数通过 `scopeKey` 区分；`if`/`for`/`with`/`try`/`match` 等控制流块透明）；`syntax: 'method'` 仅当直接处于类作用域（到最近类之间没有 `def`）时为 true，嵌套函数对外 `qualifier` 仍为 `''` 但由 `scopeKey` 区分。不同外层作用域的同名同签声明不联动；同一类/同一函数内（含 `if/else` 分支重复 `def`）按现有规则仍联动。Python 不参与跨文件声明同步或 `import` 绑定，跨文件只扫描 `.py`（**不含 `.pyi`**）并按 `python` 语言族过滤，只改写调用处。
- **f-string 护栏**：带 `f/F` 前缀（含 `fr/rf`）的 f-string 在词法阶段整体按 STRING 处理；本地函数改名（全文件）或参数改名（函数体）一旦发现插值 `{...}` 内仍有同名标识符（`\bname\b`，含 `{{`/`}}` 转义、嵌套括号/字符串与未闭合失败的保守处理），规划器 **fail-closed** 并报出所在行号。实参结构变化（删除形参、重排 / 非恒等 permutation、新增必填 / 带 `callArg` 形参）时，全文件任一 f-string 插值内出现 `\b函数名\s*\(` 调用形态即 fail-closed；参数改名或删除时，插值内同时出现该调用形态与旧参数名（覆盖 `f"{f(a=1)}"` 这类 keyword 标签）也 fail-closed。仅改注解/返回注解、新增带默认值形参（无 `callArg`）、模块级普通变量插值（如 `f"global {x}"`）不拦截。**Python 3.12 同引号嵌套 f-string（如 `f"{d["k"]}"`）不在支持范围**：词法会提前截断并把内部文本暴露为 CODE；护栏检测到 f-string 插值未闭合时会让所有函数/参数改名 fail-closed 并报行号，绝不改写字符串内容。同作用域联动声明（重复 `def`，如 `if/else` 分支）的 body 也纳入参数改名 f-string 护栏；usage 删除确认统计同样合并联动声明 body（普通 CODE 与 f-string 插值）。参数只在 body f-string 插值内使用时仍计为已使用（删除走确认弹窗）；**远程 `.py` 文件 f-string 内的调用 / 引用不做静态改写**，需要人工核对。
- **其它约定与已知限制**：已有形参默认值不提供编辑；`**kw` 字典键不改写；参数表纯注释尾随块按 fail-closed 处理；被跳过的调用只同步函数改名与已显式改名的 keyword 标签，不重排实参（同时重排 + 改 keyword 标签时请在预览中核对被跳过的行）；显式传入 `self`/`cls` 的未绑定调用（如 `A.m(obj, a, b)`）会因实参个数不符被跳过；**接收者识别仅基于首参名称 `self`/`cls`**，将其改名（如 `def m(this, ...)`）后重新打开面板时首参不再视为隐式接收者 / 不再 pinned，绑定方法调用的实参映射可能跳过或错位一参，改回 `self`/`cls` 才能恢复；**函数体内变量注解**（如 `y: T = x`）中冒号后的同名类型名会按词法规则随参数改名一起改写（`T→U` 变为 `y: U = x`），改名后请检查体内注解；新增默认值 / 必填实参表达式仍复用通用表达式校验（不能含 `;`、`//`、`/*` 或顶层逗号）。

### C/C++ 复杂声明

已覆盖（有单测与 `test/fixtures/` 回归）：

- 返回函数指针：`int (*Function_shift(int (*srcF)(int,int), int shift))(int,int);`
- 经典 `signal` 及其匿名函数指针形参：`void (*signal(int, void (*)(int)))(int);`
- 具名/匿名函数指针形参、函数指针数组形参：`int (*handlers[3])(const char *, int)`
- 返回「函数指针数组」：`int (*(*factory(void))[4])(int);`
- 括号声明符：`int (*p)[3]`、`int *f(int)`、`int (*f())(int)`
- 当前文件顶层 typedef 展开：函数指针别名、typedef 链、函数指针数组（尺寸表达式原文保留）；
  循环与深度截断带可读标记。
- 复杂声明支持改名、改参数名、重排参数与普通参数改类型；函数指针形参作为一个完整 chunk 原子移动，
  内部 `(StageCallback, int)` 的逗号绝不会被当成外层分隔符；返回类型只读，编辑后重新解析校验。
- 模板类外定义限定符：`int Box<T>::get(int i)`、`ns::Box<std::vector<T>>::get(int i)` 与构造器 `Box<T>::Box(int i)`
  可正常解析并编辑；只有「无返回类型且限定名末段与函数名相同」（如 `Foo::Foo(...)`、`ns::Foo::Foo(...)`）
  才识别为构造器，`Math::add(5, 6)` 等静态限定调用不再被误判为伪构造器声明。
- 多层嵌套会递归展开为层级树（最多 12 层 / 240 个节点，超出部分截断）。

没有完整建模、会降级而不是乱改的情况：

- 成员指针 `T C::*`、`decltype(...)` / `typeof(...)` 类型、带括号的属性 `__attribute__((...))`；
- K&R 风格参数声明、`[]` 里含标识符的变长数组、宏展开后的声明文本；
- 位域只作为参数/成员文本的一部分保留，不提供结构化的位宽编辑；
- 单个参数类型无法结构化时，该参数仍按原文显示，只是不生成层级分支；
- 整个声明符无法安全定位时不打开面板，直接给出可读原因；任何输入都不会让扩展崩溃或生成猜测性的编辑。

## 已知限制

- **跨文件同步的边界**：只配对直接 `#include "..."` / `<...>` 的 C/C++ 头文件与实现文件（相对目录、工作区根目录
  与唯一路径后缀解析；不解析宏 include、传递 include、`#if` 分支或构建系统包含路径），以及静态、相对路径的
  TS/JS ES `import`/`export`（扩展名/`index` 回退与 `.js` → `.ts/.tsx/.d.ts/.mts/.cts` 映射；不解析 `tsconfig`
  路径别名、裸包名、`require`、动态 `import()`、命名空间导入的值改写与默认再导出链路）。配对文件里同名但签名
  不同的声明保持原样并提示；跨文件仍按文本级同签名与模块图匹配，**不会用 LSP 生成编辑或发现新调用处**。
  语义校验通过 `vscode.executeDefinitionProvider` 只读确认每个已发现的调用处指向的声明，准确度取决于是否存在
  可用的语言服务器（没有语言服务器时所有站点为“未验证”，`filter` 模式不会自动排除任何调用处）。
- **语义校验的边界**：只比较 definition provider 返回的位置与“活动声明/同步声明/配对声明”名区间是否重叠；
  重载或同名方法可能返回多条位置，命中任一接受范围即视为 `语义`；同文件原型+定义与 C/C++ 直接 `#include` 配对
  头文件声明已纳入接受范围，但更远的头文件转发、构建系统 include 路径仍会显示为 `未验证`。
  每个请求受 `semanticTimeoutMs` 限制，连续 8 次超时后熔断为 `未验证`；`filter` 模式应用前最多等待
  `semanticTimeoutMs`，超时则按用户当前勾选继续（不会无限阻塞）并在诊断日志记录。
- 同文件新增带默认值的参数时不会在多个声明里重复写默认值：默认值写在当前编辑的声明上，其它同签名
  声明以必填形式加入；如果这样会违反它们的默认参数顺序（例如其它声明已有默认值），会报错并拒绝应用，
  不会猜测默认值该分配给哪一处声明。
- 调用处按「函数名 + 实参个数」匹配；同名重载或另一个类的同名方法可能被一起改写（包括其它文件）。
  语义校验能降低误改风险（默认只提示，`filter` 自动排除 `mismatch`），但 `未验证` 站点仍需结合预览与置信度人工核对。
- Java / C# / Dart 只解析上表列出的基础函数/方法形态；未列入的声明形态（Java 的 `record` 等带括号头类型声明，
  C# 的 `record`/主构造器/`delegate`/`where`/表达式体/析构器，Dart 的箭头体/命名与可选参数组/构造器/`factory`/新式
  `typedef`/getter/setter/注解声明等）在解析层统一安全失败为 `not-a-function`，不会生成非法原型或猜测性编辑。
  已移除的 Rust / Kotlin / Swift / Go / PHP 不再解析或改写。
- **Python 第一阶段边界**：解析层只接受上表与「Python 边界说明」列出的 `def`/`async def` 形态；裸 `*`/`/`、
  `@property` 系列（含跨行装饰器）、PEP 695 `def f[T] (…)`、解包 / 非 ASCII 参数、参数列表或返回注解中的反斜杠续行、非法参数顺序、
  错误的函数体缩进等（含缩进栈校验的 tab/空格混用、错位缩进、非法 dedent、缺失缩进 suite）在解析层安全失败为 `not-a-function`；
  参数表纯注释尾随块（Black 风格尾逗号后的 `# last` 注释、独立注释行、空注释参数表 `def f(  # no params\n):`）也按 fail-closed
  处理并返回专门的 comment-only 错误文案。重排只改写前导连续位置实参；keyword 块保持相对顺序；
  含 `*`/`**` 解包或注释的调用在实参需变化时跳过（`starred-args` / `ambiguous-args`），仅函数改名 / 参数改名本身
  仍会生效。`self`/`cls` 与尾部 `*args`/`**kwargs` 固定在原位且不可删除；不同外层作用域同名声明按完整作用域链 /
  `scopeKey` 不联动同步（嵌套类 `A.C.` vs `B.C.`、函数内局部类 `f.C.` vs `g.C.`、不同外层函数内同名嵌套函数），
  同一类/同一函数内（含 `if/else` 重复 `def`）仍联动；`syntax: 'method'` 仅在直接类作用域为 true（嵌套函数 `qualifier` 保持 `''`）。
  参数改名只扫描函数体并跳过 `.` 成员访问与 keyword 标签：切片上界 `items[start:end]`、紧凑字典 `{"k":x}`、`lambda q:x`、
  单行 suite `if c:x` 均正确改名并计入 usage；header 注解 / 默认值 / 返回注解在外层作用域求值，不改写也不计为体内 usage。
  同作用域联动声明（重复 `def`，含 `if/else` 分支）的 body 纳入参数改名 f-string 护栏与 usage 删除确认统计（普通 CODE 与
  f-string 插值，按各声明槽位参数名计数）。**已知限制（低-1）**：函数体内变量注解 `y: T` 冒号后的同名类型名仍按词法规则随参数改名
  一起改写（参数 `T→U` 时 `y: T` 变为 `y: U`），改名后请检查体内注解（未做语句级变量注解解析）。
  已有参数默认值不提供编辑；新增默认值参数时调用不变，必填参数插入前导 positional 段末尾（keyword 块与 `*args`
  吸收实参之前）；调用列表重建后不保留尾逗号；`**kw` 字典键不改写。被跳过的调用处只同步函数名与显式改名的
  keyword 标签，不重排实参——同时改顺序和 keyword 标签时请在预览中逐行核对被跳过的调用。绑定方法调用按省略隐式
  `self`/`cls` 映射；显式传入接收者的未绑定调用（如 `A.m(obj, a, b)`）会因实参个数不符被跳过。**接收者识别仅按首参名称
  `self`/`cls`**：将其改名（如 `def m(this, ...)`）后重新打开面板时首参不再视为隐式接收者 / 不再 pinned，绑定方法调用实参映射
  可能跳过或错位一参，改回 `self`/`cls` 才能恢复。
- **Python f-string 与跨文件限制**：本地 f-string 护栏覆盖函数改名（全文件）、参数改名（函数体）、实参结构变化（删除 / 重排 /
  非恒等 permutation / 新增必填或带 `callArg` 形参时全文件 f-string 插值出现函数调用形态）与参数改名/删除（插值内同时出现函数调用
  与旧参数名，如 `f"{f(a=1)}"`），命中即 fail-closed 并报行号；仅改注解、新增带默认值形参、模块级普通变量插值
  （`f"global {x}"`）不拦截。**Python 3.12 同引号嵌套 f-string（如 `f"{d["k"]}"`）不在支持范围**：词法会提前截断并把内部文本暴露为
  CODE；护栏检测到未闭合插值后让函数/参数改名 fail-closed 并报行号，绝不改写字符串内容。**远程 `.py` 文件 f-string 内的
  调用 / 引用不作静态改写**，需人工核对。Python 跨文件只扫描 `.py`（不含 `.pyi`）调用处，不做跨文件声明同步或 `import` 绑定；
  Python 的“参数只在 f-string 插值内引用”已计入 usage（删除前会弹确认）；新增默认值 / 必填实参表达式仍受通用表达式
  校验约束（不能含 `;`、`//`、`/*` 或顶层逗号，因此 `//` 整除表达式不能作为新增默认值 / 实参）。
- 解析层会过滤明显的伪声明，使其不进入 `listDeclarations` / QuickPick：C++ 构造初始化列表尾项（`Foo::Foo(int a) : x(a), y(0)`
  中的 `y(0)`）、Java/Dart 带参枚举常量（`SMALL(10), LARGE(20)`、enhanced enum `blue(...)`）、Java `assert check(1)`、
  Dart 顶层箭头函数体（`int twice(int x) => helper(x);` 中的 `helper(x)` 不会把 `=>` 前缀当返回类型）、
  Java 返回类型前缀含任意括号的强转/表达式（`base + (int) foo(1)`、`c ? (Foo) f() : b`、`(List<String>) get(1)`；注解里的
  括号先剥离）、C# 括号前缀的结构判定：尖括号外层出现括号时，仅整个前缀为带顶层逗号的完整元组组才允许
  （`(int, int)`、命名/多行/嵌套元组、`Task<(int, int)>` 保留；`(Foo)`、`(Dictionary<int, string>)`、`(ValueTuple<int, int>)`、
  `((int, int))` 后接调用、`count + (int)Compute(3)`、`(Foo)Bar(1) + Other(2)`、`c ? (Foo)Bar(1) : b` 拒绝）、
  析构器，以及实参为字面量/表达式的 C++ 变量括号初始化（如 `Widget w(1, 2)`、`Widget w("x")`、`Widget w(a + b)`）。
  枚举内的普通方法（Java/Dart）仍可正常编辑。**例外**：C++ most vexing parse 形式（如 `Widget w(x);`、
  `Widget w(a * b);`、`Widget w();`）在语法上无法与函数声明区分，仍可能被当作无名参数原型出现在声明列表/QuickPick 中，
  使用前请核对原型摘要。
- 调用处灯泡基于文本名称 + 实参个数定位：`s.foo(1)` / `p->foo(1)` / `this.bar(1)` 等成员调用可能指向同文件同名自由函数
  （TS/JS 的 `obj.run(1)` / `this.mul(...)` 与 C++ 类方法调用仍有用）；`ns::foo(1)` 会指向命名空间限定声明。
  应用前请核对灯泡标题与面板原型，必要时改用声明处灯泡或把光标放到声明上；重载调用在另一重载函数体内时，
  会先按实参个数匹配兄弟重载，再回退到外层函数体。
- 跨文件扫描默认上限 120 个文件 / 300 处调用 / 2 MB（可用 `signatureRefactor.scanMaxFiles` / `scanMaxSites` /
  `scanMaxFileSizeKB` 调整）；候选文件先排序再截断，超出时提示“部分文件未检查”，避免打开面板就扫全仓库。
  截断顺序只对同一候选集合确定；匹配文件超过 `fileLimit + 1` 时由 `findFiles` 决定返回的子集。
- 跨文件重命名在未配对文件中只重写 `name(...)` 形式的调用 token，不改 `&name`、函数指针赋值等其它出现处；
  配对文件也只同步声明与 `import`/`export` 绑定（命名空间导入、默认导入与 type-only 导入不改）。
- 文本级实现不会改注释和字符串里的文字，也无法区分 `Other::name(...)` 这类同名但不同类的成员函数。
- 返回函数指针/函数指针数组、或带 `(*name(...))` 嵌套声明符的函数**不是整面板只读**：函数名、参数名、
  参数顺序可改，返回类型只读（改写它需要重写整个声明符）。嵌套的函数指针形参类型仍只能在编辑器里修改，
  但整个形参（含类型、名字与前置/尾随注释）可以作为一个整体重排。
- typedef 只展开**当前文件、顶层**的别名；头文件/其他文件、函数内与 namespace 内的别名保持原样。
  `#if 0` 等预处理分支不做文本级求值猜测。
- 层级树最多展开 12 层 / 240 个节点，超出部分截断并显示标记；循环 typedef 同样带标记，不会无限展开。
- VS Code 扩展无法创建真正的操作系统浮窗；小窗是一个编辑器标签页，`Esc` 关闭。
- 全局字体、界面语言与整体主题由 VS Code 控制，扩展不能修改，详见下方「边界」。

## 配置项

所有配置都在 `settings.json` 或「设置 → 搜索 `signatureRefactor`」里修改，**保存后立即生效**；
已打开的小窗会即时刷新字体、配色、文案、长按时间与预览条数，开关跨文件扫描会立即开始或停止扫描；
切换 `semanticCheck` 或 `semanticTimeoutMs` 会立即重跑语义校验任务（`off` 时清空标签），而 `maxImpactItems` 只影响预览条数。

### 行为

| 配置 | 默认 | 说明 |
| --- | --- | --- |
| `signatureRefactor.longPressMs` | `200` | 长按多少毫秒后进入拖动状态（120–2000） |
| `signatureRefactor.maxImpactItems` | `20` | 最多列出多少条调用处**预览**（`0` = 全部）；仅限制预览列表长度，语义置信度检查始终覆盖全部调用处 |
| `signatureRefactor.semanticCheck` | `"hint"` | 调用处语义校验模式：`off` = 不发定义请求、不显示标签；`hint` = 仅显示“语义 / 未验证 / 不匹配”提示，不改变勾选；`filter` = 自动取消并锁定“不匹配”的调用处，应用时宿主端强制同一规则 |
| `signatureRefactor.semanticTimeoutMs` | `1500` | 单个语言服务器 definition 请求的超时时间，也是 `filter` 模式应用前等待语义结果的最长时间（毫秒，200–10000） |
| `signatureRefactor.applyRecursivelyToCalls` | `true` | 关闭后只改函数声明本身，不动调用处 |
| `signatureRefactor.crossFileCallSites` | `true` | 打开面板后扫描工作区，把其它文件中的调用处以及配对声明、`import`/`export` 绑定也纳入预览/应用；关闭后只改当前文件 |
| `signatureRefactor.scanMaxFiles` | `120` | 工作区扫描最多打开多少个候选文件（1–2000） |
| `signatureRefactor.scanMaxSites` | `300` | 最多收集多少处跨文件调用（1–10000）；达到上限时停在完整文件边界 |
| `signatureRefactor.scanMaxFileSizeKB` | `2048` | 跳过大于该大小的源文件（KB，64–65536） |
| `signatureRefactor.scanTimeoutMs` | `5000` | 应用前等待进行中工作区扫描的最长时间（毫秒，500–60000） |
| `signatureRefactor.typedefExtractPrompt` | `"always"` | 提取嵌套参数为 typedef 时是否弹出别名输入框；`never` 直接采用建议名称 |
| `signatureRefactor.typedefPlacement` | `"declaration"` | `declaration` = 插在当前函数声明上方；`top` = 插在文件顶部 `#include` 与前置 typedef 之后 |
| `signatureRefactor.showHierarchy` | `true` | 为返回函数指针、函数指针形参等声明显示「函数层级结构」区域；关闭后普通面板不显示，但仍可用「查看函数层级结构」命令打开 |
| `signatureRefactor.expandHierarchy` | `false` | 打开面板时默认完全展开层级树；「查看函数层级结构」命令始终展开 |

### 字体

| 配置 | 默认 | 说明 |
| --- | --- | --- |
| `signatureRefactor.fontFamily` | `""` | 小窗 UI 字体。留空 = 跟随 VS Code 界面字体；支持字体栈 |
| `signatureRefactor.fontSize` | `13` | 小窗基础字号（px，9–32），其余尺寸按比例缩放 |
| `signatureRefactor.codeFontFamily` | `""` | 代码区域（原型、调用预览）字体。留空 = 跟随编辑器字体 |
| `signatureRefactor.codeFontSize` | `0` | 代码字号（px，0–32）。`0` = 按基础字号自动推算 |

### 语言

| 配置 | 默认 | 说明 |
| --- | --- | --- |
| `signatureRefactor.language` | `"auto"` | `auto` / `en` / `zh-cn`；`auto` 跟随 VS Code 显示语言（任何 `zh*` 用简体中文） |

### 颜色

| 配置 | 默认 | 说明 |
| --- | --- | --- |
| `signatureRefactor.colorTheme` | `"auto"` | `auto` / `light` / `dark` / `highContrast`；只改小窗内部调色板 |
| `signatureRefactor.accentColor` | `""` | 强调色（焦点、悬停、拖动指示线），`#rgb/#rgba/#rrggbb/#rrggbbaa`；留空用主题色 |
| `signatureRefactor.groupBorderColor` | `""` | 参数组虚线边框颜色，格式同上；留空用主题色 |

扩展还贡献了三个可被**任意主题**覆盖的颜色 ID：

| 颜色 ID | 用途 | 默认（dark / light / HC） |
| --- | --- | --- |
| `signatureRefactor.accent` | 焦点环、悬停、拖动指示 | `#3794ff` / `#005fb8` / `#f38518` |
| `signatureRefactor.groupBorder` | 参数组边框 | `#e8d896` / `#ae8c1a` / `#f4e6a8` |
| `signatureRefactor.groupBackground` | 参数组底色 | `#e8d8961a` / `#ae8c1a12` / `#ffffff1f` |

```jsonc
"workbench.colorCustomizations": {
  "signatureRefactor.accent": "#ff6600",
  "signatureRefactor.groupBorder": "#66aaff"
}
```

优先级：`signatureRefactor.accentColor` / `groupBorderColor` > 主题里的 `signatureRefactor.*` > 内置亮暗回退色。

## 边界：哪些东西这个扩展改不了

VS Code 的**全局**字体、界面语言和全局颜色主题由 VS Code 自身设置控制，扩展 API 不能替用户修改，
本扩展也不会偷偷修改。它只负责**自己小窗内部**的可配置外观：

- **字体**：`editor.fontFamily` / `editor.fontSize` 只影响编辑器；小窗使用 `signatureRefactor.fontFamily` / `fontSize` 独立配置。留空时读取 VS Code 注入的 `--vscode-font-family` / `--vscode-editor-font-family`，视觉上与界面一致。
- **语言**：`signatureRefactor.language` 只切换**扩展运行时文案**（小窗、提示消息、校验错误）。命令面板标题和设置页描述由 VS Code 按**显示语言**渲染（走 `package.nls.json`），需要在 VS Code 里安装/切换语言包；扩展无法在运行时替换。切换本设置后小窗立即换语言，并会提示这一边界。
- **颜色**：`signatureRefactor.colorTheme` 只在 webview 的 `<body>` 上覆盖 `--vscode-*` 变量，属于「小窗内部预览」；整个 VS Code 窗口的主题仍由 `workbench.colorTheme` 决定。要让自定义颜色在所有主题里稳定生效，请使用上面的 `workbench.colorCustomizations`。

## 隐私

- **不收集任何数据**：没有遥测、崩溃上报、账号体系或使用统计。
- **不发起网络请求**：扩展运行时不下载、不上传任何内容。
- 打开面板时，若未关闭 `signatureRefactor.crossFileCallSites` 且有工作区，会在内存中读取工作区内的
  同语言源文件来查找调用处，并解析 `#include` 配对声明与 `import`/`export` 模块绑定；不写入、不上传，关闭面板即释放。只有点击「应用修改」后，才会通过
  VS Code 的 `WorkspaceEdit` 写入受影响的文件。关闭该设置后只读取当前编辑器。
- 语义校验模式不是 `off` 时，扩展会通过 VS Code 内置命令 `vscode.executeDefinitionProvider` 向当前语言的
  语言服务器查询调用处的定义位置（仅本地进程内通信，扩展本身不发网络请求）。`off` 模式完全不发送这些请求。
- 诊断日志通过 VS Code Output 通道保存在本地，只包含结构化计数与耗时摘要，不包含源码、参数名、函数体或文件路径；
  扩展不做遥测、不上传日志，也不额外持久化数据。
- 配置项由 VS Code 的 settings 机制保存在本地，扩展不额外持久化用户数据。
- **工作区信任**：manifest 显式声明 `capabilities.untrustedWorkspaces.supported = false` 与
  `capabilities.virtualWorkspaces.supported = false`（附中英文说明），在不受信任的工作区或虚拟工作区中
  VS Code 不会启用改写本地源文件的命令。

## 安装

**从 Marketplace 安装**

```bash
code --install-extension jysswmq.signature-refactor
```

或在 VS Code 扩展视图搜索 **Signature Refactor**。

**从 VSIX 安装**

```bash
npm install
VERSION=$(node -p "require('./package.json').version")
npm run vsix                           # 生成 signature-refactor-${VERSION}.vsix
code --install-extension "signature-refactor-${VERSION}.vsix"
```

也可以在 VS Code 里 `Ctrl+Shift+P` → `Extensions: Install from VSIX…` 选择该文件。
本地构建与打包需要 **Node.js 22 或更高版本**（`package.json` 的 `engines.node` 为 `>=22`，与固定的
`@vscode/vsce 4.1.1` 一致；用户安装已打好的 VSIX 或 Marketplace 版本不需要安装 Node.js）。
`npm run vsix` 与 CI/release 共用同一个本地固定版本 `@vscode/vsce`（`--no-dependencies`），不再使用
`npx @vscode/vsce@latest`；可用 `npm run vsix -- --out <path>` 指定输出路径。

**开发模式**

```bash
npm install
npm run build         # esbuild → dist/extension.js 与小窗 media/panel.js
```

用 VS Code 打开本目录，按 `F5`（Run Extension）启动加载了本扩展的扩展开发宿主窗口。

## 开发

本地开发、构建与打包需要 Node.js 22 或更高版本（`engines.node >= 22`；CI 使用 Node 22）。扩展运行在
VS Code 自带的扩展宿主进程中，用户不需要安装 Node.js。

```bash
npm test              # 338 个 node:test 用例：解析器（含 Java/C#/Dart/Python 基础支持、Python 词法（未闭合字符串止于行尾/续行）/调用处分类/缩进栈校验/f-string 调用与同引号嵌套护栏/联动声明 body 护栏与 usage 合并/作用域链去歧义/切片与字典冒号改名/纯注释参数块/多行装饰器、安全失败栅栏、伪声明过滤、unsupported-language）、嵌套声明符、typedef 展开与提取、按字段编辑安全、注释归属与渲染后校验、删除/新增参数、同文件多声明同步、C/C++ #include 配对、TS/JS import/export 绑定同步与排除别名回退、Python keyword/解包调用映射与跨文件扫描、语义置信度（超时/熔断/全局占槽 ≤4 并发闸门（等待受超时/取消约束，底层超时调用可能残留）/同文件与配对声明接受范围/filter 强制）、QuickPick 回退与 Code Action、重载定位、跨文件调用计划、并发池/同一候选集合内的确定性扫描/进度/上限/diff 缓存/配置清洗/VSIX 一致性、状态栏与诊断日志、manifest 语言/能力/Node 版本/新设置/打包路径与发布元数据一致性、i18n、宿主端到端
npm run test:ui       # 先构建小窗，再跑 328 项无头浏览器检查：59 项交互 + 15 项 typedef + 24 项删除 + 49 项跨文件 + 31 项新增参数（C++/Java）+ 42 项 320/400/640px 响应式 + 29 项复杂声明 + 20 项带注释的嵌套参数重排 + 32 项语义校验三模式 + 27 项 Python（after 布局与 ->、空返回注解占位、*args/**kwargs、pinned、草稿 name : type = default、keyword-only 改名预览）（需要 Edge/Chrome/Chromium 或 UI_BROWSER_PATH）
npm run typecheck     # tsc --noEmit + checkJs（tsconfig.json）
npm run lint          # ESLint（eslint.config.mjs，核心/宿主含 @typescript-eslint/no-floating-promises）
npm run build         # esbuild：dist/extension.js + media/panel.js
npm run watch         # esbuild watch（扩展 + 小窗）
npm run preview       # 构建小窗并生成 .preview/panel-*.html，可用浏览器查看小窗 UI
npm run clean         # 清理 dist/.preview/test/.tmp/.tmp/coverage 与根目录 *.vsix（保留由源码重新生成的 media/panel.js）
```

响应式检查把真实小窗放进固定 320 / 400 / 640px 宽的 iframe，逐项验证无横向滚动、
卡片不溢出、页脚按钮不重叠。无头 UI 脚本共用 `scripts/ui-browser.mjs` 查找浏览器：
可用 `UI_BROWSER_PATH` 指定 Chromium 可执行文件；找不到浏览器时**本地**打印提示并以 0 跳过，
**CI（`CI=true`）或 `UI_BROWSER_PATH` 指向不存在的文件时直接失败**，避免把没跑当成通过。
每次运行在系统临时目录（`os.tmpdir()`）创建独立的浏览器 profile 与生成的 HTML 页面，进程退出时自动删除；
`npm test` 的临时 bundle、UI 测试页面与 VSIX 验证产物也全部写入系统临时目录并在退出时清理，测试不向仓库写文件；
仓库里的 `.preview/` 仅由 `npm run preview` 生成。CI 的 `test` job 使用 Node 22，依次执行 `npm run typecheck` →
`npm run lint` → `npm test` → `npm run build` → 固定版本 Chrome 运行 `npm run test:ui`。
Linux 上脚本自动给无头 Chrome 追加 `--no-sandbox --disable-dev-shm-usage`（下载版 Chrome for Testing
没有 AppArmor 配置，Ubuntu 23.10+ 会拒绝其 user-namespace 沙箱）；workflow 同时为 Chrome 安装系统依赖。

### 代码结构

```
src/
  core/                纯文本、无 vscode 依赖，可直接单测
    lex.js             注释/字符串/预处理/模板字符串屏蔽层（含 Python `#` 注释、三引号与前缀字符串）
    text.js            偏移工具、括号匹配、顶层逗号切分（Python 有效块丢弃尾空块）
    lang.js            语言表、标识符与类型文本校验
    ctype.js           C/C++ 声明符递归下降解析（类型节点 + 原文偏移）
    signature.js       函数原型解析（C++ 风格 / TS 风格 / Python 风格、嵌套声明符、按字段可编辑性）
    typedefs.js        当前文件顶层 typedef 收集与递归展开（循环/深度标记）
    hierarchy.js       由类型节点构建可序列化的函数层级树（alias 元数据）
    callsites.js       调用点扫描 + 嵌套关系
    pyargs.js          Python 实参块分类、调用处映射与 f-string 插值护栏
    usage.js           参数使用分析（删除确认、typedef 提取；Python f-string 插值计入使用）
    modules.js         C/C++ #include 与 TS/JS import/export 解析、符号匹配与模块绑定编辑计划
    plan.js            编辑计划对外入口（barrel，保持原导出）
    plan/
      editable.js      可编辑性：可变参数、Python pinned 参数、删除/新增参数能力
      render.js        编辑树渲染：列表区域、缩进、注释归属（含 Python `#` 行注释）
      callsites.js     调用处实参重排计划（含嵌套调用）
      planner.js       单文件（含同文件多声明同步）/ 跨文件编辑计划总装
      verify.js        渲染后校验、预览与统计（含 Python star 与默认值预览）
  host/
    config.js          读取并清洗 signatureRefactor.* 配置（扫描上限、语义模式/超时、颜色、字体、枚举）
    session.js         文档 ↔ 计划的会话层（含重新定位函数、按内容指纹缓存 mask）
    task-pool.js       有界并发池（默认 4 / 上限 8，保序 + 协作取消）
    workspace-calls.js 工作区扫描（预过滤、语言族过滤（含 Python `.py`）、确定性排序、进度回调、C/C++ #include 与 TS/JS 相对模块解析和配对、可配置上限、mtime 快照）
    confidence.js      调用点语义置信度（单文件 + 跨文件 definition 比对；单请求超时 + 连续 8 次超时熔断；模块级全局并发闸门保证跨 resolver/跨代同一时刻占槽或被等待的 definition 请求 ≤ 4，等待槽位也受超时/取消约束；已超时底层调用无法取消、可能短暂残留，受熔断限制；接受同文件/配对声明的同步范围；返回 items + stats）
    log.js             本地诊断 Output 通道（懒创建、结构化英文摘要、不含源码/路径、无遥测）
    diff.js            虚拟文档整文件 diff（支持多文件拼接，40 条内容缓存淘汰）
    remote.js          跨文件扫描控制器（状态栏进度、扫描日志、声明/模块绑定配对计划、应用前复核、取消令牌与清理）
    code-actions.js    声明处与调用处的「编辑函数签名」Code Action（轻量 analyzeAt，调用处精确指向声明）
    panel.js           webview 面板、QuickPick 回退、语义置信度编排与 filter 应用强制、消息处理、应用编辑（本地 + 跨文件原子提交）
  webview/
    html.js            HTML 外壳（CSP nonce + 内嵌 bootstrap JSON + data-i18n）
    client/            小窗交互源码（ES modules，共享 context/dom）
      context.js       共享状态、vscode API、常量（state / ctx / boot）
      dom.js           DOM 与本地化辅助（h / $ / L / CSS 变量 / 静态文案）
      editor.js        就地编辑、原型 chip 渲染与焦点
      structure.js     函数层级树渲染与键盘导航
      params.js        参数组、删除/新增草稿、长按拖动、键盘移动
      impact.js        当前文件调用处预览、复选框与置信度标签
      remote.js        跨文件分组、勾选、排除项与摘要
      shell.js         状态栏、按钮、整面板渲染
      preview.js       预览计时、diff 与立即应用消息
      main.js          入口：事件绑定与初始化
  i18n.js              运行时中英文字典（en / zh-cn）与 t() 翻译
  extension.js         注册命令、监听配置变更
media/
  panel.css            主题化样式（设计令牌、焦点环、响应式断点）
  panel.js             esbuild 从 src/webview/client/ 生成的 IIFE 包（勿手改；npm run build 刷新）
test/
  core.test.js         解析与编辑计划单测
  host.test.js         用假 vscode 模块跑完整「命令 → 面板 → 应用 / 配置热更新」链路
  p3-units.test.js     并发池、工作区扫描排序/进度/上限/截断/取消、C/C++ include 配对与 TS/JS 模块解析、Python `.py` 扩展名/语言过滤与预过滤、置信度并发/全局占槽 ≤4 闸门/槽位等待超时与取消/超时熔断/接受范围、diff 虚拟文档与缓存、配置清洗、VSIX 与 .vscodeignore 一致性
  modules.test.js      #include 解析、import/export 解析、模块绑定改名/别名回退/重导出传播、排除调用处的别名回退、跨文件声明适配
  manifest.test.js     manifest 语言集合与 LANGUAGE_IDS 一致性、capabilities 显式声明与本地化、engines.node、固定版本 vsce 打包/发布路径
  temp.js              测试用系统临时目录创建与退出清理（bundle / 打包产物）
  i18n.test.js         语言解析、字典完整性、核心层消息随语言切换
  fixtures.js          fixture 读取助手
  fixtures/c/          C 复杂声明 / typedef / 注释回归样本（fn-pointer-return、nested-comments、typedef-*）
  fake-vscode.js       vscode API 的替身（带真实 offset/position 换算、状态栏/Output 通道/QuickPick 记录）
scripts/
  build.mjs            esbuild 打包扩展与 webview（dist/extension.js + media/panel.js）
  package.mjs          封装本地固定版本的 @vscode/vsce 生成 .vsix（支持 --out）
  clean.mjs            清理构建/预览/测试临时目录与根目录 .vsix
  preview-panel.mjs    渲染 UI 预览页（多种场景 + 明暗主题 + 层级视图）
  ui-browser.mjs       无头 UI 脚本共用的浏览器查找（UI_BROWSER_PATH / CI 失败）与临时 profile / HTML 页面清理
  test-webview.mjs     无头浏览器里的 UI 交互测试
  test-responsive.mjs  320/400/640px 布局与溢出检查
  test-typedef-webview.mjs   提取 typedef 按钮：可见性、可聚焦、只发送 extractTypedef
  test-delete-webview.mjs    删除形参按钮与 removeParam 往返
  test-remote-webview.mjs    跨文件调用处：分组勾选、置信度、diff/apply 载荷
  test-add-webview.mjs       新增形参草稿与调用处实参 chip（C++/Java）
  test-complex-webview.mjs  复杂声明面板：只读返回类型 + 可编辑名称/参数
  test-comment-webview.mjs  带注释的嵌套形参重排：面板交互 + 宿主渲染代码逐项核对
  test-semantic-webview.mjs 语义校验三模式：hint 不改勾选、filter 自动取消并锁定 + 载荷含自动排除、切回 hint 释放自动项保留手动项、全未验证提示、off 隐藏标签
  test-python-webview.mjs  Python 面板：after 布局与 `->`、空返回注解占位、`*args`/`**kwargs`、pinned 不可拖动/键盘移动、重排载荷、`name : type = default` 草稿、keyword-only 改名预览
  make-icon.py         用 Pillow 生成 256px 图标
docs/
  release-audit.md     发布前 UI/UX 审计记录
.github/workflows/
  publish.yml          PR 跑测试；打 tag 生成 GitHub Release 并用 OIDC 发布 Marketplace
package.nls.json       命令标题 / 设置描述等 manifest 文案（英文）
package.nls.zh-cn.json 同上（简体中文）
tsconfig.json          tsc checkJs 配置（src/core、src/host、src/extension.js）
eslint.config.mjs      ESLint flat config（核心/宿主类型感知校验 + 浏览器客户端 globals）
```

### 编辑计划是怎么保证不出错的

一个函数原型上可能同时发生多件事：参数被重排、参数被改名、嵌套调用也要重排。
把这些都拍平成「文本区间替换」必然互相重叠，所以计划器生成一棵**编辑树**：

- `atom`：一小段替换（改名、改类型）；
- `list`：整段列表按排列重排，并保留每个位置的空白（缩进）。

渲染这棵树只会产出一层互不重叠的顶层编辑（`assertDisjoint` 兜底断言），
既能表达 `f(f(1, 2), 3)` 这种由内向外改写，也能一次 `applyEdit` 完成。

## 发布（维护者）

版本号以 `package.json` 为准。发布流程使用 GitHub Actions + Marketplace Trusted Publishing，
**不需要在仓库里保存 PAT**：

1. 在 [Marketplace 发布者管理页](https://marketplace.visualstudio.com/manage) 创建发布者（ID 需与 `package.json` 的 `publisher` 一致）。
2. 在该发布者的 **Trusted Publishing** 页面创建策略：Repository owner = `jysswmq`，Repository = `signature-refactor`，Workflow = `publish.yml`。
3. 推送 tag，例如 `git tag v0.8.0 && git push origin v0.8.0`（版本号与 `package.json` 一致）。
4. `.github/workflows/publish.yml` 的 test job（Node 22）会运行 `npm ci` / `npm run typecheck` / `npm run lint` /
   `npm test` / `npm run build` / `npm run test:ui`；release job 用 `npm run vsix`（与本地共用固定版本的
   `@vscode/vsce`）构建并生成 `.vsix` 附加到 GitHub Release，然后用同一个本地 vsce 执行
   `npm exec -- vsce publish --oidc --packagePath …` 发布到 Marketplace。

注意：Azure DevOps 的全局 PAT 已于 **2026-12-01** 退役，官方建议使用上面的 Trusted Publishing。
如果暂时不配置策略，tag 流程仍会产出 GitHub Release 中的 `.vsix`，可手动上传到 Marketplace 管理页。

## 反馈

遇到问题请查看 [SUPPORT.md](SUPPORT.md)，或到 [GitHub Issues](https://github.com/jysswmq/signature-refactor/issues) 提交复现信息。

## License

[MIT](LICENSE)
