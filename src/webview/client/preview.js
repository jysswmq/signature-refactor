/** Webview client module: preview. */
import { ctx, state, vscode, REMOTE_SEP } from './context.js';
import { $ } from './dom.js';

  /* ---------------------------------------------------------------- */
  /* host communication                                               */
  /* ---------------------------------------------------------------- */

  let previewTimer = null;

  function currentEdit() {
    const entries = ctx.displayEntries();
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
    const ids = new Set();
    for (const value of state.excludedCallIds) ids.add(Number(value));
    for (const value of state.autoExcludedCallIds) ids.add(Number(value));
    return Array.from(ids)
      .filter((value) => Number.isInteger(value))
      .sort((a, b) => a - b);
  }

  function currentExcludedRemote() {
    const out = [];
    const keys = new Set();
    for (const key of state.excludedRemote) keys.add(key);
    for (const key of state.autoExcludedRemote) keys.add(key);
    for (const key of keys) {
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
    ctx.render();
    schedulePreview();
  }


  function applyNow() {
    if ($('apply').disabled || state.busy) return;
    ctx.setBusy(true);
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

Object.assign(ctx, { currentEdit, currentExcluded, currentExcludedRemote, schedulePreview, pushEdit, applyNow, diffNow });
