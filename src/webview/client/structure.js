/** Webview client module: structure. */
import { ctx, state } from './context.js';
import { h, $, L } from './dom.js';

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
        { class: 'tree-row', style: { '--tree-depth': depth } },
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

Object.assign(ctx, { treeNodeLabel, shapeWord, shapeLabel, treeLabelEl, treeNodeEl, collectExpandableKeys, treeItems, focusTreeKey, toggleTreeNode, toggleAllNodes, toggleStructure, onTreeKeydown, renderStructure });
