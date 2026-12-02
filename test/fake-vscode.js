/**
 * Minimal `vscode` module stand-in used to integration-test the extension host
 * code in plain Node. Everything observable is recorded on
 * `globalThis.__FAKE_VSCODE__` so a test can drive the panel.
 */

/** @type {any} */
export const host = (globalThis.__FAKE_VSCODE__ = globalThis.__FAKE_VSCODE__ || {});

export function resetHost() {
  for (const key of Object.keys(host)) delete host[key];
}

export class Position {
  constructor(line, character) {
    this.line = line;
    this.character = character;
  }
}

export class Range {
  constructor(start, end) {
    this.start = start;
    this.end = end;
  }
}

export class Uri {
  constructor(fsPath) {
    this.scheme = 'file';
    this.fsPath = fsPath;
    this.path = fsPath.replace(/\\/g, '/');
  }

  static file(fsPath) {
    return new Uri(fsPath);
  }

  static joinPath(base, ...segments) {
    const basePath = base && base.fsPath ? base.fsPath : String(base);
    return new Uri([basePath.replace(/[\\/]+$/, ''), ...segments].join('/'));
  }

  toString() {
    return `file://${this.path}`;
  }
}

export class WorkspaceEdit {
  constructor() {
    this.entries = [];
  }

  replace(uri, range, newText) {
    this.entries.push({ uri, range, newText });
  }

  get size() {
    return this.entries.length;
  }
}

export const ViewColumn = { Active: -1, Beside: -2, One: 1 };

export const env = {
  get language() {
    return host.language || 'zh-cn';
  },
};

/**
 * Simulate a `workspace.onDidChangeConfiguration` event.
 * @param {Record<string, any>} values raw setting names (without section prefix)
 * @param {string[]} [changedKeys]
 */
export function fireConfigurationChange(values = {}, changedKeys = Object.keys(values)) {
  host.config = { ...(host.config || {}), ...values };
  const event = {
    affectsConfiguration(section) {
      if (section === 'signatureRefactor') return true;
      return changedKeys.some((key) => section === `signatureRefactor.${key}`);
    },
  };
  if (host.configChangeHandler) host.configChangeHandler(event);
}

function lineStartsOf(text) {
  const starts = [0];
  for (let i = 0; i < text.length; i++) if (text[i] === '\n') starts.push(i + 1);
  return starts;
}

/** Text document double with real offset/position conversion. */
export class FakeDocument {
  constructor({ text, languageId = 'cpp', fileName = '/ws/demo.cpp' }) {
    this.text = text;
    this.languageId = languageId;
    this.fileName = fileName;
    this.uri = Uri.file(fileName);
    this.version = 1;
    this.isDirty = false;
  }

  getText() {
    return this.text;
  }

  positionAt(offset) {
    const starts = lineStartsOf(this.text);
    let line = 0;
    while (line + 1 < starts.length && starts[line + 1] <= offset) line++;
    return new Position(line, offset - starts[line]);
  }

  offsetAt(position) {
    const starts = lineStartsOf(this.text);
    return (starts[position.line] || 0) + position.character;
  }

  /** Apply disjoint edits expressed in the *current* text coordinates. */
  applyOffsets(edits) {
    const sorted = [...edits].sort((a, b) => b.start - a.start);
    let out = this.text;
    for (const edit of sorted) {
      out = out.slice(0, edit.start) + edit.newText + out.slice(edit.end);
    }
    this.text = out;
    this.version += 1;
    this.isDirty = true;
  }
}

function findDocument(uri) {
  const documents = host.documents || [];
  return documents.find((document) => document.uri.fsPath === uri.fsPath);
}

export const workspace = {
  get workspaceFolders() {
    return host.workspaceFolders;
  },
  getConfiguration() {
    return {
      get(key, fallback) {
        const overrides = host.config || {};
        return key in overrides ? overrides[key] : fallback;
      },
    };
  },
  asRelativePath(uri) {
    return uri.fsPath;
  },
  onDidChangeConfiguration(handler) {
    host.configChangeHandler = handler;
    return {
      dispose() {
        if (host.configChangeHandler === handler) host.configChangeHandler = undefined;
      },
    };
  },
  async applyEdit(edit) {
    host.applyEditCalls = (host.applyEditCalls || 0) + 1;
    const entries = [];
    for (const item of edit.entries) {
      const document = findDocument(item.uri);
      if (!document) return false;
      entries.push({
        document,
        start: document.offsetAt(item.range.start),
        end: document.offsetAt(item.range.end),
        newText: item.newText,
      });
    }
    const byDocument = new Map();
    for (const entry of entries) {
      if (!byDocument.has(entry.document)) byDocument.set(entry.document, []);
      byDocument.get(entry.document).push(entry);
    }
    for (const [document, edits] of byDocument) document.applyOffsets(edits);
    host.lastWorkspaceEdit = edit;
    return true;
  },
};

export const window = {
  get activeTextEditor() {
    return host.activeTextEditor || null;
  },
  createWebviewPanel(viewType, title, column, options) {
    const panel = {
      viewType,
      title,
      options,
      webview: {
        html: '',
        cspSource: 'vscode-webview://fake',
        asWebviewUri(uri) {
          return uri;
        },
        onDidReceiveMessage(handler) {
          host.messageHandler = handler;
          host.receiveSubscription = { dispose() {} };
          return host.receiveSubscription;
        },
        postMessage(message) {
          host.posted = host.posted || [];
          host.posted.push(message);
          return Promise.resolve(true);
        },
      },
      onDidDispose(handler) {
        host.disposeHandler = handler;
        return { dispose() {} };
      },
      reveal() {},
      dispose() {
        host.disposed = true;
        if (host.disposeHandler) host.disposeHandler();
      },
    };
    host.panel = panel;
    return panel;
  },
  showInformationMessage(message) {
    host.infoMessages = host.infoMessages || [];
    host.infoMessages.push(message);
    return Promise.resolve(undefined);
  },
  showWarningMessage(message) {
    host.warningMessages = host.warningMessages || [];
    host.warningMessages.push(message);
    return Promise.resolve(undefined);
  },
  showErrorMessage(message) {
    host.errorMessages = host.errorMessages || [];
    host.errorMessages.push(message);
    return Promise.resolve(undefined);
  },
  showInputBox(options) {
    host.inputBoxCalls = host.inputBoxCalls || [];
    host.inputBoxCalls.push(options);
    host.lastInputBox = options;
    if (typeof host.inputBoxHandler === 'function') {
      return Promise.resolve(host.inputBoxHandler(options));
    }
    return Promise.resolve(host.inputBoxResult);
  },
  showQuickPick(items, options) {
    host.quickPickCalls = host.quickPickCalls || [];
    host.quickPickCalls.push({ items, options });
    host.lastQuickPick = { items, options };
    if (typeof host.quickPickHandler === 'function') {
      return Promise.resolve(host.quickPickHandler(items, options));
    }
    return Promise.resolve(host.quickPickResult);
  },
  setStatusBarMessage(message) {
    host.statusBarMessages = host.statusBarMessages || [];
    host.statusBarMessages.push(message);
    return { dispose() {} };
  },
};

export const commands = {
  registerCommand(id, handler) {
    host.commands = host.commands || new Map();
    host.commands.set(id, handler);
    return { dispose: () => host.commands.delete(id) };
  },
  async executeCommand(id, ...args) {
    const handler = host.commands && host.commands.get(id);
    if (!handler) throw new Error(`command not registered: ${id}`);
    return handler(...args);
  },
};
