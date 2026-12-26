/**
 * Workspace call-site scanner (project layer).
 *
 * Given the declaration currently open in the panel, find calls to the same
 * function name in the rest of the workspace. This is intentionally a *plain
 * text* scan using the same lexer/parser as the current file, not an LSP
 * workspace-symbol query:
 *
 *   - it works without a language server and in every supported language,
 *   - it is fast enough to run next to the panel,
 *   - it never resolves overloads on its own; the confidence badges and the
 *     per-site checkboxes keep the user in control.
 *
 * Performance and safety:
 *   - files that do not even contain the function name are skipped before the
 *     lexer runs (`String.prototype.includes` prefilter),
 *   - candidate files are opened with a small bounded concurrency pool; the
 *     returned list is still sorted and deterministic,
 *   - caps are configurable through `signatureRefactor.scan*` settings
 *     (default 120 files / 300 call sites / 2 MB per file), and files in
 *     generated or dependency directories are always excluded.
 *
 * Once a cap is reached the scan stops at a *file* boundary, so a file is
 * never included with only some of its sites.
 */

import * as vscode from 'vscode';
import { classifyCode } from '../core/lex.js';
import { findDeclarations } from '../core/signature.js';
import { findCallSites } from '../core/callsites.js';
import { langInfo } from '../core/lang.js';
import {
  moduleMentionsSymbol,
  parseCppIncludes,
  parseModuleSyntax,
} from '../core/modules.js';
import { mapLimit } from './task-pool.js';

export const MAX_SCAN_FILES = 120;
export const MAX_SCAN_SITES = 300;
export const MAX_SCAN_CHARS = 2 * 1024 * 1024;
export const SCAN_CONCURRENCY = 4;

/** Directories that never contain hand-written call sites worth editing. */
export const SCAN_EXCLUDE =
  '**/{node_modules,.git,.svn,.hg,dist,out,build,target,coverage,vendor,.next,.nuxt,.output,bin,obj}/**';

const CPP_EXTENSIONS = [
  'c',
  'h',
  'cc',
  'cp',
  'cpp',
  'cxx',
  'hpp',
  'hxx',
  'hh',
  'inl',
  'ipp',
  'tpp',
  'cu',
  'cuh',
  'm',
  'mm',
];

const TS_EXTENSIONS = ['ts', 'tsx', 'mts', 'cts', 'js', 'jsx', 'mjs', 'cjs'];

const GENERIC_EXTENSIONS = {
  java: ['java'],
  csharp: ['cs'],
  dart: ['dart'],
  python: ['py'],
};

/**
 * Normalize a filesystem path for comparisons. Windows and macOS default to
 * case-insensitive file systems, so their paths are folded to lower case.
 * @param {string} value
 * @param {string} [platform]
 */
export function normalizePath(value, platform = process.platform) {
  let path = String(value || '').replace(/\\/g, '/');
  // Both Windows and macOS default to case-insensitive file systems; comparing
  // paths case-sensitively there would miss the active file or duplicate it.
  if (platform === 'win32' || platform === 'darwin') path = path.toLowerCase();
  return path.replace(/\/+$/, '');
}

/** @param {string} value */
function dirOfNormalized(value) {
  const path = String(value || '');
  const index = path.lastIndexOf('/');
  return index > 0 ? path.slice(0, index) : index === 0 ? '/' : '';
}

/**
 * Resolve `spec` against `baseDir` and normalize `.`/`..` segments. Both inputs
 * are expected to already be normalized with forward slashes.
 * @param {string} baseDir
 * @param {string} spec
 */
function resolveRelativePath(baseDir, spec) {
  const raw = `${baseDir}/${String(spec || '').replace(/\\/g, '/')}`;
  const driveMatch = /^[A-Za-z]:/.exec(raw);
  const drive = driveMatch ? driveMatch[0] : '';
  const rest = drive ? raw.slice(2) : raw;
  const absolute = rest.startsWith('/');
  /** @type {string[]} */
  const parts = [];
  for (const part of rest.split('/')) {
    if (!part || part === '.') continue;
    if (part === '..') {
      if (parts.length > 0 && parts[parts.length - 1] !== '..') parts.pop();
      else if (!absolute) parts.push('..');
      continue;
    }
    parts.push(part);
  }
  return normalizePath(`${drive}${absolute ? '/' : ''}${parts.join('/')}`);
}

/**
 * Resolve a `#include` specifier against a known file map. Tries the including
 * file's directory, workspace roots, and finally a unique path suffix match.
 *
 * @param {string} fromPath normalized path of the including file
 * @param {string} specifier
 * @param {Map<string,string>} pathToUid normalized path -> uid
 * @param {string[]} workspaceRoots normalized roots
 * @returns {string|null}
 */
function resolveIncludeUid(fromPath, specifier, pathToUid, workspaceRoots) {
  const clean = String(specifier || '').replace(/\\/g, '/').trim();
  if (!clean) return null;
  const fromDir = dirOfNormalized(fromPath);
  const relative = resolveRelativePath(fromDir, clean);
  const direct = pathToUid.get(relative);
  if (direct) return direct;
  for (const root of workspaceRoots) {
    const candidate = resolveRelativePath(root, clean);
    const hit = pathToUid.get(candidate);
    if (hit) return hit;
  }
  const spec = normalizePath(clean).replace(/^\.\//, '');
  if (!spec) return null;
  const suffix = `/${spec}`;
  /** @type {string[]} */
  const matches = [];
  for (const [path, uid] of pathToUid) {
    if (path === spec || path.endsWith(suffix)) {
      if (!matches.includes(uid)) matches.push(uid);
    }
  }
  return matches.length === 1 ? matches[0] : null;
}

const MODULE_EXTENSIONS = ['.ts', '.tsx', '.mts', '.cts', '.d.ts', '.js', '.jsx', '.mjs', '.cjs'];
const JS_TO_TS_EXTENSIONS = {
  '.js': ['.ts', '.tsx', '.d.ts', '.mts', '.cts'],
  '.jsx': ['.tsx'],
  '.mjs': ['.mts'],
  '.cjs': ['.cts'],
};

/**
 * Resolve a relative TS/JS module specifier to a known file uid. Non-relative
 * specifiers (path aliases, packages) deliberately stay unresolved.
 *
 * @param {string} fromPath normalized module path
 * @param {string} specifier
 * @param {Map<string,string>} pathToUid
 * @returns {string|null}
 */
function resolveModuleUid(fromPath, specifier, pathToUid) {
  const spec = String(specifier || '').replace(/\\/g, '/');
  if (!(spec === '.' || spec === '..' || spec.startsWith('./') || spec.startsWith('../'))) {
    return null;
  }
  const base = resolveRelativePath(dirOfNormalized(fromPath), spec);
  const lookup = (candidate) => pathToUid.get(normalizePath(candidate)) || null;
  const direct = lookup(base);
  if (direct) return direct;
  for (const ext of MODULE_EXTENSIONS) {
    const hit = lookup(`${base}${ext}`);
    if (hit) return hit;
  }
  for (const [ext, replacements] of Object.entries(JS_TO_TS_EXTENSIONS)) {
    if (!base.endsWith(ext)) continue;
    const stem = base.slice(0, -ext.length);
    for (const replacement of replacements) {
      const hit = lookup(`${stem}${replacement}`);
      if (hit) return hit;
    }
  }
  for (const ext of MODULE_EXTENSIONS) {
    const hit = lookup(`${base}/index${ext}`);
    if (hit) return hit;
  }
  return null;
}

function workspaceRootPaths() {
  const folders = vscode.workspace && vscode.workspace.workspaceFolders;
  if (!Array.isArray(folders)) return [];
  return folders
    .map((folder) => normalizePath(folder && folder.uri ? folder.uri.fsPath || folder.uri.path : ''))
    .filter(Boolean);
}

/** Is this document inside a workspace folder? */
export function isInWorkspace(document) {
  const folders = vscode.workspace && vscode.workspace.workspaceFolders;
  if (!Array.isArray(folders) || folders.length === 0) return false;
  const fileName = document && document.uri && document.uri.fsPath;
  if (!fileName) return false;
  const file = normalizePath(fileName);
  return folders.some((folder) => {
    const root = normalizePath(folder && folder.uri ? folder.uri.fsPath : '');
    if (!root) return false;
    return file === root || file.startsWith(`${root}/`);
  });
}

/** Can the project layer run in this host + document? */
export function canScanWorkspace(document) {
  return Boolean(
    document &&
      document.uri &&
      document.uri.scheme === 'file' &&
      isInWorkspace(document) &&
      vscode.workspace &&
      typeof vscode.workspace.findFiles === 'function' &&
      typeof vscode.workspace.openTextDocument === 'function',
  );
}

function extensionsFor(info) {
  if (!info) return [];
  if (info.family === 'cpp') return CPP_EXTENSIONS;
  if (info.family === 'ts') return TS_EXTENSIONS;
  return GENERIC_EXTENSIONS[info.id] || [];
}

function sameFile(left, right) {
  if (!left || !right) return false;
  return normalizePath(left.fsPath || left.path) === normalizePath(right.fsPath || right.path);
}

function fileLabel(uri) {
  try {
    const relative = vscode.workspace.asRelativePath(uri, false);
    if (relative && !relative.startsWith('..') && !/^[A-Za-z]:[\\/]/.test(relative)) {
      return relative.replace(/\\/g, '/');
    }
  } catch {
    /* fall through */
  }
  return uri.fsPath || uri.path || uri.toString();
}

function languageMatches(document, info) {
  const fileInfo = langInfo(document.languageId);
  if (info.family === 'generic') return document.languageId === info.id;
  return fileInfo.family === info.family;
}

async function readStat(uri) {
  try {
    if (
      vscode.workspace.fs &&
      typeof vscode.workspace.fs.stat === 'function'
    ) {
      const stat = await vscode.workspace.fs.stat(uri);
      if (stat && typeof stat === 'object') {
        return { mtime: Number(stat.mtime) || 0, size: Number(stat.size) || 0 };
      }
    }
  } catch {
    /* stat is only a change-detection hint */
  }
  return null;
}

function positiveInt(value, fallback) {
  const number = Number(value);
  if (!Number.isFinite(number) || number < 1) return fallback;
  return Math.floor(number);
}

function emptyResult(extra = {}) {
  return {
    files: [],
    scannedFiles: 0,
    candidateFiles: 0,
    totalSites: 0,
    truncated: false,
    cancelled: false,
    error: '',
    ...extra,
  };
}

/**
 * @param {{
 *   document: any,
 *   analysis: any,
 *   isCancelled?: () => boolean,
 *   maxFiles?: number,
 *   maxSites?: number,
 *   maxChars?: number,
 *   concurrency?: number,
 *   onProgress?: (progress: {done:number, total:number}) => void
 * }} input
 *   `onProgress` is called once for every finished candidate file (including
 *   skipped, unreadable and prefiltered ones). `total` is fixed after
 *   `findFiles` is sorted and truncated to `maxFiles`.
 * @returns {Promise<{
 *   files: any[],
 *   scannedFiles: number,
 *   candidateFiles: number,
 *   totalSites: number,
 *   truncated: boolean,
 *   cancelled: boolean,
 *   error: string,
 *   moduleMeta?: Map<string, any>,
 *   activeModule?: any
 * }>}
 */
export async function scanWorkspaceCallSites({
  document,
  analysis,
  isCancelled,
  maxFiles,
  maxSites,
  maxChars,
  concurrency,
  onProgress,
}) {
  const info = analysis && analysis.info;
  const model = analysis && analysis.model;
  if (!info || !model) return emptyResult({ error: 'analysis' });

  const extensions = extensionsFor(info);
  if (extensions.length === 0) return emptyResult();

  const fileLimit = positiveInt(maxFiles, MAX_SCAN_FILES);
  const siteLimit = positiveInt(maxSites, MAX_SCAN_SITES);
  const charLimit = positiveInt(maxChars, MAX_SCAN_CHARS);

  const cancelled = typeof isCancelled === 'function' ? isCancelled : () => false;
  const pattern = `**/*.{${extensions.join(',')}}`;

  let uris;
  try {
    uris = await vscode.workspace.findFiles(pattern, SCAN_EXCLUDE, fileLimit + 1);
  } catch {
    return emptyResult({ error: 'search' });
  }
  if (!Array.isArray(uris)) return emptyResult({ error: 'search' });

  const pathOfUri = (uri) => normalizePath(uri && (uri.fsPath || uri.path || uri.toString()));
  // Deterministic candidate order: sort by normalized path *before* applying
  // the file cap and before scanning, so different `findFiles` orders yield the
  // same scanned files and the same whole-file prefix at the site cap.
  uris = uris
    .slice()
    .sort((left, right) => {
      const a = pathOfUri(left);
      const b = pathOfUri(right);
      return a < b ? -1 : a > b ? 1 : 0;
    });

  const candidates = uris.length;
  const truncatedCandidates = candidates > fileLimit;
  if (truncatedCandidates) uris = uris.slice(0, fileLimit);
  const progressTotal = uris.length;
  let progressDone = 0;
  const reportProgress = () => {
    progressDone++;
    if (typeof onProgress !== 'function') return;
    try {
      onProgress({ done: progressDone, total: progressTotal });
    } catch {
      /* progress reporting is best-effort */
    }
  };

  const activeUid = document.uri.toString();
  const activePath = pathOfUri(document.uri);
  const workspaceRoots = workspaceRootPaths();

  /** Path lookup for pairing resolution (candidate files + the active file). */
  /** @type {Map<string,string>} */
  const knownPathToUid = new Map();
  for (const uri of uris) {
    const path = pathOfUri(uri);
    if (path) knownPathToUid.set(path, uri.toString());
  }
  if (activePath) knownPathToUid.set(activePath, activeUid);

  const activeText =
    typeof analysis.text === 'string'
      ? analysis.text
      : document && typeof document.getText === 'function'
        ? document.getText()
        : '';
  let activeMask = analysis.mask || null;
  if (!activeMask && activeText) {
    try {
      activeMask = classifyCode(activeText, info.family);
    } catch {
      activeMask = null;
    }
  }

  const activeIncludeTargets = new Set();
  if (info.family === 'cpp' && activeText && activeMask) {
    for (const include of parseCppIncludes(activeText, activeMask)) {
      const target = resolveIncludeUid(activePath, include.specifier, knownPathToUid, workspaceRoots);
      if (target && target !== activeUid) activeIncludeTargets.add(target);
    }
  }

  const activeModule =
    info.family === 'ts' && activeText && activeMask ? parseModuleSyntax(activeText, activeMask) : null;
  if (activeModule) {
    for (const ref of activeModule.references || []) {
      if (ref.typeOnly || !ref.source) continue;
      ref.target = resolveModuleUid(activePath, ref.source, knownPathToUid);
    }
  }

  /**
   * Inspect one candidate file. Returns `null` when the file is not eligible,
   * or `{ scanned: true, entry?, moduleMeta? }` so the caller can keep
   * deterministic order.
   */
  const scanOneCandidate = async (uri) => {
    if (!uri) return null;
    if (sameFile(uri, document.uri)) return null;

    let remoteDocument;
    try {
      remoteDocument = await vscode.workspace.openTextDocument(uri);
    } catch {
      return null;
    }
    if (!remoteDocument || !languageMatches(remoteDocument, info)) return null;

    const text = remoteDocument.getText();
    if (text.length === 0 || text.length > charLimit) return null;

    const uid = uri.toString();
    const remotePath = pathOfUri(uri);
    let mask = null;
    const getMask = () => {
      if (!mask) mask = classifyCode(text, info.family);
      return mask;
    };

    // C/C++ header/implementation pairing: active includes candidate, or the
    // candidate includes the active file.
    let paired = false;
    if (info.family === 'cpp') {
      if (activeIncludeTargets.has(uid)) {
        paired = true;
      } else if (text.includes('#include')) {
        try {
          const includes = parseCppIncludes(text, getMask());
          paired = includes.some(
            (include) =>
              resolveIncludeUid(remotePath, include.specifier, knownPathToUid, workspaceRoots) ===
              activeUid,
          );
        } catch {
          paired = false;
        }
      }
    }

    // TS/JS module graph metadata is needed even for barrel files that do not
    // mention the symbol themselves (`export * from`).
    let module = null;
    if (info.family === 'ts' && /\b(?:import|export)\b/.test(text)) {
      try {
        module = parseModuleSyntax(text, getMask());
        for (const ref of module.references || []) {
          if (ref.typeOnly || !ref.source) continue;
          ref.target = resolveModuleUid(remotePath, ref.source, knownPathToUid);
        }
      } catch {
        module = null;
      }
    }
    const moduleMeta = module ? { uid, path: remotePath, module } : null;
    const mentions = module ? moduleMentionsSymbol(module, model.name) : false;

    // Cheap prefilter: most files in a workspace never mention this function.
    // Skipping declaration/call parsing here is the single biggest scan win.
    if (!text.includes(model.name) && !mentions) {
      return { scanned: true, moduleMeta };
    }

    let declarations;
    let sites;
    try {
      mask = getMask();
      declarations = findDeclarations(text, mask, info, model.name);
      // The active declaration offsets are meaningless in a remote file; if a
      // remote call happened to sit at the same offset it would be skipped as
      // "the declaration itself". Remote declarations are excluded by name
      // above, so neutralise the span for call-site collection.
      const remoteModel = { ...model, nameStart: -1, nameEnd: -1 };
      sites = findCallSites(text, mask, info, remoteModel, declarations);
    } catch {
      return { scanned: true, moduleMeta };
    }
    const includeEntry =
      sites.length > 0 || mentions || (paired && declarations.length > 0);
    if (!includeEntry) return { scanned: true, moduleMeta };

    return {
      scanned: true,
      moduleMeta,
      entry: {
        uid,
        file: fileLabel(uri),
        uri,
        document: remoteDocument,
        version: remoteDocument.version,
        stat: await readStat(uri),
        languageId: remoteDocument.languageId,
        text,
        mask,
        sites,
        declarations,
        paired,
        module,
      },
    };
  };

  const scanOne = async (uri) => {
    try {
      return await scanOneCandidate(uri);
    } catch {
      return null;
    } finally {
      reportProgress();
    }
  };

  const { results, cancelled: poolCancelled } = await mapLimit(
    uris,
    concurrency === undefined ? SCAN_CONCURRENCY : concurrency,
    scanOne,
    cancelled,
  );
  if (poolCancelled || cancelled()) return emptyResult({ cancelled: true });

  const files = [];
  /** @type {Map<string, any>} */
  const moduleMeta = new Map();
  let scannedFiles = 0;
  let totalSites = 0;
  let stoppedAtSiteLimit = false;

  for (const result of results) {
    if (!result) continue;
    if (result.scanned) scannedFiles++;
    if (result.moduleMeta) moduleMeta.set(result.moduleMeta.uid, result.moduleMeta);
    if (!result.entry) continue;
    files.push(result.entry);
    totalSites += result.entry.sites.length;
    if (totalSites >= siteLimit) {
      stoppedAtSiteLimit = true;
      break;
    }
  }

  files.sort((left, right) => left.file.localeCompare(right.file));
  return {
    files,
    scannedFiles,
    candidateFiles: candidates,
    totalSites,
    truncated: truncatedCandidates || stoppedAtSiteLimit,
    cancelled: false,
    error: '',
    moduleMeta,
    activeModule,
  };
}
