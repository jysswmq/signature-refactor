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
    /** Call-site ids the user unchecked (advisory confidence is never auto-applied). */
    excludedCallIds: new Set(),
    /** Parameter ids the user deleted locally; the host confirms usages first. */
    removedParamIds: new Set(),
    /** Locally added parameters. Negative ids mark them as additions. */
    drafts: [],
    canAddParam: boot.canAddParam === true,
    /** Whether the language supports default parameter values (C++ / TS). */
    defaultsEnabled: boot.defaultsEnabled === true,
    /** id -> semantic | mismatch | unverified, from the language server. */
    callConfidence: new Map(),
    /** Project layer: scan status plus the calls found in other files. */
    remote: boot.remote || { status: 'off' },
    remoteFiles: [],
    remoteStats: null,
    /** `${uid}\u0000${id}` keys the user unchecked in other files. */
    excludedRemote: new Set(),
    remoteConfidence: new Map(),
    remoteOpen: true,
    remoteFocus: null,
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
    const entries = displayEntries();
    entries.forEach((entry, index) => {
      if (index > 0) paramsEl.append(h('span', { class: 'comma', text: ',' }));
      paramsEl.append(
        entry.kind === 'draft' ? draftGroupEl(entry.draft, index) : groupEl(entry.param, index),
      );
    });
    if (entries.length === 0) {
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
      const addInEditor = addParamButton();
      if (addInEditor) editor.append(addInEditor);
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
    const addButton = addParamButton();
    if (addButton) proto.append(addButton);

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

  /**
   * Per-parameter delete affordance. The host asks before removing a parameter
   * that is still referenced, then replies with `removeParam`.
   */
  function deleteParamButton(param) {
    if (param.canDelete !== true) return null;
    const name = param.name || L('param.unnamed');
    return h('button', {
      type: 'button',
      class: 'delete-btn',
      'data-delete-id': String(param.id),
      title: L('param.deleteTitle', { name }),
      'aria-label': L('param.deleteAria', { name }),
      text: '×',
      on: {
        pointerdown: (event) => event.stopPropagation(),
        click: (event) => {
          event.preventDefault();
          event.stopPropagation();
          vscode.postMessage({ type: 'deleteParam', paramId: param.id });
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
    const reorderLocked = state.drafts.length > 0;
    const canReorder = state.reorderEnabled !== false && !reorderLocked;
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
      title: canReorder
        ? L('group.dragTitle')
        : reorderLocked
          ? L('group.reorderLockedTitle')
          : L('group.reorderDisabledTitle'),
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
    const removeButton = deleteParamButton(param);
    if (removeButton) group.append(removeButton);

    if (canReorder) attachGroupInteractions(group, param);
    return group;
  }

  /* ---------------------------------------------------------------- */
  /* adding parameters                                                */
  /* ---------------------------------------------------------------- */

  /**
   * Fixed parameters plus pending drafts, with drafts inserted before a
   * trailing variadic parameter (which must stay last).
   */
  function displayEntries() {
    const entries = state.params.map((param) => ({ kind: 'param', param }));
    const drafts = state.drafts.map((draft) => ({ kind: 'draft', draft }));
    if (drafts.length === 0) return entries;
    const variadicIndex = state.params.findIndex((param) => param.variadic);
    const insertAt = variadicIndex >= 0 ? variadicIndex : entries.length;
    entries.splice(insertAt, 0, ...drafts);
    return entries;
  }

  function addParamButton() {
    if (!state.canAddParam) return null;
    return h('button', {
      type: 'button',
      class: 'add-param-btn',
      'data-add-param': '1',
      title: L('param.addTitle'),
      'aria-label': L('param.addAria'),
      text: '+',
      on: {
        pointerdown: (event) => event.stopPropagation(),
        click: (event) => {
          event.preventDefault();
          event.stopPropagation();
          addDraft();
        },
        keydown: (event) => {
          if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
            event.stopPropagation();
          }
        },
      },
    });
  }

  function addDraft() {
    if (!state.canAddParam) return;
    let id = -1;
    while (state.drafts.some((draft) => draft.id === id)) id -= 1;
    const draft = { id, name: '', type: '', defaultValue: '', callArg: '' };
    state.drafts.push(draft);
    state.focusKey = `p${draft.id}-name`;
    render();
    schedulePreview(0);
  }

  function removeDraft(id) {
    const index = state.drafts.findIndex((draft) => draft.id === id);
    if (index < 0) return;
    state.drafts.splice(index, 1);
    const neighbor = state.drafts[index] || state.drafts[index - 1] || null;
    state.focusKey = neighbor ? `p${neighbor.id}-name` : 'name';
    render();
    schedulePreview(0);
  }

  /**
   * Draft row: editable name / type chips, an optional default value
   * (languages with default arguments) and the expression to pass at call
   * sites. Drafts never take part in drag reorder.
   */
  function draftGroupEl(draft, index) {
    const group = h('span', {
      class: 'group is-new',
      'data-param-id': String(draft.id),
      'data-draft': '1',
      role: 'group',
      'aria-label': L('param.newGroupAria', { index: index + 1 }),
      title: L('param.newGroupAria', { index: index + 1 }),
    });

    const nameChip = chip({
      key: `p${draft.id}-name`,
      cls: 'chip-name',
      text: draft.name,
      placeholder: L('param.unnamed'),
      empty: !draft.name,
      title: L('param.nameTitle'),
      aria: L('param.nameAria', { name: draft.name || L('param.unnamed') }),
      commit: (value) => {
        draft.name = value;
        pushEdit();
      },
    });

    const typeChip = chip({
      key: `p${draft.id}-type`,
      cls: 'chip-type',
      text: draft.type,
      placeholder: L('param.typePlaceholder'),
      empty: !draft.type,
      title: L('param.typeTitle'),
      aria: L('param.typeAria', { type: draft.type || L('param.typePlaceholder') }),
      commit: (value) => {
        draft.type = value;
        pushEdit();
      },
    });

    if (state.style === 'ts') {
      group.append(nameChip, h('span', { class: 'paren', text: ':' }), typeChip);
    } else {
      group.append(typeChip, nameChip);
    }

    if (state.defaultsEnabled) {
      group.append(h('span', { class: 'paren', text: '=' }));
      group.append(
        chip({
          key: `p${draft.id}-default`,
          cls: 'chip-type chip-default',
          text: draft.defaultValue,
          placeholder: L('param.defaultPlaceholder'),
          empty: !draft.defaultValue,
          title: L('param.defaultTitle'),
          aria: L('param.defaultAria', {
            value: draft.defaultValue || L('param.defaultPlaceholder'),
          }),
          commit: (value) => {
            draft.defaultValue = value;
            pushEdit();
          },
        }),
      );
    }

    group.append(h('span', { class: 'paren', text: '→' }));
    group.append(
      chip({
        key: `p${draft.id}-call`,
        cls: 'chip-type chip-call',
        text: draft.callArg,
        placeholder: L('param.callPlaceholder'),
        empty: !draft.callArg,
        title: L('param.callTitle'),
        aria: L('param.callAria', { value: draft.callArg || L('param.callPlaceholder') }),
        commit: (value) => {
          draft.callArg = value;
          pushEdit();
        },
      }),
    );

    group.append(
      h('button', {
        type: 'button',
        class: 'delete-btn draft-delete',
        'data-delete-id': String(draft.id),
        title: L('param.draftDeleteTitle'),
        'aria-label': L('param.draftDeleteAria', { name: draft.name || L('param.unnamed') }),
        text: '×',
        on: {
          pointerdown: (event) => event.stopPropagation(),
          click: (event) => {
            event.preventDefault();
            event.stopPropagation();
            removeDraft(draft.id);
          },
          keydown: (event) => {
            if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
              event.stopPropagation();
            }
          },
        },
      }),
    );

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
        event.target.closest('.typedef-btn') ||
        event.target.closest('.delete-btn')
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

  function confidenceBadge(id) {
    const level = state.callConfidence.get(Number(id));
    if (level !== 'semantic' && level !== 'unverified' && level !== 'mismatch') return null;
    return h('span', {
      class: `row-confidence is-${level}`,
      text: L(`impact.confidence.${level}`),
      title: L(`impact.confidence.${level}.title`),
    });
  }

  function renderImpact() {
    const body = $('impact-body');
    const focused = document.activeElement;
    const focusId =
      focused && focused.classList && focused.classList.contains('row-check')
        ? focused.dataset.callId
        : null;
    body.textContent = '';

    const rows = state.previews || [];
    const count = (key, status) =>
      state.stats && typeof state.stats[key] === 'number'
        ? state.stats[key]
        : rows.filter((row) => row.status === status).length;
    const changed = count('reorderedCalls', 'reordered');
    const renamed = count('renamedCalls', 'renamed');
    const skipped = count('skippedCalls', 'skipped');
    const excluded = count('excludedCalls', 'excluded');
    const total =
      state.stats && typeof state.stats.totalCalls === 'number'
        ? state.stats.totalCalls
        : rows.length;

    $('impact-count').textContent =
      total === 0
        ? L('impact.noCalls')
        : L('impact.countTotal', { total }) +
          (changed ? L('impact.countChanged', { changed }) : '') +
          (renamed ? L('impact.countRenamed', { renamed }) : '') +
          (excluded ? L('impact.countExcluded', { excluded }) : '') +
          (skipped ? L('impact.countSkipped', { skipped }) : '');

    if (rows.length === 0) {
      body.append(h('div', { class: 'empty', text: L('impact.empty') }));
      return;
    }

    const limit = state.maxImpactItems;
    for (const row of rows.slice(0, limit)) {
      const statusClass =
        row.status === 'reordered'
          ? ''
          : row.status === 'skipped'
            ? ' is-skipped'
            : row.status === 'renamed'
              ? ' is-renamed'
              : row.status === 'excluded'
                ? ' is-excluded'
                : ' is-unchanged';
      const bodyCell = h('div', { class: 'row-body' });
      const badge = confidenceBadge(row.id);
      if (badge) bodyCell.append(badge);
      if (row.status === 'reordered' || row.status === 'renamed') {
        bodyCell.append(
          h('span', { class: 'row-before', text: row.before }),
          h('span', { class: 'row-arrow', text: '→' }),
          h('span', { class: 'row-after', text: row.after }),
        );
        if (row.status === 'renamed' && row.detail) {
          bodyCell.append(h('span', { class: 'row-note', text: row.detail }));
        }
      } else if (row.status === 'skipped' || row.status === 'excluded') {
        bodyCell.append(
          h('span', { class: 'row-before', text: row.before }),
          h('span', {
            class: 'row-note',
            text: `⚠ ${
              row.detail ||
              L(row.status === 'excluded' ? 'impact.excludedFallback' : 'impact.skippedFallback')
            }`,
          }),
        );
      } else {
        bodyCell.append(h('span', { class: 'row-before', text: row.before }));
      }

      const lineCell = h('div', { class: 'row-line' });
      const rowSelectable = row.selectable === true && Number.isInteger(Number(row.id));
      if (rowSelectable) {
        const checkbox = h('input', {
          type: 'checkbox',
          class: 'row-check',
          'data-call-id': String(row.id),
          'aria-label': L('impact.selectCallAria', {
            call: row.before,
            line: row.line,
          }),
          title: L('impact.selectCallAria', {
            call: row.before,
            line: row.line,
          }),
        });
        checkbox.checked = row.selected !== false;
        checkbox.addEventListener('change', () => toggleCallSite(row, checkbox));
        lineCell.append(checkbox);
      }
      lineCell.append(h('span', { class: 'row-line-label', text: `L${row.line}` }));

      body.append(
        h(
          'div',
          { class: `row${statusClass}`, role: 'listitem' },
          lineCell,
          bodyCell,
        ),
      );
    }

    if (rows.length > limit) {
      body.append(h('div', { class: 'empty', text: L('impact.more', { count: rows.length - limit }) }));
    }

    if (focusId !== null) {
      const next = body.querySelector(`.row-check[data-call-id="${focusId}"]`);
      if (next) next.focus();
    }
  }

  /* ---------------------------------------------------------------- */
  /* project layer: calls in other files                              */
  /* ---------------------------------------------------------------- */

  const REMOTE_SEP = '\u0000';

  function remoteKey(uid, id) {
    return `${uid}${REMOTE_SEP}${Number(id)}`;
  }

  function remoteConfidenceBadge(uid, id) {
    const level = state.remoteConfidence.get(remoteKey(uid, id));
    if (level !== 'semantic' && level !== 'unverified' && level !== 'mismatch') return null;
    return h('span', {
      class: `row-confidence is-${level}`,
      text: L(`impact.confidence.${level}`),
      title: L(`impact.confidence.${level}.title`),
    });
  }

  function remoteRowEl(file, row) {
    const id = Number(row.id);
    const selectable = row.selectable === true && Number.isInteger(id);
    const key = remoteKey(file.uid, id);
    const excluded = selectable && state.excludedRemote.has(key);
    const status = excluded ? 'excluded' : row.status;
    const statusClass =
      status === 'reordered'
        ? ''
        : status === 'skipped'
          ? ' is-skipped'
          : status === 'renamed'
            ? ' is-renamed'
            : status === 'excluded'
              ? ' is-excluded'
              : ' is-unchanged';

    const lineCell = h('div', { class: 'row-line' });
    if (selectable) {
      const callAria = L('impact.remote.selectCallAria', { file: file.file, line: row.line });
      const checkbox = h('input', {
        type: 'checkbox',
        class: 'row-check',
        'data-remote-file': file.uid,
        'data-remote-id': String(id),
        'aria-label': callAria,
        title: callAria,
      });
      checkbox.checked = !excluded;
      checkbox.addEventListener('change', () => toggleRemoteRow(file, row, checkbox.checked));
      lineCell.append(checkbox);
    }
    lineCell.append(h('span', { class: 'row-line-label', text: `L${row.line}` }));

    const bodyCell = h('div', { class: 'row-body' });
    const badge = remoteConfidenceBadge(file.uid, id);
    if (badge) bodyCell.append(badge);
    if (status === 'reordered' || status === 'renamed') {
      bodyCell.append(
        h('span', { class: 'row-before', text: row.before }),
        h('span', { class: 'row-arrow', text: '→' }),
        h('span', { class: 'row-after', text: row.after }),
      );
      if (status === 'renamed' && row.detail) {
        bodyCell.append(h('span', { class: 'row-note', text: row.detail }));
      }
    } else if (status === 'skipped' || status === 'excluded') {
      bodyCell.append(
        h('span', { class: 'row-before', text: row.before }),
        h('span', {
          class: 'row-note',
          text: `⚠ ${
            row.detail ||
            L(status === 'excluded' ? 'impact.excludedFallback' : 'impact.skippedFallback')
          }`,
        }),
      );
    } else {
      bodyCell.append(h('span', { class: 'row-before', text: row.before }));
    }

    return h(
      'div',
      { class: `row${statusClass}`, role: 'listitem', 'data-remote-row': key },
      lineCell,
      bodyCell,
    );
  }

  function remoteFileEl(file) {
    const rows = Array.isArray(file.rows) ? file.rows : [];
    const selectable = rows.filter(
      (row) => row.selectable === true && Number.isInteger(Number(row.id)),
    );
    const head = h('div', { class: 'remote-file-head' });
    if (selectable.length > 0) {
      const chosen = selectable.filter(
        (row) => !state.excludedRemote.has(remoteKey(file.uid, row.id)),
      ).length;
      const aria = L('impact.remote.selectFileAria', { file: file.file });
      const check = h('input', {
        type: 'checkbox',
        class: 'row-check remote-file-check',
        'data-remote-file': file.uid,
        'aria-label': aria,
        title: aria,
      });
      check.checked = chosen === selectable.length;
      check.indeterminate = chosen > 0 && chosen < selectable.length;
      check.addEventListener('change', () => toggleRemoteFile(file, check.checked));
      head.append(check);
    }
    head.append(h('span', { class: 'remote-file-name', title: file.file, text: file.file }));
    head.append(
      h('span', {
        class: 'remote-file-count',
        text: L('impact.remote.fileCount', { count: rows.length }),
      }),
    );

    const wrap = h('div', { class: 'remote-file', 'data-remote-uid': file.uid }, head);
    rows.forEach((row) => wrap.append(remoteRowEl(file, row)));
    return wrap;
  }

  function restoreRemoteFocus(focus) {
    if (!focus || !focus.uid) return;
    const body = $('remote-body');
    const selector = focus.kind === 'file' ? '.remote-file-check' : '.row-check';
    const target = Array.from(body.querySelectorAll(selector)).find(
      (box) =>
        box.dataset.remoteFile === focus.uid &&
        (focus.kind === 'file' || box.dataset.remoteId === String(focus.id)),
    );
    if (target) target.focus();
  }

  function renderRemote() {
    const section = $('remote');
    const remote = state.remote || { status: 'off' };
    const visible = remote.status !== 'off';
    section.hidden = !visible;
    if (!visible) return;

    const open = state.remoteOpen !== false;
    section.dataset.open = String(open);
    $('remote-head').setAttribute('aria-expanded', String(open));
    const body = $('remote-body');
    body.hidden = !open;

    // Keep keyboard focus on the checkbox the user just toggled, even when a
    // validation round-trip re-renders the section.
    const active = document.activeElement;
    let focus = state.remoteFocus;
    if (
      !focus &&
      active &&
      body.contains(active) &&
      active.classList &&
      active.classList.contains('row-check')
    ) {
      focus = {
        kind: active.classList.contains('remote-file-check') ? 'file' : 'row',
        uid: active.dataset.remoteFile,
        id: active.dataset.remoteId,
      };
    }
    state.remoteFocus = null;

    const status = remote.status || 'off';
    const files = Array.isArray(state.remoteFiles) ? state.remoteFiles : [];
    const stats = state.remoteStats || {};
    const sites =
      typeof stats.sites === 'number'
        ? stats.sites
        : files.reduce((sum, file) => sum + (Array.isArray(file.rows) ? file.rows.length : 0), 0);
    const ready = status === 'ready';

    $('remote-count').textContent =
      ready && files.length > 0
        ? L('impact.remote.count', { files: files.length, sites })
        : '';
    const banner = $('remote-banner');
    banner.hidden = !(ready && files.length > 0);
    if (!banner.hidden) banner.textContent = L('impact.remote.banner');

    section.classList.toggle('is-scanning', status === 'scanning');
    body.textContent = '';

    if (status === 'scanning') {
      body.append(
        h(
          'div',
          { class: 'empty' },
          h('span', { class: 'spinner', 'aria-hidden': 'true' }),
          L('impact.remote.scanning'),
        ),
      );
      return;
    }
    if (status === 'unsupported') {
      body.append(h('div', { class: 'empty', text: L('impact.remote.unsupported') }));
      return;
    }
    if (status === 'error') {
      body.append(h('div', { class: 'empty', text: L('impact.remote.error') }));
      return;
    }
    if (files.length === 0) {
      body.append(h('div', { class: 'empty', text: L('impact.remote.empty') }));
      return;
    }

    if (remote.truncated === true) {
      body.append(h('div', { class: 'impact-note', text: L('impact.remote.truncated') }));
    }
    for (const file of files) body.append(remoteFileEl(file));
    restoreRemoteFocus(focus);
  }

  function toggleRemoteRow(file, row, checked) {
    if (row.selectable !== true) return;
    const id = Number(row.id);
    const key = remoteKey(file.uid, id);
    if (checked) state.excludedRemote.delete(key);
    else state.excludedRemote.add(key);
    row.selected = checked;
    state.remoteFocus = { kind: 'row', uid: file.uid, id };
    renderRemote();
    schedulePreview(0);
  }

  function toggleRemoteFile(file, checked) {
    const rows = Array.isArray(file.rows) ? file.rows : [];
    for (const row of rows) {
      if (row.selectable !== true || !Number.isInteger(Number(row.id))) continue;
      const key = remoteKey(file.uid, Number(row.id));
      if (checked) state.excludedRemote.delete(key);
      else state.excludedRemote.add(key);
      row.selected = checked;
    }
    state.remoteFocus = { kind: 'file', uid: file.uid };
    renderRemote();
    schedulePreview(0);
  }

  /**
   * The validation payload is authoritative for which remote rows exist. Keep
   * the local exclusion set in sync, dropping ids that are no longer present.
   */
  function maintainRemoteExclusions() {
    const known = new Set();
    for (const file of state.remoteFiles) {
      for (const row of Array.isArray(file.rows) ? file.rows : []) {
        if (row.selectable !== true || !Number.isInteger(Number(row.id))) continue;
        const key = remoteKey(file.uid, row.id);
        known.add(key);
        if (row.selected === false) state.excludedRemote.add(key);
        else state.excludedRemote.delete(key);
      }
    }
    for (const key of Array.from(state.excludedRemote)) {
      if (!known.has(key)) state.excludedRemote.delete(key);
    }
  }

  function summaryParts(stats) {
    const parts = [];
    if (stats.nameChanged) parts.push(L('host.summary.name'));
    if (stats.returnTypeChanged) parts.push(L('host.summary.returnType'));
    if (stats.renamedParams) parts.push(L('host.summary.paramsRenamed', { count: stats.renamedParams }));
    if (stats.retypedParams) parts.push(L('host.summary.paramsRetyped', { count: stats.retypedParams }));
    if (stats.paramsRemoved) parts.push(L('host.summary.paramsRemoved', { count: stats.paramsRemoved }));
    if (stats.paramsAdded) parts.push(L('host.summary.paramsAdded', { count: stats.paramsAdded }));
    if (stats.paramOrderChanged) parts.push(L('host.summary.paramOrder'));
    if (stats.reorderedCalls) parts.push(L('host.summary.callsReordered', { count: stats.reorderedCalls }));
    return parts;
  }

  function remoteChanged() {
    return Boolean(state.remoteStats && state.remoteStats.changed);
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
    if (!stats.changed && !remoteChanged()) {
      summary.textContent = L('summary.none');
      return;
    }
    const parts = summaryParts(stats);
    if (state.remoteStats && state.remoteStats.filesWithEdits > 0) {
      parts.push(L('summary.remoteFiles', { files: state.remoteStats.filesWithEdits }));
    }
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
    const diff = $('diff');
    const hasErrors = state.errors.length > 0;
    const changed = Boolean((state.stats && state.stats.changed) || remoteChanged());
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

    diff.disabled = state.busy || hasErrors || !changed || state.structureOnly;
    diff.title = state.structureOnly
      ? L('summary.structureOnly')
      : state.busy
        ? L('panel.applying')
        : hasErrors
          ? L('apply.errors')
          : changed
            ? L('panel.diffTitle')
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
    renderRemote();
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
    const entries = displayEntries();
    return {
      name: state.name,
      returnType: state.returnType,
      params: entries.map((entry) =>
        entry.kind === 'draft'
          ? {
              id: entry.draft.id,
              name: entry.draft.name,
              type: entry.draft.type,
              defaultValue: entry.draft.defaultValue,
              callArg: entry.draft.callArg,
            }
          : {
              id: entry.param.id,
              name: entry.param.name,
              type: entry.param.type,
            },
      ),
      removed: Array.from(state.removedParamIds)
        .map((value) => Number(value))
        .filter((value) => Number.isInteger(value))
        .sort((a, b) => a - b),
    };
  }

  function currentExcluded() {
    return Array.from(state.excludedCallIds)
      .map((value) => Number(value))
      .filter((value) => Number.isInteger(value))
      .sort((a, b) => a - b);
  }

  function currentExcludedRemote() {
    const out = [];
    for (const key of state.excludedRemote) {
      const sep = key.lastIndexOf(REMOTE_SEP);
      if (sep < 0) continue;
      const file = key.slice(0, sep);
      const id = Number(key.slice(sep + 1));
      if (!file || !Number.isInteger(id)) continue;
      out.push({ file, id });
    }
    return out.sort((a, b) => (a.file === b.file ? a.id - b.id : a.file.localeCompare(b.file)));
  }

  function schedulePreview(delay = 80) {
    if (previewTimer) clearTimeout(previewTimer);
    previewTimer = setTimeout(() => {
      previewTimer = null;
      vscode.postMessage({
        type: 'preview',
        edited: currentEdit(),
        excluded: currentExcluded(),
        excludedRemote: currentExcludedRemote(),
      });
    }, delay);
  }

  function pushEdit() {
    render();
    schedulePreview();
  }

  function toggleCallSite(row, checkbox) {
    if (!row.selectable) return;
    const id = Number(row.id);
    if (checkbox.checked) state.excludedCallIds.delete(id);
    else state.excludedCallIds.add(id);
    row.selected = checkbox.checked;
    const rowEl = checkbox.closest('.row');
    if (rowEl) rowEl.classList.toggle('is-excluded', !checkbox.checked);
    schedulePreview(0);
  }

  function applyNow() {
    if ($('apply').disabled || state.busy) return;
    setBusy(true);
    vscode.postMessage({
      type: 'apply',
      edited: currentEdit(),
      excluded: currentExcluded(),
      excludedRemote: currentExcludedRemote(),
    });
  }

  function diffNow() {
    if ($('diff').disabled || state.busy) return;
    vscode.postMessage({
      type: 'diff',
      edited: currentEdit(),
      excluded: currentExcluded(),
      excludedRemote: currentExcludedRemote(),
    });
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
      state.remoteFiles = Array.isArray(payload.remoteFiles) ? payload.remoteFiles : [];
      state.remoteStats = payload.remoteStats || null;
      maintainRemoteExclusions();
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
      renderRemote();
      renderSummary();
      renderButtons();
    } else if (message.type === 'remote') {
      const payload = message.payload || {};
      const status = payload.status || 'off';
      state.remote = {
        status,
        scannedFiles: payload.scannedFiles,
        candidateFiles: payload.candidateFiles,
        totalSites: payload.totalSites,
        truncated: payload.truncated === true,
        error: payload.error || '',
      };
      state.remoteFiles = Array.isArray(payload.files) ? payload.files : [];
      state.remoteStats = payload.stats || null;
      if (status === 'scanning') {
        // A new scan invalidates every previous row and checkbox.
        state.excludedRemote.clear();
        state.remoteConfidence.clear();
      }
      renderRemote();
      renderSummary();
      renderButtons();
    } else if (message.type === 'remoteConfidence') {
      const items =
        message.payload && Array.isArray(message.payload.items)
          ? message.payload.items
          : [];
      state.remoteConfidence = new Map(
        items
          .filter((item) => item && typeof item.file === 'string')
          .map((item) => [remoteKey(item.file, item.id), item.level]),
      );
      renderRemote();
    } else if (message.type === 'confidence') {
      const items = message.payload && Array.isArray(message.payload.items)
        ? message.payload.items
        : [];
      state.callConfidence = new Map(
        items
          .map((item) => [Number(item && item.id), item && item.level])
          .filter((entry) => Number.isInteger(entry[0])),
      );
      renderImpact();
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
      vscode.postMessage({
        type: 'preview',
        edited: currentEdit(),
        excluded: currentExcluded(),
        excludedRemote: currentExcludedRemote(),
      });
    } else if (message.type === 'removeParam') {
      const payload = message.payload || {};
      const paramId = Number(payload.paramId);
      const index = state.params.findIndex((param) => Number(param.id) === paramId);
      if (index < 0) return;
      state.removedParamIds.add(paramId);
      state.params.splice(index, 1);
      const neighbor = state.params[index] || state.params[index - 1] || null;
      state.focusKey = neighbor ? `p${neighbor.id}-name` : 'name';
      render();
      schedulePreview(0);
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
  $('diff').addEventListener('click', diffNow);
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

  function toggleRemote() {
    state.remoteOpen = !state.remoteOpen;
    renderRemote();
  }

  $('remote-head').addEventListener('click', toggleRemote);
  $('remote-head').addEventListener('keydown', (event) => {
    if (event.key === 'Enter' || event.key === ' ' || event.key === 'Spacebar') {
      event.preventDefault();
      toggleRemote();
    }
  });

  $('structure-head').addEventListener('click', toggleStructure);
  $('structure-all').addEventListener('click', toggleAllNodes);
  $('structure-body').addEventListener('keydown', onTreeKeydown);

  applyUiSettings(bootUi);
  applyStaticStrings();
  render();
})();
