/* global acquireVsCodeApi */
/**
 * Signature Refactor — webview client.
 *
 * Renders the function prototype as editable chips grouped per parameter and
 * posts the desired signature back to the extension host, which validates it and
 * streams back the call-site impact preview.
 *
 * Interactions
 *   - click a chip          → inline rename / retype
 *   - Enter / F2 on a chip  → same, from the keyboard
 *   - long-press a group    → drag to reorder (the grip works immediately too)
 *   - Alt + ← / →           → move the focused group
 *   - Esc                   → close without changes
 *   - Ctrl/Cmd + Enter      → apply
 */
(function () {
  'use strict';

  const vscode = acquireVsCodeApi();
  const boot = JSON.parse(document.getElementById('bootstrap').textContent);
  const bootUi = boot.ui || {};

  const clone = (value) => JSON.parse(JSON.stringify(value));

  const state = {
    langLabel: boot.langLabel,
    style: boot.style,
    returnTypePosition: boot.returnTypePosition,
    syntax: boot.syntax,
    canEditName: boot.canEditName !== false,
    hasReturnType: boot.hasReturnType !== false,
    name: boot.name,
    returnType: boot.returnType || '',
    params: clone(boot.params || []),
    original: {
      name: boot.name,
      returnType: boot.returnType || '',
      params: clone(boot.params || []),
    },
    longPressMs:
      typeof boot.longPressMs === 'number'
        ? boot.longPressMs
        : typeof bootUi.longPressMs === 'number'
          ? bootUi.longPressMs
          : 200,
    maxImpactItems:
      typeof boot.maxImpactItems === 'number'
        ? boot.maxImpactItems
        : typeof bootUi.maxImpactItems === 'number'
          ? bootUi.maxImpactItems
          : 20,
    locale: bootUi.locale || 'zh-cn',
    strings: bootUi.strings || {},
    fileLine: boot.fileLine || '',
    subtitle: boot.subtitle || '',
    errors: boot.errors || [],
    warnings: boot.warnings || [],
    previews: boot.previews || [],
    stats: null,
    dragging: false,
    holdUntil: 0,
    focusKey: null,
    impactOpen: true,
    busy: false,
    structure: boot.structure || null,
    structureEnabled: boot.structureEnabled !== false,
    structureOpen: boot.structureOpen === true,
    structureForced: boot.structureForced === true,
    structureOnly: boot.structureOnly === true,
    returnTypeReadonly: boot.returnTypeReadonly === true,
    reorderEnabled: boot.reorderEnabled !== false,
    structuredSignature: boot.structuredSignature || '',
    signatureBefore: boot.structuredSignature || boot.subtitle || '',
    signatureAfter: boot.structuredSignature || boot.subtitle || '',
    /** Keys of nodes the user collapsed; everything else starts expanded. */
    collapsed: new Set(),
    treeFocusKey: 'root',
  };

  /* ---------------------------------------------------------------- */
  /* tiny DOM helpers — textContent only, never innerHTML             */
  /* ---------------------------------------------------------------- */

  function h(tag, props, ...children) {
    const el = document.createElement(tag);
    if (props) {
      for (const key of Object.keys(props)) {
        const value = props[key];
        if (value === undefined || value === null || value === false) continue;
        if (key === 'class') el.className = value;
        else if (key === 'text') el.textContent = value;
        else if (key === 'dataset') Object.assign(el.dataset, value);
        else if (key === 'on') {
          for (const event of Object.keys(value)) el.addEventListener(event, value[event]);
        } else if (key === 'style') el.setAttribute('style', value);
        else el.setAttribute(key, value === true ? '' : String(value));
      }
    }
    append(el, children);
    return el;
  }

  function append(el, children) {
    for (const child of children) {
      if (child === null || child === undefined || child === false) continue;
      if (Array.isArray(child)) append(el, child);
      else el.append(child instanceof Node ? child : document.createTextNode(String(child)));
    }
  }

  const $ = (id) => document.getElementById(id);

  /* ---------------------------------------------------------------- */
  /* locale + theme                                                   */
  /* ---------------------------------------------------------------- */

  /**
   * Translate a key from the dictionary the host sent us. Unknown keys are
   * returned unchanged so a missing string can never blank out the UI.
   */
  function L(key, params) {
    const template = state.strings && state.strings[key];
    if (typeof template !== 'string') return key;
    if (!params) return template;
    return template.replace(/\{(\w+)\}/g, (match, name) =>
      params[name] === undefined || params[name] === null ? match : String(params[name]),
    );
  }

  function setCssVar(name, value) {
    if (value === undefined || value === null || value === '') {
      document.body.style.removeProperty(name);
    } else {
      document.body.style.setProperty(name, String(value));
    }
  }

  /**
   * Apply the user's font / colour preferences. Empty strings remove the
   * custom property so the stylesheet falls back to the VS Code theme.
   */
  function applyUiSettings(ui) {
    if (!ui) return;
    setCssVar('--sr-font-family', ui.fontFamily);
    setCssVar('--sr-font-size', ui.fontSize ? `${ui.fontSize}px` : '');
    setCssVar('--sr-code-font-family', ui.codeFontFamily);
    setCssVar('--sr-code-font-size', ui.codeFontSize ? `${ui.codeFontSize}px` : '');
    setCssVar('--sr-accent', ui.accentColor);
    setCssVar('--sr-group-border', ui.groupBorderColor);

    const theme = ui.colorTheme;
    if (!theme || theme === 'auto') {
      document.body.removeAttribute('data-sr-theme');
    } else {
      document.body.setAttribute('data-sr-theme', theme);
    }
  }

  /** Re-apply every `data-i18n*` attribute in the static shell. */
  function applyStaticStrings() {
    for (const el of document.querySelectorAll('[data-i18n]')) {
      el.textContent = L(el.dataset.i18n);
    }
    for (const el of document.querySelectorAll('[data-i18n-title]')) {
      el.setAttribute('title', L(el.dataset.i18nTitle));
    }
    for (const el of document.querySelectorAll('[data-i18n-aria-label]')) {
      el.setAttribute('aria-label', L(el.dataset.i18nAriaLabel));
    }
    document.documentElement.lang = state.locale === 'en' ? 'en' : 'zh-CN';
    document.title = L('panel.title', { name: state.name });
  }

  /* ---------------------------------------------------------------- */
  /* editing                                                          */
  /* ---------------------------------------------------------------- */

  function beginEdit(chip, key, initial, commit) {
    if (chip.dataset.editing === '1') return;
    chip.dataset.editing = '1';
    chip.classList.add('is-editing');
    chip.textContent = '';

    const input = document.createElement('input');
    input.className = 'chip-input';
    input.type = 'text';
    input.value = initial;
    input.spellcheck = false;
    input.autocomplete = 'off';
    input.setAttribute('aria-label', chip.getAttribute('aria-label') || L('chip.editAria'));
    input.setAttribute('aria-describedby', 'edit-help');
    input.style.width = `${Math.max(3, Math.min(32, initial.length + 2))}ch`;
    chip.append(input);

    let finished = false;
    const finish = (value, restoreFocus) => {
      if (finished) return;
      finished = true;
      chip.dataset.editing = '0';
      chip.classList.remove('is-editing');
      if (value !== null && value !== initial) {
        state.focusKey = key;
        commit(value);
      } else {
        render();
        if (restoreFocus) focusKey(key);
      }
    };

    input.addEventListener('input', () => {
      input.style.width = `${Math.max(3, Math.min(32, input.value.length + 2))}ch`;
    });
    input.addEventListener('keydown', (event) => {
      event.stopPropagation();
      if (event.key === 'Enter') {
        event.preventDefault();
        finish(input.value.trim(), false);
      } else if (event.key === 'Escape') {
        event.preventDefault();
        finish(null, true);
      } else if (event.key === 'Tab') {
        finish(input.value.trim(), false);
      }
    });
    input.addEventListener('blur', (event) => {
      const next = event.relatedTarget;
      const nextKey = next && next.closest ? (next.closest('.chip') || {}).dataset : null;
      finish(input.value.trim(), false);
      if (nextKey && nextKey.key) {
        // The click that moved focus was swallowed by the re-render; replay it.
        setTimeout(() => {
          const target = document.querySelector(`[data-key="${nextKey.key}"]`);
          if (target) target.click();
        }, 0);
      }
    });

    input.focus();
    input.select();
  }

  function focusKey(key) {
    const target = document.querySelector(`[data-key="${key}"]`);
    if (target) target.focus();
  }

  /* ---------------------------------------------------------------- */
  /* chips                                                            */
  /* ---------------------------------------------------------------- */

  function chip(spec) {
    const classes = ['chip'];
    if (spec.cls) classes.push(spec.cls);
    if (spec.editable === false) classes.push('chip-readonly');
    if (spec.empty) classes.push('chip-empty');
    const el = h('span', {
      class: classes.filter(Boolean).join(' '),
      'data-key': spec.key,
      tabindex: spec.editable === false ? '-1' : '0',
      role: spec.editable === false ? 'text' : 'button',
      title: spec.title || '',
      'aria-label': spec.aria || spec.title || spec.text || L('chip.unnamed'),
      'aria-keyshortcuts': spec.editable === false ? undefined : 'Enter F2 Space',
    });
    el.textContent = spec.text === '' ? spec.placeholder || L('chip.empty') : spec.text;

    if (spec.editable !== false) {
      el.addEventListener('click', (event) => {
        event.stopPropagation();
        beginEdit(el, spec.key, spec.rawText !== undefined ? spec.rawText : spec.text, spec.commit);
      });
      el.addEventListener('keydown', (event) => {
        // Native buttons accept both Enter and Space; keep the chip equivalent.
        if (event.key === 'Enter' || event.key === 'F2' || event.key === ' ' || event.key === 'Spacebar') {
          event.preventDefault();
          event.stopPropagation();
          beginEdit(el, spec.key, spec.rawText !== undefined ? spec.rawText : spec.text, spec.commit);
        }
      });
    }
    return el;
  }

  /* ---------------------------------------------------------------- */
  /* prototype rendering                                              */
  /* ---------------------------------------------------------------- */

  function renderProto() {
    const proto = $('proto');
    proto.textContent = '';
    proto.classList.toggle('is-static', state.structureOnly);
    proto.classList.toggle('is-structured', !state.structureOnly && state.returnTypeReadonly);

    // Only declarations that cannot be mapped to source tokens at all fall
    // back to the static structure view.
    if (state.structureOnly) {
      proto.append(
        h('code', {
          class: 'proto-static',
          dir: 'ltr',
          text: state.structuredSignature || state.subtitle || '',
        }),
      );
      return;
    }

    const nameChip = chip({
      key: 'name',
      cls: 'chip-name',
      text: state.name,
      editable: state.canEditName,
      title: state.canEditName ? L('chip.functionNameTitle') : L('chip.constructorNameTitle'),
      aria: L('chip.functionNameAria', { name: state.name }),
      commit: (value) => {
        state.name = value;
        pushEdit();
      },
    });

    const returnChip = chip({
      key: 'rtype',
      cls: `chip-type chip-return ${state.returnType ? '' : 'chip-empty'}`,
      text: state.returnType,
      placeholder:
        state.style === 'ts' ? L('chip.returnUndeclared') : L('chip.returnNone'),
      empty: !state.returnType,
      editable: state.hasReturnType && !state.returnTypeReadonly,
      title: state.returnTypeReadonly ? L('chip.returnReadonlyTitle') : L('chip.returnTitle'),
      aria: L('chip.returnAria', { type: state.returnType || L('chip.returnUndeclared') }),
      commit: (value) => {
        state.returnType = value;
        pushEdit();
      },
    });

    const paramsEl = h('span', { class: 'params' });
    state.params.forEach((param, index) => {
      if (index > 0) paramsEl.append(h('span', { class: 'comma', text: ',' }));
      paramsEl.append(groupEl(param, index));
    });
    if (state.params.length === 0) {
      paramsEl.append(h('span', { class: 'proto-empty', text: L('proto.noParams') }));
    }

    // A function-pointer return type is read-only, but the name and parameters
    // still map back to exact tokens. Show the whole declaration above the
    // editable part instead of a return-type chip.
    if (state.returnTypeReadonly) {
      proto.append(
        h('code', {
          class: 'proto-source',
          dir: 'ltr',
          text: state.signatureAfter || state.structuredSignature || state.subtitle || '',
        }),
      );
      const editor = h('span', { class: 'proto-editor' });
      editor.append(
        nameChip,
        h('span', { class: 'paren', text: '(' }),
        paramsEl,
        h('span', { class: 'paren', text: ')' }),
      );
      proto.append(editor);
      return;
    }

    if (state.style === 'ts') {
      append(proto, [nameChip, h('span', { class: 'paren', text: '(' })]);
    } else if (state.hasReturnType) {
      append(proto, [returnChip, nameChip, h('span', { class: 'paren', text: '(' })]);
    } else {
      append(proto, [nameChip, h('span', { class: 'paren', text: '(' })]);
    }

    proto.append(paramsEl, h('span', { class: 'paren', text: ')' }));

    if (state.style === 'ts') {
      // keep `: ReturnType` together when the prototype wraps
      proto.append(
        h('span', { class: 'tail' }, h('span', { class: 'paren', text: ':' }), returnChip),
      );
    }
  }

  /* ---------------------------------------------------------------- */
  /* multi-level structure tree                                       */
  /* ---------------------------------------------------------------- */

  /** Localised name for a node, also used as the twisty's accessible label. */
  function treeNodeLabel(node) {
    if (node.kind === 'root') return node.name || '';
    if (node.kind === 'params') return L('tree.params');
    const sep = L('tree.sep');
    const type = shapeLabel(node);
    if (node.kind === 'return') return `${L('tree.returnType')}${sep}${type}`;
    const name = node.name || L('tree.param', { index: (node.index || 0) + 1 });
    return `${name}${sep}${type}`;
  }

  function shapeWord(shape) {
    if (shape === 'fn-pointer') return L('tree.fnPointer');
    if (shape === 'fn-array') return L('tree.fnArray');
    if (shape === 'function') return L('tree.function');
    return '';
  }

  /** `指向函数的指针 int (*)(int, int)` style label for a type node. */
  function shapeLabel(node) {
    const word = shapeWord(node.shape);
    const typeText = node.typeText || '';
    return word ? `${word} ${typeText}` : typeText;
  }

  /** Split prefix (`返回类型：`, `srcF：`, `参数 1：`) from the type text. */
  function treeLabelEl(node) {
    const label = h('span', { class: 'tree-label' });
    if (node.kind === 'root') {
      label.append(h('span', { class: 'tree-name', text: node.name || '' }));
      return label;
    }
    if (node.kind === 'params') {
      label.append(h('span', { class: 'tree-prefix', text: L('tree.params') }));
      return label;
    }
    const sep = L('tree.sep');
    let prefix = '';
    if (node.kind === 'return') prefix = `${L('tree.returnType')}${sep}`;
    else if (node.kind === 'param') {
      prefix = `${node.name || L('tree.param', { index: (node.index || 0) + 1 })}${sep}`;
    }
    if (prefix) label.append(h('span', { class: 'tree-prefix', text: prefix }));
    const word = shapeWord(node.shape);
    if (word) {
      label.append(
        h('span', { class: 'tree-kind', text: word }),
        document.createTextNode(' '),
      );
    }
    label.append(
      h('span', {
        class: `tree-type tree-shape-${node.shape || 'type'}`,
        text: node.typeText || '',
      }),
    );
    if (node.aliasName) {
      const chain =
        Array.isArray(node.typedefChain) && node.typedefChain.length > 1
          ? node.typedefChain.join(' → ')
          : node.aliasName;
      label.append(
        h('span', {
          class: 'tree-alias',
          text: L('tree.typedefBadge'),
          title: L('tree.typedefTitle', { name: chain, type: node.expandedTypeText || '' }),
        }),
      );
    }
    if (node.aliasName && node.expandedTypeText) {
      label.append(h('span', { class: 'tree-expanded', text: `→ ${node.expandedTypeText}` }));
    }
    const flag = node.cycle ? 'cycle' : node.truncated ? 'truncated' : '';
    if (flag) {
      const title = flag === 'cycle' ? L('tree.cycle') : L('tree.truncated');
      label.append(h('span', { class: 'tree-flag', text: '…', title, 'aria-label': title }));
    }
    return label;
  }

  function treeNodeEl(node, depth, isLast) {
    const children = Array.isArray(node.children) ? node.children : [];
    const hasChildren = children.length > 0;
    const expanded = hasChildren && !state.collapsed.has(node.key);
    const item = h(
      'div',
      {
        class: `tree-node${hasChildren ? ' has-children' : ' is-leaf'}${
          hasChildren && !expanded ? ' is-collapsed' : ''
        }`,
        role: 'treeitem',
        'aria-level': String(depth + 1),
        'aria-expanded': hasChildren ? String(expanded) : undefined,
        'data-tree-key': node.key,
        tabindex: node.key === state.treeFocusKey ? '0' : '-1',
      },
      h(
        'div',
        { class: 'tree-row', style: `--tree-depth:${depth}` },
        depth > 0
          ? h('span', {
              class: 'tree-branch',
              'aria-hidden': 'true',
              text: isLast ? '└─' : '├─',
            })
          : null,
        hasChildren
          ? h(
              'button',
              {
                type: 'button',
                class: 'tree-twisty',
                tabindex: '-1',
                'aria-expanded': String(expanded),
                'aria-label': L('tree.toggleNode', { label: treeNodeLabel(node) }),
                on: {
                  click: (event) => {
                    event.stopPropagation();
                    toggleTreeNode(node.key);
                  },
                },
              },
              h('span', { class: 'chev', 'aria-hidden': 'true', text: '▾' }),
            )
          : h('span', { class: 'tree-twisty is-leaf', 'aria-hidden': 'true' }),
        treeLabelEl(node),
      ),
    );

    item.firstChild.addEventListener('click', () => {
      state.treeFocusKey = node.key;
      item.focus();
    });

    if (hasChildren) {
      const group = h('div', { class: 'tree-children', role: 'group' });
      if (expanded) {
        children.forEach((child, index) =>
          group.append(treeNodeEl(child, depth + 1, index === children.length - 1)),
        );
      }
      item.append(group);
    }
    return item;
  }

  function collectExpandableKeys(node, out) {
    if (!node || !Array.isArray(node.children) || node.children.length === 0) return out;
    out.push(node.key);
    for (const child of node.children) collectExpandableKeys(child, out);
    return out;
  }

  function treeItems() {
    return Array.from($('structure-body').querySelectorAll('[role="treeitem"]'));
  }

  function focusTreeKey(key) {
    const target = $('structure-body').querySelector(`[data-tree-key="${key}"]`);
    if (!target) return;
    state.treeFocusKey = key;
    for (const item of treeItems()) item.tabIndex = item === target ? 0 : -1;
    target.focus();
  }

  function toggleTreeNode(key) {
    if (state.collapsed.has(key)) state.collapsed.delete(key);
    else state.collapsed.add(key);
    state.treeFocusKey = key;
    renderStructure();
    focusTreeKey(key);
  }

  function toggleAllNodes() {
    const structure = state.structure;
    if (!structure || !structure.root) return;
    const keys = collectExpandableKeys(structure.root, []);
    const anyCollapsed = keys.some((key) => state.collapsed.has(key));
    for (const key of keys) {
      if (anyCollapsed) state.collapsed.delete(key);
      else state.collapsed.add(key);
    }
    renderStructure();
    focusTreeKey(state.treeFocusKey);
  }

  function toggleStructure() {
    state.structureOpen = !state.structureOpen;
    renderStructure();
    $('structure-head').focus();
  }

  /** Roving-tabindex tree keyboard support (APG tree view pattern). */
  function onTreeKeydown(event) {
    const target = event.target;
    const item = target && target.closest ? target.closest('[role="treeitem"]') : null;
    if (!item) return;
    if (target.closest('.tree-twisty') && (event.key === 'Enter' || event.key === ' ')) {
      return; // let the native button click fire exactly once
    }

    const items = treeItems();
    const index = items.indexOf(item);
    const key = item.dataset.treeKey;
    const expandable = item.hasAttribute('aria-expanded');
    const expanded = item.getAttribute('aria-expanded') === 'true';

    const moveTo = (next) => {
      const bounded = Math.max(0, Math.min(items.length - 1, next));
      const targetItem = items[bounded];
      if (targetItem) focusTreeKey(targetItem.dataset.treeKey);
    };

    if (event.key === 'ArrowDown') {
      event.preventDefault();
      moveTo(index + 1);
    } else if (event.key === 'ArrowUp') {
      event.preventDefault();
      moveTo(index - 1);
    } else if (event.key === 'Home') {
      event.preventDefault();
      moveTo(0);
    } else if (event.key === 'End') {
      event.preventDefault();
      moveTo(items.length - 1);
    } else if (event.key === 'ArrowRight') {
      if (!expandable) return;
      event.preventDefault();
      if (!expanded) toggleTreeNode(key);
      else moveTo(index + 1);
    } else if (event.key === 'ArrowLeft') {
      if (expandable && expanded) {
        event.preventDefault();
        toggleTreeNode(key);
        return;
      }
      const parentGroup = item.parentElement;
      const parentItem = parentGroup ? parentGroup.closest('[role="treeitem"]') : null;
      if (parentItem) {
        event.preventDefault();
        focusTreeKey(parentItem.dataset.treeKey);
      }
    } else if (event.key === 'Enter' || event.key === ' ' || event.key === 'Spacebar') {
      if (!expandable) return;
      event.preventDefault();
      toggleTreeNode(key);
    }
  }

  function renderStructure() {
    const section = $('structure');
    const structure = state.structure;
    const available = Boolean(structure && structure.root);
    const visible = available && (state.structureEnabled || state.structureForced);

    section.hidden = !visible;
    $('hint-structure').hidden = !available;
    if (!visible) return;

    section.classList.toggle('is-open', state.structureOpen);
    $('structure-head').setAttribute('aria-expanded', String(state.structureOpen));
    $('structure-body').hidden = !state.structureOpen;
    $('structure-body').setAttribute('aria-label', L('tree.aria'));
    $('structure-count').textContent = L('tree.levels', {
      count: structure.nestedCount || 0,
    });

    if (!state.structureOpen) return;

    const body = $('structure-body');
    body.textContent = '';
    body.append(treeNodeEl(structure.root, 0, true));
  }

  /**
   * Compact extraction affordance for nested declarators. It is a real button
   * so Tab / Enter / Space work, and it stops pointer events before the group's
   * long-press drag handler can see them.
   */
  function typedefButton(param) {
    if (param.canExtractTypedef !== true) return null;
    const name = param.name || L('param.unnamed');
    const type = param.type || L('param.typePlaceholder');
    return h('button', {
      type: 'button',
      class: 'typedef-btn',
      'data-typedef-id': String(param.id),
      title: L('param.typedefButtonTitle', { type }),
      'aria-label': L('param.typedefButtonAria', { name }),
      text: L('param.typedefButton'),
      on: {
        pointerdown: (event) => event.stopPropagation(),
        click: (event) => {
          event.preventDefault();
          event.stopPropagation();
          vscode.postMessage({ type: 'extractTypedef', paramId: param.id });
        },
        keydown: (event) => {
          if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
            event.stopPropagation();
          }
        },
      },
    });
  }

  function groupEl(param, index) {
    const canRename = param.nameEditable !== false && param.mode !== 'pattern';
    const canRetype = param.typeEditable !== false;
    const canReorder = state.reorderEnabled !== false;
    const group = h('span', {
      class: 'group',
      'data-param-id': String(param.id),
      tabindex: canReorder ? '0' : '-1',
      role: 'group',
      'aria-label': L('group.aria', {
        index: index + 1,
        name: param.name || L('param.unnamed'),
        type: param.type || L('param.typePlaceholder'),
      }),
      'aria-keyshortcuts': canReorder ? 'Alt+ArrowLeft Alt+ArrowRight' : undefined,
      title: canReorder ? L('group.dragTitle') : L('group.reorderDisabledTitle'),
    });

    group.append(h('span', { class: 'grip', 'aria-hidden': 'true' }));

    const displayName = param.variadic && param.name ? `...${param.name}` : param.name;
    const nameChip = chip({
      key: `p${param.id}-name`,
      cls: 'chip-name',
      text: displayName,
      rawText: param.name,
      placeholder: param.variadic ? '...' : L('param.unnamed'),
      empty: !param.name,
      editable: canRename,
      title:
        param.mode === 'pattern'
          ? L('param.patternTitle')
          : !canRename
            ? L('param.nameReadonlyTitle')
            : param.name
              ? L('param.nameTitle')
              : L('param.nameMissingTitle'),
      aria: L('param.nameAria', { name: param.name || L('param.unnamed') }),
      commit: (value) => {
        param.name = value;
        pushEdit();
      },
    });

    const typeChip = chip({
      key: `p${param.id}-type`,
      cls: 'chip-type',
      text: param.type,
      placeholder: L('param.typePlaceholder'),
      empty: !param.type,
      editable: canRetype,
      title: canRetype ? L('param.typeTitle') : L('param.typeReadonlyTitle'),
      aria: L('param.typeAria', { type: param.type || L('param.typePlaceholder') }),
      commit: (value) => {
        param.type = value;
        pushEdit();
      },
    });

    if (param.optional) nameChip.classList.add('chip-optional');

    // C-style varargs (`...`) have no name to show.
    const showName = !(param.variadic && !param.name);
    if (state.style === 'ts') {
      group.append(nameChip, h('span', { class: 'paren', text: ':' }), typeChip);
    } else if (showName) {
      group.append(typeChip, nameChip);
    } else {
      group.append(typeChip);
    }

    const extractButton = typedefButton(param);
    if (extractButton) group.append(extractButton);

    if (canReorder) attachGroupInteractions(group, param);
    return group;
  }

  /* ---------------------------------------------------------------- */
  /* long-press drag                                                  */
  /* ---------------------------------------------------------------- */

  function attachGroupInteractions(group, param) {
    let holdTimer = null;
    let holdOrigin = null;

    const cancelHold = () => {
      if (holdTimer) {
        clearTimeout(holdTimer);
        holdTimer = null;
      }
      holdOrigin = null;
      group.classList.remove('is-holding');
    };

    group.addEventListener('pointerdown', (event) => {
      if (event.button !== 0 || state.dragging) return;
      if (
        event.target.closest('.chip') ||
        event.target.closest('input') ||
        event.target.closest('.typedef-btn')
      ) {
        return;
      }
      holdOrigin = { x: event.clientX, y: event.clientY, pointerId: event.pointerId };
      group.classList.add('is-holding');
      holdTimer = setTimeout(() => {
        holdTimer = null;
        startDrag(group, param, holdOrigin);
      }, state.longPressMs);
    });

    group.addEventListener('pointermove', (event) => {
      if (!holdOrigin || !holdTimer) return;
      if (Math.hypot(event.clientX - holdOrigin.x, event.clientY - holdOrigin.y) > 8) cancelHold();
    });

    for (const type of ['pointerup', 'pointercancel', 'pointerleave']) {
      group.addEventListener(type, cancelHold);
    }

    group.addEventListener('keydown', (event) => {
      if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return;
      if (!event.altKey) return;
      event.preventDefault();
      moveParamBy(param.id, event.key === 'ArrowLeft' ? -1 : 1);
      focusKey(`p${param.id}-name`);
    });
  }

  function clearDropMarkers() {
    for (const el of document.querySelectorAll('.group.drop-before, .group.drop-after')) {
      el.classList.remove('drop-before', 'drop-after');
    }
  }

  function startDrag(group, param, origin) {
    state.dragging = true;
    group.classList.add('is-dragging');
    document.body.classList.add('is-dragging');

    let targetId = null;
    let after = false;
    let lastX = origin ? origin.x : 0;
    let lastY = origin ? origin.y : 0;

    const onMove = (event) => {
      lastX = event.clientX;
      lastY = event.clientY;
      clearDropMarkers();
      const hit = document.elementFromPoint(event.clientX, event.clientY);
      const over = hit && hit.closest ? hit.closest('.group') : null;
      if (!over || over === group) {
        targetId = null;
        return;
      }
      const rect = over.getBoundingClientRect();
      after = event.clientX > rect.left + rect.width / 2;
      over.classList.add(after ? 'drop-after' : 'drop-before');
      targetId = over.dataset.paramId;
    };

    const finish = () => {
      document.removeEventListener('pointermove', onMove);
      document.removeEventListener('pointerup', finish);
      document.removeEventListener('pointercancel', finish);
      window.removeEventListener('blur', finish);
      clearDropMarkers();
      group.classList.remove('is-dragging');
      document.body.classList.remove('is-dragging');
      state.dragging = false;

      if (targetId !== null) {
        const from = state.params.findIndex((item) => String(item.id) === String(param.id));
        let to = state.params.findIndex((item) => String(item.id) === String(targetId));
        if (from >= 0 && to >= 0) {
          if (after) to += 1;
          if (to > from) to -= 1;
          if (to !== from) {
            const [moved] = state.params.splice(from, 1);
            state.params.splice(to, 0, moved);
            pushEdit();
            return;
          }
        }
      }
      render();
    };

    document.addEventListener('pointermove', onMove);
    document.addEventListener('pointerup', finish);
    document.addEventListener('pointercancel', finish);
    window.addEventListener('blur', finish);
    onMove({ clientX: lastX, clientY: lastY });
  }

  function moveParamBy(id, delta) {
    const from = state.params.findIndex((item) => item.id === id);
    const to = from + delta;
    if (from < 0 || to < 0 || to >= state.params.length) return;
    const [moved] = state.params.splice(from, 1);
    state.params.splice(to, 0, moved);
    pushEdit();
  }

  /* ---------------------------------------------------------------- */
  /* messages / impact / summary                                      */
  /* ---------------------------------------------------------------- */

  function renderMessages() {
    const host = $('messages');
    host.textContent = '';
    for (const error of state.errors) {
      host.append(
        h(
          'div',
          { class: 'msg msg-error' },
          h('span', { class: 'msg-icon', text: '✕' }),
          h('span', { text: error.message || String(error) }),
        ),
      );
    }
    for (const warning of state.warnings) {
      const text = warning.message || (warning.key ? L(warning.key, warning.params) : String(warning));
      host.append(
        h(
          'div',
          { class: 'msg msg-warn' },
          h('span', { class: 'msg-icon', text: '!' }),
          h('span', { text }),
        ),
      );
    }
  }

  function renderImpact() {
    const body = $('impact-body');
    body.textContent = '';

    const rows = state.previews || [];
    const changed = rows.filter((row) => row.status === 'reordered').length;
    const skipped = rows.filter((row) => row.status === 'skipped').length;
    const total = state.stats ? state.stats.totalCalls : rows.length;

    $('impact-count').textContent =
      total === 0
        ? L('impact.noCalls')
        : L('impact.countTotal', { total }) +
          (changed ? L('impact.countChanged', { changed }) : '') +
          (skipped ? L('impact.countSkipped', { skipped }) : '');

    if (rows.length === 0) {
      body.append(h('div', { class: 'empty', text: L('impact.empty') }));
      return;
    }

    const limit = state.maxImpactItems;
    for (const row of rows.slice(0, limit)) {
      const cls =
        row.status === 'reordered'
          ? 'row'
          : row.status === 'skipped'
            ? 'row is-skipped'
            : 'row is-unchanged';
      const bodyCell = h('div', { class: 'row-body' });
      if (row.status === 'reordered') {
        bodyCell.append(
          h('span', { class: 'row-before', text: row.before }),
          h('span', { class: 'row-arrow', text: '→' }),
          h('span', { class: 'row-after', text: row.after }),
        );
      } else if (row.status === 'skipped') {
        bodyCell.append(
          h('span', { class: 'row-before', text: row.before }),
          h('span', { class: 'row-note', text: `⚠ ${row.detail || L('impact.skippedFallback')}` }),
        );
      } else {
        bodyCell.append(h('span', { class: 'row-before', text: row.before }));
      }
      body.append(
        h(
          'div',
          { class: cls, role: 'listitem' },
          h('div', { class: 'row-line', text: `L${row.line}` }),
          bodyCell,
        ),
      );
    }

    if (rows.length > limit) {
      body.append(h('div', { class: 'empty', text: L('impact.more', { count: rows.length - limit }) }));
    }
  }

  function summaryParts(stats) {
    const parts = [];
    if (stats.nameChanged) parts.push(L('host.summary.name'));
    if (stats.returnTypeChanged) parts.push(L('host.summary.returnType'));
    if (stats.renamedParams) parts.push(L('host.summary.paramsRenamed', { count: stats.renamedParams }));
    if (stats.retypedParams) parts.push(L('host.summary.paramsRetyped', { count: stats.retypedParams }));
    if (stats.paramOrderChanged) parts.push(L('host.summary.paramOrder'));
    if (stats.reorderedCalls) parts.push(L('host.summary.callsReordered', { count: stats.reorderedCalls }));
    return parts;
  }

  function renderSummary() {
    const stats = state.stats;
    const summary = $('summary');
    if (state.structureOnly) {
      summary.textContent = L('summary.structureOnly');
      return;
    }
    if (!stats) {
      summary.textContent = L('summary.hint');
      return;
    }
    if (!stats.changed) {
      summary.textContent = L('summary.none');
      return;
    }
    const parts = summaryParts(stats);
    summary.textContent = parts.length
      ? L('summary.prefix', { parts: parts.join(' · ') })
      : L('summary.none');
  }

  function renderStatus() {
    const status = $('status');
    status.textContent = '';
    status.classList.toggle('is-visible', state.busy);
    status.classList.toggle('is-busy', state.busy);
    $('panel-card').setAttribute('aria-busy', state.busy ? 'true' : 'false');
    if (!state.busy) return;
    status.append(h('span', { class: 'spinner', 'aria-hidden': 'true' }), L('panel.applying'));
  }

  function renderButtons() {
    const apply = $('apply');
    const hasErrors = state.errors.length > 0;
    const changed = Boolean(state.stats && state.stats.changed);
    apply.disabled = state.busy || hasErrors || !changed || state.structureOnly;
    apply.title = state.structureOnly
      ? L('summary.structureOnly')
      : state.busy
        ? L('panel.applying')
        : hasErrors
          ? L('apply.errors')
          : changed
            ? L('apply.ready')
            : L('apply.none');
  }

  function setBusy(value) {
    state.busy = Boolean(value);
    renderButtons();
    renderStatus();
  }

  function render() {
    renderProto();
    const note = $('proto-note');
    if (state.structureOnly) {
      note.hidden = false;
      note.textContent = L('panel.readonlyNote');
    } else if (state.returnTypeReadonly) {
      note.hidden = false;
      note.textContent = L('panel.returnTypeReadonlyNote');
    } else {
      note.hidden = true;
      note.textContent = '';
    }
    $('hints').hidden = state.structureOnly;
    $('legend').hidden = state.structureOnly;
    renderStructure();
    renderMessages();
    renderImpact();
    renderSummary();
    renderButtons();
    renderStatus();
    if (state.focusKey) {
      const key = state.focusKey;
      state.focusKey = null;
      focusKey(key);
    }
  }

  /* ---------------------------------------------------------------- */
  /* host communication                                               */
  /* ---------------------------------------------------------------- */

  let previewTimer = null;

  function currentEdit() {
    return {
      name: state.name,
      returnType: state.returnType,
      params: state.params.map((param) => ({
        id: param.id,
        name: param.name,
        type: param.type,
      })),
    };
  }

  function pushEdit() {
    render();
    if (previewTimer) clearTimeout(previewTimer);
    previewTimer = setTimeout(() => {
      previewTimer = null;
      vscode.postMessage({ type: 'preview', edited: currentEdit() });
    }, 80);
  }

  function applyNow() {
    if ($('apply').disabled || state.busy) return;
    setBusy(true);
    vscode.postMessage({ type: 'apply', edited: currentEdit() });
  }

  window.addEventListener('message', (event) => {
    const message = event.data;
    if (!message || typeof message !== 'object') return;
    if (message.type === 'validation') {
      const payload = message.payload || {};
      state.errors = payload.errors || [];
      state.warnings = payload.warnings || [];
      state.previews = payload.previews || [];
      state.stats = payload.stats || null;
      if (typeof payload.signatureBefore === 'string' && payload.signatureBefore) {
        state.signatureBefore = payload.signatureBefore;
      }
      if (typeof payload.signature === 'string' && payload.signature) {
        state.signatureAfter = payload.signature;
        const source = document.querySelector('.proto-source');
        if (source) source.textContent = payload.signature;
      }
      if (state.dragging) return;
      setBusy(false);
      renderMessages();
      renderImpact();
      renderSummary();
      renderButtons();
    } else if (message.type === 'busy') {
      setBusy(message.value === true);
    } else if (message.type === 'settings') {
      const payload = message.payload || {};
      if (payload.locale) state.locale = payload.locale;
      if (payload.strings) state.strings = payload.strings;
      if (typeof payload.longPressMs === 'number') state.longPressMs = payload.longPressMs;
      if (typeof payload.maxImpactItems === 'number') state.maxImpactItems = payload.maxImpactItems;
      if (typeof payload.showHierarchy === 'boolean') state.structureEnabled = payload.showHierarchy;
      if (payload.expandHierarchy === true) state.structureOpen = true;

      applyUiSettings(payload);
      applyStaticStrings();
      render();
      // Re-run validation so core messages/impact details switch language too.
      vscode.postMessage({ type: 'preview', edited: currentEdit() });
    } else if (message.type === 'notice') {
      setBusy(false);
      const host = $('messages');
      host.append(
        h(
          'div',
          { class: 'msg msg-warn' },
          h('span', { class: 'msg-icon', text: 'i' }),
          h('span', { text: message.text || '' }),
        ),
      );
    }
  });

  document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape') {
      const editing = document.querySelector('[data-editing="1"]');
      if (editing) return;
      event.preventDefault();
      vscode.postMessage({ type: 'cancel' });
      return;
    }
    if ((event.ctrlKey || event.metaKey) && event.key === 'Enter') {
      event.preventDefault();
      applyNow();
    }
  });

  $('cancel').addEventListener('click', () => vscode.postMessage({ type: 'cancel' }));
  $('apply').addEventListener('click', applyNow);
  $('close').addEventListener('click', () => vscode.postMessage({ type: 'cancel' }));

  function toggleImpact() {
    state.impactOpen = !state.impactOpen;
    $('impact').dataset.open = String(state.impactOpen);
    $('impact-head').setAttribute('aria-expanded', String(state.impactOpen));
  }

  $('impact-head').addEventListener('click', toggleImpact);
  $('impact-head').addEventListener('keydown', (event) => {
    if (event.key === 'Enter' || event.key === ' ' || event.key === 'Spacebar') {
      event.preventDefault();
      toggleImpact();
    }
  });

  $('structure-head').addEventListener('click', toggleStructure);
  $('structure-all').addEventListener('click', toggleAllNodes);
  $('structure-body').addEventListener('keydown', onTreeKeydown);

  applyUiSettings(bootUi);
  applyStaticStrings();
  render();
})();
