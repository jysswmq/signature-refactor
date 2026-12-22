# 发布前 UI/UX 审计（v0.2.0 → v0.3.0）— 历史归档

> **历史归档（2026-12-22 标注）**：本文是一次性审计记录，审计对象为 2026-12-01 的
> v0.2.0 → v0.3.0 阶段，其中多数问题已在后续版本修复。以下结论不代表当前版本状态；
> 当前实现与界面请以最新源码、`README.md` 与 `CHANGELOG.md` 为准。

审计时间：2026-12-01。审计对象：`signature-refactor` 当时工作区版本。以下结论均来自源码检查与
320 / 400 / 640 px 实际渲染截图，未修改代码。

## 1. 用户可见界面清单

| 界面 | 入口 | 当前状态 |
| --- | --- | --- |
| Webview 面板 | 命令 `signatureRefactor.open`、右键菜单、双击 `Ctrl+Shift+R` | 卡片式编辑器标签页：标题、文件/原型副标题、可编辑芯片、快捷键提示、图例、错误/警告、调用处影响列表、摘要、取消/应用按钮 |
| 通知（Warning） | 无编辑器、解析失败、无法重新定位、调用未全部重排 | 使用 `showWarningMessage`，合适但部分可降级为就地提示 |
| 通知（Error） | 解析异常、应用失败、无可生成的编辑 | 使用 `showErrorMessage`，合适 |
| 通知（Info） | 应用成功、没有变化、语言切换 | 成功/无变化属于轻量操作，不应默认弹通知 |
| 命令面板 / 右键菜单 | `Refactor Function Signature…` | 正常，标题由 `package.nls` 提供 |
| 设置页 | `signatureRefactor.*` 11 项 + 3 个颜色 ID | 正常，描述已国际化 |
| 状态栏 | — | **完全没有使用** |
| 侧边栏视图 / 输出面板 | — | 不存在，也不需要为本次打磨新增 |

## 2. 主题变量、颜色、间距、字体

### 结论

- 主体颜色走 `--vscode-*`，方向正确；但存在大量硬编码回退色和阴影：
  - `#e8d896` / `#ae8c1a` / `#f4e6a8` 等参数组颜色在 CSS 与 `contributes.colors` 重复维护；
  - `rgba(128,128,128,…)`、`rgba(0,0,0,.28)`、`rgba(0,0,0,.45)` 等灰色/阴影无法跟随主题；
  - `.msg-warn` 直接使用 `--vscode-editorWarning-foreground`：在官方浅色主题 `#bf8803` 配
    `#f8f8f8` 的对比度仅 **2.93:1**，低于 WCAG AA 正文 4.5:1；
  - 芯片边框/底色使用写死的灰色，暗色主题下对比不足。
- 间距没有系统：3/4/5/6/7/8/9/10/11/14/16/18/40 px 混用；圆角 4/7/8/9/10/11/14 px 混用。
- 字体层级不清晰：0.769 / 0.808 / 0.885 / 0.923 / 0.957 / 0.962 / 1 / 1.04 / 1.23 em
  共 9 级；代码字号一处是 `px` 回退、一处是 `em` 回退。
- 分割线和边框偏多：卡片、原型、每条影响行、消息、kbd 都有边框；影响列表在窄屏更显拥挤。

### 实际渲染证据

- `docs/../.preview/audit-320.png`、`audit-400.png`：卡片右侧超出视口，参数组和「应用修改」被裁掉。
- `audit-640.png`：布局正常，但按钮与文字仍偏挤。

## 3. 键盘可达性

| 检查项 | 结果 |
| --- | --- |
| Tab 顺序 | 关闭 → 参数组 → 组内类型/名称芯片 → 影响列表标题 → 取消 → 应用；逻辑可预测，但每个参数有 3 个停靠点，偏冗长 |
| 可见焦点环 | **不合格**：多处 `outline: none`，只保留 box-shadow；芯片输入框也是 `outline: none` |
| Enter / Space | 芯片只支持 Enter/F2，**不支持 Space**；影响列表标题有 `role="button"` 但只有 click，没有键盘处理 |
| Esc 一致性 | 编辑中 Esc 取消编辑；非编辑状态 Esc 关闭面板，行为一致 |
| 图标按钮 label | 关闭按钮已有 `aria-label`；消息图标、箭头等装饰字符未统一 `aria-hidden` |
| 表单帮助关联 | 内联输入框没有 `aria-describedby` |
| 展开状态 | 影响列表没有 `aria-expanded` / `aria-controls` |
| 触摸目标 | 关闭按钮 26×26、普通按钮约 30px 高、芯片约 22px，均低于 44×44 |

## 4. 窄宽度表现

- **320px / 400px：确认存在横向溢出**。`.card` 作为 flex 子项没有 `min-width: 0`，长类型芯片
  `white-space: pre` 无法换行，副标题 `nowrap`，影响列表固定 `52px + 1fr`，共同撑开布局。
- 640px：无横向滚动，但提示区与图例较长，视觉密度高。
- 没有一个针对 ≤620px 的完整布局策略；现有媒体查询只缩小了 padding 和字号。

## 5. 反馈渠道

- 应用成功用 `showInformationMessage`：属于「成功操作弹通知」的滥用，应改为状态栏短暂提示。
- 没有 loading 状态：应用按钮点击后到面板关闭之间没有 busy 反馈，也没有防重复提交。
- 校验预览是 80ms 防抖，但没有「正在更新」状态；超大文件时可能让用户误以为无响应。
- 应用失败/重新定位失败保留通知是合理的（需要用户处理）。
- 调用处无法全部重排保留 Warning 是合理的（需要用户复查）。
- 语言切换通知带「重新加载窗口」动作是合理的（跨宿主设置）。
- 未使用 `withProgress`；本操作是一次 `WorkspaceEdit`，通常很快，但大文件仍应给出就地 spinner。

## 6. 仓库/发布状态

- `publisher` 仍是 `local`；缺少 `repository`、`homepage`、`bugs`、`galleryBanner`。
- 根目录是 `LICENSE.md`，Marketplace 更偏好 `LICENSE`；缺 `SUPPORT.md`。
- README 图片是相对路径，`docs/` 又被 `.vscodeignore` 排除，打包后市场详情页图片无法显示。
- README 没有隐私说明、没有同时展示暗/亮两套截图、没有区分「宿主控制」和「插件控制」的边界。
- 没有 `.github/workflows`；没有 CI 门禁、Tag Release 或 Marketplace 发布流程。
- 图标 128×128、RGBA 合格，但深色描边在深色市场页面上对比偏弱。
- 工作区里残留 `samples/question.exe`，Git 提交应忽略此类构建产物。

## 高价值改进项（按投入产出比排序）

1. **修复 320–640px 响应式溢出**：`min-width: 0`、允许芯片/副标题换行、窄屏影响列表改纵向卡片、
   按钮全宽堆叠。直接解决最严重的可用性问题。
2. **应用操作反馈重构**：webview 就地 spinner + 防重复提交；成功改状态栏提示；失败才通知。
3. **键盘与 ARIA 补齐**：Space/Enter 激活、影响列表面板展开状态、`aria-describedby`、
   可见 `outline` 焦点环、装饰字符 `aria-hidden`。
4. **视觉 token 化**：4/8/12/16 间距、4 级字号、统一圆角；颜色全部回落到主题变量或
   `color-mix(currentColor…)`，修正浅色警告文字对比度。
5. **触摸目标 44px**：主按钮/图标按钮固定 44px；粗指针设备上芯片与拖拽手柄也升到 44px。
6. **发布材料闭环**：package 发布字段、LICENSE/SUPPORT、README 绝对图片链接与隐私说明、
   256px 双主题可辨识图标、`.vscodeignore` 校正。
7. **CI/Release 自动化**：PR 门禁；Tag 构建 VSIX、创建 Release、在存在 `VSCE_PAT` 时发布。
8. **新增响应式自动化检查**：320/400/640 三档断言无横向滚动、按钮不重叠，防止回归。

## 实施结果（v0.3.0）

以上 8 项均已在 0.3.0 落地：

- 响应式：真实面板放进 320/400/640px iframe 验证，15/15 通过；页面与卡片均无水平溢出。
- 反馈：应用期间按钮禁用 + 行内 spinner + `aria-busy`；成功/无修改走状态栏；失败保持通知；
  `WorkspaceEdit` 调用加异常保护。
- 键盘/ARIA：无 `outline: none`；芯片支持 `Enter`/`F2`/空格；影响列表 `aria-expanded` 与键盘切换；
  输入框关联帮助文本；主按钮 44×44，触屏下芯片/拖动柄 44px。
- 视觉：间距 4/8/12/16/24/32；颜色全部来自主题变量或 `color-mix`；浅色警告文字改用正文前景色，
  图标保留警告色，修复 AA 对比度。
- 发布：`publisher=jysswmq`、仓库/主页/Issues、`galleryBanner`、13 个关键词、256px PNG 图标、
  根 `LICENSE`、`SUPPORT.md`；README 使用 https 绝对截图并补隐私与宿主边界。
- CI/Release：PR 执行 `npm ci` + `npm test` + `npm run build`；tag 生成 GitHub Release 附件并优先使用
  OIDC Trusted Publishing（官方已支持，且全局 PAT 于 2026-12-01 退役，因此不再实现 PAT 兜底）。
- 回归：59 个 node:test 用例通过；UI 检查 26 项 + 响应式 15 项，共 41 项通过。

