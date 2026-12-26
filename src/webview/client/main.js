/* Webview client entry point: wires host messages and DOM events. */
import { ctx, state, vscode, bootUi, remoteKey, normalizeSemanticCheck } from './context.js';
import { h, $, applyUiSettings, applyStaticStrings } from './dom.js';
import './editor.js';
import './structure.js';
import './params.js';
import './impact.js';
import './remote.js';
import './shell.js';
import './preview.js';

const {
  toggleAllNodes,
  toggleStructure,
  onTreeKeydown,
  renderMessages,
  renderImpact,
  renderRemote,
  maintainRemoteExclusions,
  refreshAutoExclusions,
  renderSummary,
  renderButtons,
  setBusy,
  render,
  currentEdit,
  currentExcluded,
  currentExcludedRemote,
  schedulePreview,
  applyNow,
  diffNow,
} = ctx;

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
        state.autoExcludedRemote.clear();
      } else if (status !== 'ready') {
        state.remoteConfidence.clear();
        state.autoExcludedRemote.clear();
      }
      renderImpact();
      renderRemote();
      renderSummary();
      renderButtons();
    } else if (message.type === 'remoteConfidence') {
      const payload = message.payload || {};
      const items = Array.isArray(payload.items) ? payload.items : [];
      if (state.semanticCheck === 'off') {
        state.remoteConfidence.clear();
        state.autoExcludedRemote.clear();
        renderImpact();
        renderRemote();
      } else {
        state.remoteConfidence = new Map(
          items
            .filter((item) => item && typeof item.file === 'string')
            .map((item) => [remoteKey(item.file, item.id), item.level]),
        );
        const autoChanged = refreshAutoExclusions();
        renderImpact();
        renderRemote();
        if (autoChanged) schedulePreview(0);
      }
    } else if (message.type === 'confidence') {
      const payload = message.payload || {};
      const items = Array.isArray(payload.items) ? payload.items : [];
      if (state.semanticCheck === 'off') {
        state.callConfidence.clear();
        state.autoExcludedCallIds.clear();
        renderImpact();
        renderRemote();
      } else {
        state.callConfidence = new Map(
          items
            .map((item) => [Number(item && item.id), item && item.level])
            .filter((entry) => Number.isInteger(entry[0])),
        );
        const autoChanged = refreshAutoExclusions();
        renderImpact();
        renderRemote();
        if (autoChanged) schedulePreview(0);
      }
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
      if (payload.semanticCheck !== undefined) {
        const nextMode = normalizeSemanticCheck(payload.semanticCheck);
        state.semanticCheck = nextMode;
        if (nextMode === 'off') {
          state.callConfidence.clear();
          state.remoteConfidence.clear();
        }
        refreshAutoExclusions();
      }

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
