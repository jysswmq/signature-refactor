# Changelog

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
