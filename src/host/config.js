/**
 * Reads and sanitises every `signatureRefactor.*` setting.
 *
 * The webview receives the UI-related values as CSS values / dictionary data,
 * so everything is clamped or validated here before it crosses the boundary.
 * A malformed setting must never break the panel or inject arbitrary CSS.
 */

import * as vscode from 'vscode';
import { LANGUAGE_OPTIONS } from '../i18n.js';

export const CONFIG_SECTION = 'signatureRefactor';

/** Accepted values of `signatureRefactor.colorTheme`. */
export const COLOR_THEMES = ['auto', 'light', 'dark', 'highContrast'];

/** Accepted values of `signatureRefactor.typedefExtractPrompt`. */
export const TYPEDEF_EXTRACT_PROMPTS = ['always', 'never'];

/** Accepted values of `signatureRefactor.typedefPlacement`. */
export const TYPEDEF_PLACEMENTS = ['top', 'declaration'];

/** Accepted values of `signatureRefactor.semanticCheck`. */
export const SEMANTIC_CHECKS = ['off', 'hint', 'filter'];

const HEX_COLOR = /^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{4}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$/;

function clampNumber(value, min, max, fallback) {
  const number = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(number)) return fallback;
  return Math.min(max, Math.max(min, number));
}

function cleanFamily(value) {
  if (typeof value !== 'string') return '';
  // Keep a CSS font family usable as a single custom-property value.
  return value.replace(/[;{}]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 200);
}

function cleanColor(value) {
  if (typeof value !== 'string') return '';
  const trimmed = value.trim();
  return HEX_COLOR.test(trimmed) ? trimmed : '';
}

function pickEnum(value, allowed, fallback) {
  return allowed.includes(value) ? value : fallback;
}

/**
 * @typedef {Object} ExtensionConfig
 * @property {number} longPressMs
 * @property {number} maxImpactItems
 * @property {boolean} applyRecursivelyToCalls
 * @property {boolean} crossFileCallSites scan the workspace for call sites
 * @property {number} scanMaxFiles     workspace scan file cap (1..2000)
 * @property {number} scanMaxSites     workspace scan call-site cap (1..10000)
 * @property {number} scanMaxFileSizeKB skip files larger than this (64..65536)
 * @property {number} scanTimeoutMs    how long apply waits for a running scan (500..60000)
 * @property {'off'|'hint'|'filter'} semanticCheck call-site semantic verification mode
 * @property {number} semanticTimeoutMs per-request and apply-wait semantic timeout (200..10000)
 * @property {string} fontFamily      empty = VS Code UI font
 * @property {number} fontSize        px, 9..32
 * @property {string} codeFontFamily  empty = VS Code editor font
 * @property {number} codeFontSize    px, 0 = derive from fontSize
 * @property {string} language        auto | en | zh-cn
 * @property {string} colorTheme      auto | light | dark | highContrast
 * @property {string} accentColor     empty = theme colour
 * @property {string} groupBorderColor empty = theme colour
 * @property {boolean} showHierarchy  show the multi-level structure section
 * @property {boolean} expandHierarchy start with every structure node expanded
 * @property {'always'|'never'} typedefExtractPrompt prompt for the alias name
 * @property {'top'|'declaration'} typedefPlacement where the typedef is inserted
 */

/**
 * @returns {ExtensionConfig}
 */
export function readConfig() {
  const settings = vscode.workspace.getConfiguration(CONFIG_SECTION);
  return {
    longPressMs: clampNumber(settings.get('longPressMs', 200), 120, 2000, 200),
    maxImpactItems: Math.round(clampNumber(settings.get('maxImpactItems', 20), 0, 200, 20)),
    applyRecursivelyToCalls: /** @type {any} */ (settings.get('applyRecursivelyToCalls', true)) !== false,
    crossFileCallSites: /** @type {any} */ (settings.get('crossFileCallSites', true)) !== false,
    scanMaxFiles: Math.round(clampNumber(settings.get('scanMaxFiles', 120), 1, 2000, 120)),
    scanMaxSites: Math.round(clampNumber(settings.get('scanMaxSites', 300), 1, 10000, 300)),
    scanMaxFileSizeKB: Math.round(
      clampNumber(settings.get('scanMaxFileSizeKB', 2048), 64, 65536, 2048),
    ),
    scanTimeoutMs: Math.round(
      clampNumber(settings.get('scanTimeoutMs', 5000), 500, 60000, 5000),
    ),
    semanticCheck: pickEnum(settings.get('semanticCheck', 'hint'), SEMANTIC_CHECKS, 'hint'),
    semanticTimeoutMs: Math.round(
      clampNumber(settings.get('semanticTimeoutMs', 1500), 200, 10000, 1500),
    ),
    fontFamily: cleanFamily(settings.get('fontFamily', '')),
    fontSize: clampNumber(settings.get('fontSize', 13), 9, 32, 13),
    codeFontFamily: cleanFamily(settings.get('codeFontFamily', '')),
    codeFontSize: clampNumber(settings.get('codeFontSize', 0), 0, 32, 0),
    language: pickEnum(settings.get('language', 'auto'), LANGUAGE_OPTIONS, 'auto'),
    colorTheme: pickEnum(settings.get('colorTheme', 'auto'), COLOR_THEMES, 'auto'),
    accentColor: cleanColor(settings.get('accentColor', '')),
    groupBorderColor: cleanColor(settings.get('groupBorderColor', '')),
    showHierarchy: /** @type {any} */ (settings.get('showHierarchy', true)) !== false,
    expandHierarchy: /** @type {any} */ (settings.get('expandHierarchy', false)) === true,
    typedefExtractPrompt: pickEnum(
      settings.get('typedefExtractPrompt', 'always'),
      TYPEDEF_EXTRACT_PROMPTS,
      'always',
    ),
    typedefPlacement: pickEnum(
      settings.get('typedefPlacement', 'declaration'),
      TYPEDEF_PLACEMENTS,
      'declaration',
    ),
  };
}
