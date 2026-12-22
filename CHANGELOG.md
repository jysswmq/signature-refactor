# Changelog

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
