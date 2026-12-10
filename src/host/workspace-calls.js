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
 * Safety limits: at most 120 files / 300 call sites are considered. Files in
 * generated or dependency directories are excluded, as are files larger than
 * 2 MB, the current file, and files whose VS Code language does not match the
 * active language family. Once a limit is reached the scan stops at a *file*
 * boundary, so a file is never included with only some of its sites.
 */

import * as vscode from 'vscode';
import { classifyCode } from '../core/lex.js';
import { findDeclarations } from '../core/signature.js';
import { findCallSites } from '../core/callsites.js';
import { langInfo } from '../core/lang.js';

export const MAX_SCAN_FILES = 120;
export const MAX_SCAN_SITES = 300;
export const MAX_SCAN_CHARS = 2 * 1024 * 1024;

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
  rust: ['rs'],
  go: ['go'],
  swift: ['swift'],
  kotlin: ['kt', 'kts'],
  php: ['php'],
  dart: ['dart'],
};

function normalizePath(value) {
  let path = String(value || '').replace(/\\/g, '/');
  if (process.platform === 'win32') path = path.toLowerCase();
  return path.replace(/\/+$/, '');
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
 * @param {{document: any, analysis: any, isCancelled?: () => boolean}} input
 * @returns {Promise<{
 *   files: any[],
 *   scannedFiles: number,
 *   candidateFiles: number,
 *   totalSites: number,
 *   truncated: boolean,
 *   cancelled: boolean,
 *   error: string
 * }>}
 */
export async function scanWorkspaceCallSites({ document, analysis, isCancelled }) {
  const info = analysis && analysis.info;
  const model = analysis && analysis.model;
  if (!info || !model) return emptyResult({ error: 'analysis' });

  const extensions = extensionsFor(info);
  if (extensions.length === 0) return emptyResult();

  const cancelled = typeof isCancelled === 'function' ? isCancelled : () => false;
  const pattern = `**/*.{${extensions.join(',')}}`;

  let uris;
  try {
    uris = await vscode.workspace.findFiles(pattern, SCAN_EXCLUDE, MAX_SCAN_FILES + 1);
  } catch {
    return emptyResult({ error: 'search' });
  }
  if (!Array.isArray(uris)) return emptyResult({ error: 'search' });

  const candidates = uris.length;
  const truncatedCandidates = candidates > MAX_SCAN_FILES;
  if (truncatedCandidates) uris = uris.slice(0, MAX_SCAN_FILES);

  const files = [];
  let scannedFiles = 0;
  let totalSites = 0;
  let stoppedAtSiteLimit = false;

  for (const uri of uris) {
    if (cancelled()) return emptyResult({ cancelled: true });
    if (!uri) continue;
    if (sameFile(uri, document.uri)) continue;

    let remoteDocument;
    try {
      remoteDocument = await vscode.workspace.openTextDocument(uri);
    } catch {
      continue;
    }
    if (!remoteDocument || !languageMatches(remoteDocument, info)) continue;

    const text = remoteDocument.getText();
    if (text.length === 0 || text.length > MAX_SCAN_CHARS) continue;
    scannedFiles++;

    let mask;
    let declarations;
    let sites;
    try {
      mask = classifyCode(text, info.family);
      declarations = findDeclarations(text, mask, info, model.name);
      sites = findCallSites(text, mask, info, model, declarations);
    } catch {
      continue;
    }
    if (sites.length === 0) continue;

    files.push({
      uid: uri.toString(),
      file: fileLabel(uri),
      uri,
      document: remoteDocument,
      version: remoteDocument.version,
      stat: await readStat(uri),
      text,
      mask,
      sites,
    });
    totalSites += sites.length;
    if (totalSites >= MAX_SCAN_SITES) {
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
  };
}
