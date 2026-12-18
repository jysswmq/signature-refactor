/** Tiny DOM helpers, localisation lookup and UI settings. */
import { state } from './context.js';

  /* ---------------------------------------------------------------- */
  /* tiny DOM helpers — textContent only, never innerHTML             */
  /* ---------------------------------------------------------------- */

export function h(tag, props, ...children) {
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
        } else if (key === 'style' && value && typeof value === 'object') {
          // CSSOM only: CSP has no `style-src 'unsafe-inline'`.
          for (const prop of Object.keys(value)) el.style.setProperty(prop, String(value[prop]));
        } else el.setAttribute(key, value === true ? '' : String(value));
      }
    }
    append(el, children);
    return el;
  }

export function append(el, children) {
    for (const child of children) {
      if (child === null || child === undefined || child === false) continue;
      if (Array.isArray(child)) append(el, child);
      else el.append(child instanceof Node ? child : document.createTextNode(String(child)));
    }
  }

export const $ = (id) => document.getElementById(id);

  /* ---------------------------------------------------------------- */
  /* locale + theme                                                   */
  /* ---------------------------------------------------------------- */

  /**
   * Translate a key from the dictionary the host sent us. Unknown keys are
   * returned unchanged so a missing string can never blank out the UI.
   */
export function L(key, params) {
    const template = state.strings && state.strings[key];
    if (typeof template !== 'string') return key;
    if (!params) return template;
    return template.replace(/\{(\w+)\}/g, (match, name) =>
      params[name] === undefined || params[name] === null ? match : String(params[name]),
    );
  }

export function setCssVar(name, value) {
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
export function applyUiSettings(ui) {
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
export function applyStaticStrings() {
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

