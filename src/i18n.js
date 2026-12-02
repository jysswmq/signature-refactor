/**
 * Extension-owned translations.
 *
 * VS Code localises manifests through `package.nls*.json` (command titles,
 * setting descriptions) and extensions through `vscode.l10n`, but both of them
 * always follow the *VS Code display language*. This module adds a small
 * runtime dictionary so the panel and host messages can follow the
 * `signatureRefactor.language` setting instead, including `auto`. The webview
 * cannot import this file, so the resolved dictionary is sent to it with the
 * boot state and again whenever the setting changes.
 */

/** Locales the extension itself can display. */
export const LOCALES = ['en', 'zh-cn'];

/** Fallback when a translation or locale is missing. */
export const DEFAULT_LOCALE = 'zh-cn';

/** Values accepted by the `signatureRefactor.language` setting. */
export const LANGUAGE_OPTIONS = ['auto', 'en', 'zh-cn'];

const STRINGS = {
  en: {
    /* ---------------- host messages ---------------- */
    'host.error.unexpected': 'Signature Refactor failed: {message}',
    'host.warn.noEditor': 'Open a file and place the cursor on a function name first.',
    'host.error.parse': 'Failed to parse the function signature: {message}',
    'host.warn.relocateFailed': 'The document changed and the function can no longer be located. Reopen the panel.',
    'host.error.noEdit': 'Could not produce an edit',
    'host.info.noChanges': 'Nothing to change.',
    'host.error.applyFailed': 'Failed to apply the change; the document may have been modified by another operation.',
    'host.summary.name': 'function name',
    'host.summary.returnType': 'return type',
    'host.summary.paramsRenamed': '{count} parameter name(s)',
    'host.summary.paramsRetyped': '{count} parameter type(s)',
    'host.summary.paramOrder': 'parameter order',
    'host.summary.callsReordered': '{count} call site(s)',
    'host.summary.declaration': 'the function declaration',
    'host.summary.separator': ', ',
    'host.info.applied': 'Updated: {summary}.',
    'host.warn.appliedWithSkipped':
      'Updated: {summary}. {count} call site(s) could not be reordered automatically; please review them.',
    'host.notice.relocateFailed':
      'The document changed and the function can no longer be located. Close and reopen the panel.',
    'host.warn.multipleDeclarations':
      'This file has multiple declarations with the same name (possibly overloads). Call sites are matched by name and argument count; check the preview list before applying.',
    'host.warn.fromCallSite':
      'The cursor was on a call site; the declaration in this file was selected automatically.',
    'host.warn.noStructure':
      'This function has no function-pointer parameters or return type, so there is no multi-level structure to show.',
    'host.info.languageChanged':
      'Panel language updated. Command titles and setting descriptions follow VS Code’s display language; reload the window if you also changed that.',
    'host.action.reloadWindow': 'Reload Window',
    'host.progress.applying': 'Applying signature changes…',
    'host.status.applied': '$(check) Updated: {summary}',
    'host.status.noChanges': '$(check) Nothing to change',
    'host.extract.noPanel': 'Open the refactor panel on a function first.',
    'host.extract.none': 'This function has no parameter that can be extracted into a typedef.',
    'host.extract.notAvailable':
      'That parameter can no longer be extracted. Reopen the panel and try again.',
    'host.extract.inputTitle': 'Extract a typedef for {name}',
    'host.extract.prompt':
      'Name for the typedef that replaces the nested type of {name}: {type}',
    'host.extract.nameRequired': 'Enter a typedef name.',
    'host.extract.applied': '$(check) Extracted typedef {name}',
    'host.extract.quickTitle': 'Extract a parameter type into a typedef',
    'host.extract.quickPlaceholder': 'Select a nested parameter to extract',
    'host.extract.quickDescription': 'Parameter {index}',

    /* ---------------- static panel shell ---------------- */
    'panel.title': 'Refactor {name}()',
    'panel.htmlTitle': 'Refactor function signature',
    'panel.heading': 'Refactor function signature',
    'panel.close': 'Close',
    'panel.closeTitle': 'Close (Esc)',
    'panel.prototypeAria': 'Function prototype',
    'panel.kbd.click': 'Click',
    'panel.hint.editBox': 'edit a chip',
    'panel.kbd.hold': 'Hold',
    'panel.hint.dragGroup': 'drag a parameter group to reorder',
    'panel.kbd.alt': 'Alt',
    'panel.hint.moveGroup': 'move the focused group',
    'panel.kbd.esc': 'Esc',
    'panel.hint.cancel': 'cancel',
    'panel.kbd.apply': 'Ctrl+Enter',
    'panel.hint.apply': 'apply',
    'panel.legend.type': 'type',
    'panel.legend.typeHint': 'click to change the type',
    'panel.legend.name': 'name',
    'panel.legend.nameHint': 'click to rename',
    'panel.legend.dragHint': 'press & drag',
    'panel.impact.title': 'Affected call sites',
    'panel.impact.toggleAria': 'Toggle the affected call sites list',
    'panel.cancel': 'Cancel',
    'panel.apply': 'Apply changes',
    'panel.sr.editHelp': 'Press Enter to confirm the edit, or Escape to cancel it.',
    'panel.applying': 'Applying changes…',
    'panel.hint.structure': 'show structure',
    'panel.readonlyNote':
      'Read-only structure view — this declaration cannot be mapped back to source tokens safely.',
    'panel.returnTypeReadonlyNote':
      'Return type is read-only here: it is a function pointer, so changing it would require rewriting the whole declarator. Rename the function or its parameters instead.',
    'tree.title': 'Function structure',
    'tree.toggleAria': 'Expand or collapse the function structure',
    'tree.expandAllAria': 'Expand or collapse every node',
    'tree.toggleNode': 'Expand or collapse {label}',
    'tree.sep': ': ',
    'tree.aria': 'Function structure',
    'tree.returnType': 'Return type',
    'tree.params': 'Parameters',
    'tree.param': 'Parameter {index}',
    'tree.levels': '{count} nested type(s)',
    'tree.fnPointer': 'function pointer',
    'tree.fnArray': 'array of function pointers',
    'tree.function': 'function type',
    'tree.typedefBadge': 'typedef',
    'tree.typedefTitle': 'Expanded from typedef {name}: {type}',
    'tree.truncated': 'Expansion stopped at the depth limit',
    'tree.cycle': 'Recursive typedef alias',
    'summary.structureOnly': 'Shown in the read-only structure view',

    /* ---------------- dynamic panel text ---------------- */
    'chip.editAria': 'Edit',
    'chip.unnamed': 'unnamed',
    'chip.empty': 'empty',
    'chip.functionNameTitle': 'Function name — click to edit',
    'chip.constructorNameTitle': 'A constructor cannot be renamed on its own',
    'chip.functionNameAria': 'Function name {name}',
    'chip.returnTitle': 'Return type — click to edit',
    'chip.returnReadonlyTitle':
      'Return type is read-only for this declaration: rewriting it would require rebuilding the whole declarator',
    'chip.returnUndeclared': 'not declared',
    'chip.returnNone': 'no return type',
    'chip.returnAria': 'Return type {type}',
    'proto.noParams': 'no parameters',
    'group.aria': 'Parameter {index}: {name}, type {type}',
    'group.dragTitle': 'Press and hold, then drag to reorder',
    'group.reorderDisabledTitle': 'This parameter list cannot be reordered safely',
    'param.nameTitle': 'Parameter name — click to edit',
    'param.nameReadonlyTitle':
      'This parameter name cannot be mapped back to source tokens, so it is read-only',
    'param.patternTitle': 'Destructured parameters cannot be renamed individually',
    'param.nameMissingTitle': 'This parameter has no name — click to name it',
    'param.unnamed': 'unnamed',
    'param.nameAria': 'Parameter name {name}',
    'param.typePlaceholder': 'no type',
    'param.typeTitle': 'Parameter type — click to edit',
    'param.typeReadonlyTitle':
      'This parameter type is a nested declarator and can only be changed in the editor',
    'param.typeAria': 'Parameter type {type}',
    'param.typedefButton': '[typedef]',
    'param.typedefButtonTitle': 'Extract {type} into a typedef',
    'param.typedefButtonAria': 'Extract the type of parameter {name} into a typedef',
    'impact.noCalls': 'No calls in this file',
    'impact.countTotal': '{total} call site(s)',
    'impact.countChanged': ' · {changed} will be reordered',
    'impact.countSkipped': ' · {skipped} skipped',
    'impact.empty': 'No calls to this function were found in this file; only the declaration itself will change.',
    'impact.skippedFallback': 'skipped',
    'impact.more': '{count} more not shown…',
    'summary.hint': 'Click a chip to rename it or change its type',
    'summary.none': 'No changes yet',
    'summary.prefix': 'Will change: {parts}',
    'apply.errors': 'Fix the errors first',
    'apply.ready': 'Apply changes (Ctrl+Enter)',
    'apply.none': 'Nothing to apply yet',

    /* ---------------- core parser / planner messages ---------------- */
    'core.type.empty': 'Type must not be empty',
    'core.type.semicolon': 'Type must not contain a semicolon',
    'core.type.functionBody': 'Type must not contain a function body',
    'core.type.comment': 'Type must not contain comments',
    'core.type.bracketMismatch': 'Unbalanced bracket “{char}” in type',
    'core.type.comma': 'Type must not contain a comma',
    'core.type.unclosed': 'Unclosed bracket in type',
    'core.cursor.placeOnName':
      'Place the cursor on the function name, e.g. the `function` in `void function(int a, int b)`.',
    'core.cursor.notFunction':
      'Could not parse “{word}” as a function declaration. Place the cursor on a function declaration or definition.',
    'core.cursor.memberPointer': 'Pointer-to-member declarators (T C::*) are not supported yet.',
    'core.cursor.decltypeType': 'decltype(...) / typeof(...) types are not supported yet.',
    'core.cursor.unbalancedDeclarator':
      'The declarator around “{word}” has unbalanced parentheses, so it cannot be parsed.',
    'core.cursor.functionPointerShape':
      '“{word}” belongs to a function-pointer variable declaration, not a function. Place the cursor on a function declaration.',
    'core.cursor.internalParseError':
      'The parser hit an unexpected shape and stopped. Please report this declaration.',
    'core.call.noParams': 'The function takes no parameters, but this call passes arguments',
    'core.call.tooManyArgs':
      '{argCount} argument(s) passed to a function with {paramCount} parameter(s); cannot reorder safely',
    'core.call.tooFewArgs':
      '{argCount} argument(s) passed, at least {fixedCount} required; cannot reorder safely',
    'core.call.partialArgs':
      'Only the first {provided} argument(s) are passed; the new parameter order cannot be expressed',
    'core.plan.constructorRename':
      'A constructor cannot be renamed on its own (its name must match the class)',
    'core.plan.invalidName': '“{name}” is not a valid {lang} identifier{reserved}',
    'core.plan.reservedSuffix': ' (reserved word)',
    'core.plan.returnTypeEmpty': 'Return type must not be empty',
    'core.plan.returnTypePrefix': 'Return type: {message}',
    'core.plan.inconsistentParams': 'The parameter list is inconsistent; reopen the panel',
    'core.plan.paramCountMismatch': 'Parameter count does not match the declaration; reopen the panel',
    'core.plan.invalidParamName': 'Parameter name “{name}” is not a valid {lang} identifier{reserved}',
    'core.plan.paramSameAsFunction': 'Parameter name “{name}” is the same as the function name',
    'core.plan.duplicateParam': 'Parameter name “{name}” is duplicated',
    'core.plan.paramTypeEmpty': 'The type of parameter {param} must not be empty',
    'core.plan.paramTypeError': 'Parameter “{param}”: {message}',
    'core.plan.structuredReadOnly':
      'This declaration cannot be mapped back to source tokens safely, so the panel stays read-only; edit it in the editor.',
    'core.plan.nameUnsafe':
      'The function name cannot be mapped back to the original declaration, so it cannot be renamed here.',
    'core.plan.returnTypeUnsafe':
      'The return type is a function pointer or nested declarator and cannot be rewritten safely here; it stays read-only.',
    'core.plan.paramUnsafe':
      'Parameter {param} cannot be mapped back to exact source tokens, so it cannot be edited here.',
    'core.plan.verifyFailed':
      'The change was not applied because re-parsing the edited declaration failed ({reason}).',
    'core.plan.verify.context': 'the editor context is incomplete',
    'core.plan.verify.parse': 'the edited declaration could not be parsed',
    'core.plan.verify.offset': 'the function name moved unexpectedly',
    'core.plan.verify.overlap': 'an edit overlaps the function name',
    'core.plan.verify.name': 'the function name does not match the requested name',
    'core.plan.verify.params': 'the parameter list does not match the requested order and names',
    'core.plan.verify.return': 'the return type does not match the requested value',
    'core.plan.verify.structure': 'the declaration shape changed unexpectedly',
    'core.plan.verify.comments': 'comments in the parameter list were lost or altered',
    'core.plan.verify.typedef': 'the extracted typedef could not be located',
    'core.plan.verify.typedefStart': 'the extracted typedef was inserted at an unexpected offset',
    'core.plan.verify.typedefType': 'the extracted typedef does not reproduce the original parameter type',
    'core.plan.verify.typedefParam': 'the parameter does not use the extracted typedef',
    'core.plan.verify.typedefDependency': 'the extracted typedef references a local typedef declared later',
    'core.plan.verify.typedefComments': 'comments were lost or duplicated during typedef extraction',
    'core.extract.context': 'Extraction context is incomplete; reopen the panel.',
    'core.extract.language': 'Typedef extraction is only available for C and C++.',
    'core.extract.param': 'The selected parameter could not be found.',
    'core.extract.notNested':
      'Only a named nested declarator (function pointer, array or reference) can be extracted.',
    'core.extract.unnamed': 'An unnamed parameter cannot be extracted into a typedef.',
    'core.extract.span': 'The parameter type cannot be mapped back to exact source tokens.',
    'core.extract.notTopLevel':
      'Typedef extraction is only supported for top-level function declarations.',
    'core.extract.template': 'Typedef extraction is not supported for template functions.',
    'core.extract.dependency':
      'A typedef used by this parameter is declared after the function; extraction would be invalid.',
    'core.extract.insertion': 'No safe top-level position was found for the typedef.',
    'core.extract.invalidName': '“{name}” is not a valid typedef name.',
    'core.extract.nameTaken': 'The name “{name}” is already used in this file.',
    'core.extract.overlap': 'The typedef insertion overlaps the parameter replacement.',
    'core.extract.verifyFailed': 'Typedef extraction was rejected by verification ({reason}).',
    'core.plan.nestedTypeEdit':
      'Parameter {param} has a nested declarator type (function pointer / array); its type can only be changed in the editor.',
    'core.plan.variadicLast': 'A variadic parameter (...) must stay last',
    'core.plan.reorderUnsafe':
      'The parameter list cannot be rebuilt safely, so no changes were applied.',
    'core.plan.reorderCommentUnsafe':
      'Parameter reordering was not applied: comments between parameters cannot be moved safely.',
    'core.plan.callsDisabled': 'Call-site reordering is disabled in settings',
    'core.plan.skippedCalls':
      '{count} call site(s) could not be reordered automatically and were left unchanged (see the list)',
    'core.plan.internalError': 'Internal error: could not produce non-overlapping edits ({message})',
  },

  'zh-cn': {
    /* ---------------- host messages ---------------- */
    'host.error.unexpected': 'Signature Refactor 出错了：{message}',
    'host.warn.noEditor': '请先打开一个文件，并把光标放在函数名上。',
    'host.error.parse': '解析函数原型时出错：{message}',
    'host.warn.relocateFailed': '文档已被修改，无法再定位到这个函数。请重新打开面板。',
    'host.error.noEdit': '无法生成修改',
    'host.info.noChanges': '没有需要修改的内容。',
    'host.error.applyFailed': '应用修改失败，文档可能已被其他操作修改。',
    'host.summary.name': '函数名',
    'host.summary.returnType': '返回类型',
    'host.summary.paramsRenamed': '{count} 个参数名',
    'host.summary.paramsRetyped': '{count} 个参数类型',
    'host.summary.paramOrder': '参数顺序',
    'host.summary.callsReordered': '{count} 处调用实参',
    'host.summary.declaration': '函数声明',
    'host.summary.separator': '、',
    'host.info.applied': '已修改：{summary}。',
    'host.warn.appliedWithSkipped':
      '已修改：{summary}。还有 {count} 处调用无法自动重排，请手动检查。',
    'host.notice.relocateFailed': '文档已被修改，无法再定位到这个函数。请关闭面板后重新打开。',
    'host.warn.multipleDeclarations':
      '这个文件里有多个同名声明（可能是重载）。调用处按“名字 + 实参个数”匹配，请在预览列表里确认后再应用。',
    'host.warn.fromCallSite': '光标在调用处，已自动定位到本文件里的函数声明。',
    'host.warn.noStructure': '这个函数没有函数指针参数或返回值，没有可展示的多层结构。',
    'host.info.languageChanged':
      '面板语言已更新。命令标题和设置说明跟随 VS Code 显示语言；如果你也切换了 VS Code 显示语言，请重新加载窗口。',
    'host.action.reloadWindow': '重新加载窗口',
    'host.progress.applying': '正在应用函数原型修改…',
    'host.status.applied': '$(check) 已修改：{summary}',
    'host.status.noChanges': '$(check) 没有需要修改的内容',
    'host.extract.noPanel': '请先在目标函数上打开重构面板。',
    'host.extract.none': '当前函数没有可提取为 typedef 的形参。',
    'host.extract.notAvailable': '该形参当前无法提取为 typedef，请重新打开面板再试。',
    'host.extract.inputTitle': '为 {name} 提取 typedef',
    'host.extract.prompt': '为 {name} 的嵌套类型 {type} 指定 typedef 名称：',
    'host.extract.nameRequired': '请输入 typedef 名称。',
    'host.extract.applied': '$(check) 已提取 typedef {name}',
    'host.extract.quickTitle': '将形参类型提取为 typedef',
    'host.extract.quickPlaceholder': '选择要提取的嵌套形参',
    'host.extract.quickDescription': '第 {index} 个参数',

    /* ---------------- static panel shell ---------------- */
    'panel.title': '重构 {name}()',
    'panel.htmlTitle': '重构函数原型',
    'panel.heading': '重构函数原型',
    'panel.close': '关闭',
    'panel.closeTitle': '关闭（Esc）',
    'panel.prototypeAria': '函数原型',
    'panel.kbd.click': '单击',
    'panel.hint.editBox': '编辑圆角框',
    'panel.kbd.hold': '长按',
    'panel.hint.dragGroup': '拖动参数组排序',
    'panel.kbd.alt': 'Alt',
    'panel.hint.moveGroup': '移动参数组',
    'panel.kbd.esc': 'Esc',
    'panel.hint.cancel': '取消',
    'panel.kbd.apply': 'Ctrl+Enter',
    'panel.hint.apply': '应用',
    'panel.legend.type': '类型',
    'panel.legend.typeHint': '单击改类型',
    'panel.legend.name': '名称',
    'panel.legend.nameHint': '单击改名',
    'panel.legend.dragHint': '长按拖动',
    'panel.impact.title': '受影响的调用处',
    'panel.impact.toggleAria': '展开或收起调用处列表',
    'panel.cancel': '取消',
    'panel.apply': '应用修改',
    'panel.sr.editHelp': '按 Enter 确认修改，按 Escape 取消。',
    'panel.applying': '正在应用修改…',
    'panel.hint.structure': '查看结构',
    'panel.readonlyNote': '只读结构视图 — 这个声明无法安全映射回源码 token。',
    'panel.returnTypeReadonlyNote':
      '返回类型是函数指针，在这里保持只读：改写它需要重写整个声明符。可以修改函数名、参数名或参数顺序。',
    'tree.title': '函数层级结构',
    'tree.toggleAria': '展开或收起函数层级结构',
    'tree.expandAllAria': '展开或收起所有节点',
    'tree.toggleNode': '展开或收起 {label}',
    'tree.sep': '：',
    'tree.aria': '函数层级结构',
    'tree.returnType': '返回类型',
    'tree.params': '参数',
    'tree.param': '参数 {index}',
    'tree.levels': '{count} 层嵌套类型',
    'tree.fnPointer': '指向函数的指针',
    'tree.fnArray': '函数指针数组',
    'tree.function': '函数类型',
    'tree.typedefBadge': 'typedef',
    'tree.typedefTitle': '由 typedef {name} 展开：{type}',
    'tree.truncated': '展开在深度上限处截断',
    'tree.cycle': 'typedef 别名循环',
    'summary.structureOnly': '当前以只读结构视图展示',

    /* ---------------- dynamic panel text ---------------- */
    'chip.editAria': '编辑',
    'chip.unnamed': '未命名',
    'chip.empty': '空',
    'chip.functionNameTitle': '函数名 — 单击修改',
    'chip.constructorNameTitle': '构造函数不能单独改名',
    'chip.functionNameAria': '函数名 {name}',
    'chip.returnTitle': '返回类型 — 单击修改',
    'chip.returnReadonlyTitle': '这个声明的返回类型只读：改写它需要重建整个声明符',
    'chip.returnUndeclared': '未声明',
    'chip.returnNone': '无返回类型',
    'chip.returnAria': '返回类型 {type}',
    'proto.noParams': '无参数',
    'group.aria': '参数 {index}：{name}，类型 {type}',
    'group.dragTitle': '长按拖动可调整参数顺序',
    'group.reorderDisabledTitle': '这个参数列表无法安全重排',
    'param.nameTitle': '参数名 — 单击修改',
    'param.nameReadonlyTitle': '该参数名无法映射回源码 token，保持只读',
    'param.patternTitle': '解构参数不能单独改名',
    'param.nameMissingTitle': '这个参数没有名字 — 单击为它命名',
    'param.unnamed': '未命名',
    'param.nameAria': '参数名 {name}',
    'param.typePlaceholder': '无类型',
    'param.typeTitle': '参数类型 — 单击修改',
    'param.typeReadonlyTitle': '该参数类型是嵌套声明符，只能在编辑器中修改',
    'param.typeAria': '参数类型 {type}',
    'param.typedefButton': '[typedef]',
    'param.typedefButtonTitle': '将 {type} 提取为 typedef',
    'param.typedefButtonAria': '将参数 {name} 的类型提取为 typedef',
    'impact.noCalls': '当前文件内没有调用',
    'impact.countTotal': '{total} 处调用',
    'impact.countChanged': ' · {changed} 处将重排',
    'impact.countSkipped': ' · {skipped} 处跳过',
    'impact.empty': '当前文件内没有找到这个函数的调用处，只会修改函数声明本身。',
    'impact.skippedFallback': '已跳过',
    'impact.more': '还有 {count} 处未显示…',
    'summary.hint': '单击圆角框可以改名或改类型',
    'summary.none': '还没有任何修改',
    'summary.prefix': '将要修改：{parts}',
    'apply.errors': '请先修正错误',
    'apply.ready': '应用修改（Ctrl+Enter）',
    'apply.none': '还没有修改',

    /* ---------------- core parser / planner messages ---------------- */
    'core.type.empty': '类型不能为空',
    'core.type.semicolon': '类型中不能包含分号',
    'core.type.functionBody': '类型中不能包含函数体',
    'core.type.comment': '类型中不能包含注释',
    'core.type.bracketMismatch': '类型中的括号不匹配：“{char}”',
    'core.type.comma': '类型中不能包含逗号',
    'core.type.unclosed': '类型中的括号没有闭合',
    'core.cursor.placeOnName': '请把光标放在函数名上（例如 void function(int a, int b) 中的 function）。',
    'core.cursor.notFunction':
      '没能把 “{word}” 解析成函数声明。请把光标放在函数声明或定义的函数名上。',
    'core.cursor.memberPointer': '暂不支持成员指针声明符（T C::*）。',
    'core.cursor.decltypeType': '暂不支持 decltype(...) / typeof(...) 类型。',
    'core.cursor.unbalancedDeclarator': '“{word}” 周围的声明符括号不匹配，无法解析。',
    'core.cursor.functionPointerShape':
      '“{word}” 属于函数指针变量的声明，不是函数。请把光标放在函数声明上。',
    'core.cursor.internalParseError': '解析器遇到未预期的结构并停止，请反馈这个声明。',
    'core.call.noParams': '该函数没有参数，但调用处传了实参',
    'core.call.tooManyArgs': '实参 {argCount} 个，多于声明的 {paramCount} 个参数，无法安全重排',
    'core.call.tooFewArgs': '实参 {argCount} 个，至少需要 {fixedCount} 个，无法安全重排',
    'core.call.partialArgs': '只传了前 {provided} 个实参，无法表达新的参数顺序',
    'core.plan.constructorRename': '构造函数不能单独改名（它的名字必须与类名一致）',
    'core.plan.invalidName': '“{name}” 不是合法的{lang}标识符{reserved}',
    'core.plan.reservedSuffix': '（这是保留字）',
    'core.plan.returnTypeEmpty': '返回类型不能为空',
    'core.plan.returnTypePrefix': '返回类型：{message}',
    'core.plan.inconsistentParams': '参数列表内部不一致，请重新打开面板',
    'core.plan.paramCountMismatch': '参数数量与声明不一致，请重新打开面板',
    'core.plan.invalidParamName': '参数名 “{name}” 不是合法的{lang}标识符{reserved}',
    'core.plan.paramSameAsFunction': '参数名 “{name}” 与函数名相同',
    'core.plan.duplicateParam': '参数名 “{name}” 重复',
    'core.plan.paramTypeEmpty': '参数 {param} 的类型不能为空',
    'core.plan.paramTypeError': '参数 “{param}”：{message}',
    'core.plan.structuredReadOnly': '无法把该声明安全映射回源码，保持只读；请在编辑器中修改。',
    'core.plan.nameUnsafe': '无法把函数名映射回原始声明的 token，因此不能在这里改名。',
    'core.plan.returnTypeUnsafe':
      '返回类型是函数指针或嵌套声明符，无法在这里安全改写，保持只读。',
    'core.plan.paramUnsafe': '参数 {param} 无法精确映射回源码 token，因此不能在这里修改。',
    'core.plan.verifyFailed': '编辑后的声明重新解析校验失败（{reason}），未应用修改。',
    'core.plan.verify.context': '编辑器上下文不完整',
    'core.plan.verify.parse': '编辑后的声明无法解析',
    'core.plan.verify.offset': '函数名位置意外移动',
    'core.plan.verify.overlap': '编辑区间与函数名重叠',
    'core.plan.verify.name': '函数名没有改成请求的名字',
    'core.plan.verify.params': '参数列表与请求的顺序/名字不一致',
    'core.plan.verify.return': '返回类型与请求的值不一致',
    'core.plan.verify.structure': '声明结构意外改变',
    'core.plan.verify.comments': '参数列表中的注释丢失或发生了变化',
    'core.plan.verify.typedef': '无法定位提取出的 typedef',
    'core.plan.verify.typedefStart': '提取出的 typedef 插入位置不正确',
    'core.plan.verify.typedefType': '提取出的 typedef 未能完整复现原参数类型',
    'core.plan.verify.typedefParam': '目标形参没有使用提取出的 typedef',
    'core.plan.verify.typedefDependency': '提取出的 typedef 引用了在其后声明的本地 typedef',
    'core.plan.verify.typedefComments': '提取 typedef 时注释丢失或被重复',
    'core.extract.context': '提取上下文不完整，请重新打开面板。',
    'core.extract.language': '只有 C/C++ 支持提取为 typedef。',
    'core.extract.param': '找不到所选的形参。',
    'core.extract.notNested': '只有具名的嵌套声明符（函数指针、数组或引用）才能提取为 typedef。',
    'core.extract.unnamed': '匿名形参不能提取为 typedef。',
    'core.extract.span': '该形参类型无法精确映射回源码 token。',
    'core.extract.notTopLevel': '只有顶层函数声明才支持提取为 typedef。',
    'core.extract.template': '模板函数暂不支持提取为 typedef。',
    'core.extract.dependency': '该形参引用的 typedef 声明在函数之后，提取后会形成非法引用。',
    'core.extract.insertion': '没有找到安全的顶层 typedef 插入位置。',
    'core.extract.invalidName': '“{name}”不是合法的 typedef 名字。',
    'core.extract.nameTaken': '名字“{name}”在当前文件中已被使用。',
    'core.extract.overlap': 'typedef 插入位置与形参替换范围发生重叠。',
    'core.extract.verifyFailed': '提取 typedef 未通过严格校验（{reason}）。',
    'core.plan.nestedTypeEdit':
      '参数 {param} 的类型是嵌套声明符（函数指针 / 数组），只能在编辑器中修改。',
    'core.plan.variadicLast': '可变参数（...）必须保持在参数列表最后',
    'core.plan.reorderUnsafe': '参数列表无法安全重建，未应用任何修改。',
    'core.plan.reorderCommentUnsafe': '未应用参数重排：参数之间的注释无法安全随参数移动。',
    'core.plan.callsDisabled': '配置已关闭“同步重排调用处”',
    'core.plan.skippedCalls': '{count} 处调用无法自动重排，已保留原样（详见列表）',
    'core.plan.internalError': '内部错误：无法生成互不冲突的编辑（{message}）',
  },
};

/** @param {string|undefined} locale */
export function normalizeLocale(locale) {
  return locale === 'en' ? 'en' : DEFAULT_LOCALE;
}

/**
 * Resolve the extension locale.
 *
 * `auto` follows the VS Code display language: any Chinese variant maps to the
 * Simplified Chinese dictionary, everything else falls back to English.
 *
 * @param {string|undefined} preference value of `signatureRefactor.language`
 * @param {string|undefined} appLanguage `vscode.env.language`, e.g. `zh-cn`
 */
export function resolveLocale(preference, appLanguage) {
  if (preference === 'en' || preference === 'zh-cn') return preference;
  const app = String(appLanguage || '').toLowerCase();
  return app.startsWith('zh') ? 'zh-cn' : 'en';
}

/**
 * Translate a key. Unknown keys are returned unchanged so a missing string can
 * never blank out the UI.
 *
 * @param {string} locale
 * @param {string} key
 * @param {Record<string, string|number>} [params]
 * @returns {string}
 */
export function translate(locale, key, params) {
  const table = STRINGS[normalizeLocale(locale)] || STRINGS[DEFAULT_LOCALE];
  let template = table[key];
  if (typeof template !== 'string') template = STRINGS[DEFAULT_LOCALE][key];
  if (typeof template !== 'string') return key;
  if (!params) return template;
  return template.replace(/\{(\w+)\}/g, (match, name) =>
    params[name] === undefined || params[name] === null ? match : String(params[name]),
  );
}

/** Flat copy of a locale's dictionary, safe to send to the webview. */
export function getStrings(locale) {
  return { ...(STRINGS[normalizeLocale(locale)] || STRINGS[DEFAULT_LOCALE]) };
}

/** Every locale must expose the same keys (checked by the unit tests). */
export function getDictionary(locale) {
  return STRINGS[normalizeLocale(locale)] || STRINGS[DEFAULT_LOCALE];
}

/* ------------------------------------------------------------------ */
/* current locale used by the pure core modules                        */
/* ------------------------------------------------------------------ */

let currentLocale = DEFAULT_LOCALE;

/** Called by the extension host on activation and configuration changes. */
export function setLocale(locale) {
  currentLocale = normalizeLocale(locale);
}

/** @returns {string} */
export function getLocale() {
  return currentLocale;
}

/**
 * Shorthand used by host/core code for the *current* locale. The webview does
 * not import this module; it receives `getStrings(locale)` instead.
 * @param {string} key
 * @param {Record<string, string|number>} [params]
 */
export function t(key, params) {
  return translate(currentLocale, key, params);
}
