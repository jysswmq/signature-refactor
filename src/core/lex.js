/**
 * Code classification ("mask") layer.
 *
 * Everything downstream (signature parsing, call-site scanning, rename) needs to
 * know which characters are *code* and which are comments / string literals /
 * preprocessor directives. This module produces a per-character `Uint8Array`
 * mask for the whole document once, and every other module treats it as the
 * source of truth.
 *
 * Supported: C, C++, Objective-C(++), CUDA (line/block comments, quoted
 * literals incl. prefixes and raw strings, preprocessor lines), TS/JS/JSX/TSX
 * (line/block comments, quoted literals, template literals with `${()}`
 * interpolation, which stays *code* so identifiers inside it remain
 * renameable), and Python (# line comments, single/double and triple-quoted
 * strings including r/b/f/u/rb/br/fr/rf prefixes; f-strings stay STRING and
 * are guarded by the planner/usage layers).
 */

export const KIND = Object.freeze({
  CODE: 0,
  COMMENT: 1,
  STRING: 2,
  DIRECTIVE: 3,
});

const WORD_RE = /[A-Za-z0-9_$]/;

function isWordChar(ch) {
  return ch !== undefined && WORD_RE.test(ch);
}

/**
 * @param {string} text
 * @param {'cpp'|'ts'|'generic'|'py'} family
 * @returns {Uint8Array} mask, same length as text
 */
export function classifyCode(text, family) {
  if (family === 'py') return classifyPyCode(text);
  const n = text.length;
  const mask = new Uint8Array(n);
  const cpp = family === 'cpp';
  const ts = family === 'ts';

  /** @param {number} from @param {number} to @param {number} kind */
  function mark(from, to, kind) {
    const end = Math.min(to, n);
    for (let k = Math.max(from, 0); k < end; k++) mask[k] = kind;
  }

  function lineEnd(i) {
    const nl = text.indexOf('\n', i);
    return nl < 0 ? n : nl;
  }

  /**
   * End (exclusive) of a quoted literal starting at `i` (at the quote char).
   * Unterminated literals stop at end of line, which keeps the rest of the file
   * parseable in half-typed documents.
   */
  function quotedEnd(i) {
    const quote = text[i];
    let k = i + 1;
    while (k < n) {
      const ch = text[k];
      if (ch === '\\') {
        k += 2;
        continue;
      }
      if (ch === quote) return k + 1;
      if (ch === '\n') return k;
      k++;
    }
    return n;
  }

  /** C++ raw string: R"delim( ... )delim" */
  function rawStringEnd(i) {
    // i points at 'R', i+1 is '"'
    let k = i + 2;
    let delim = '';
    while (k < n && k - (i + 2) <= 16) {
      const ch = text[k];
      if (ch === '(') break;
      if (/\s/.test(ch) || ch === '\\' || ch === ')') return i + 2; // not a valid raw string
      delim += ch;
      k++;
    }
    if (text[k] !== '(') return i + 2;
    const terminator = ')' + delim + '"';
    const end = text.indexOf(terminator, k + 1);
    return end < 0 ? n : end + terminator.length;
  }

  /**
   * Template literal starting at `i` (backtick). Marks literal chunks as
   * strings, recurses into `${ ... }` so interpolated code stays code.
   * @returns {number} index just past the closing backtick
   */
  function templateEnd(i) {
    mark(i, i + 1, KIND.STRING); // `
    let k = i + 1;
    while (k < n) {
      const ch = text[k];
      if (ch === '\\') {
        mark(k, k + 2, KIND.STRING);
        k += 2;
        continue;
      }
      if (ch === '`') {
        mark(k, k + 1, KIND.STRING);
        return k + 1;
      }
      if (ch === '$' && text[k + 1] === '{') {
        mark(k, k + 2, KIND.STRING);
        k = codeUntilBrace(k + 2);
        mark(k, k + 1, KIND.STRING); // closing }
        k += 1;
        continue;
      }
      mark(k, k + 1, KIND.STRING);
      k++;
    }
    return n;
  }

  /**
   * Scan code (strings/comments/templates handled) until the `}` that closes a
   * template interpolation. Returns the index of that `}`.
   */
  function codeUntilBrace(start) {
    let k = start;
    let depth = 0;
    while (k < n) {
      const ch = text[k];
      if (ch === '/' && text[k + 1] === '/') {
        const e = lineEnd(k);
        mark(k, e, KIND.COMMENT);
        k = e;
        continue;
      }
      if (ch === '/' && text[k + 1] === '*') {
        const e = text.indexOf('*/', k + 2);
        const stop = e < 0 ? n : e + 2;
        mark(k, stop, KIND.COMMENT);
        k = stop;
        continue;
      }
      if (ch === '"' || ch === "'") {
        const e = quotedEnd(k);
        mark(k, e, KIND.STRING);
        k = e;
        continue;
      }
      if (ch === '`') {
        k = templateEnd(k);
        continue;
      }
      if (ch === '{') depth++;
      else if (ch === '}') {
        if (depth === 0) return k;
        depth--;
      }
      k++;
    }
    return n;
  }

  /** `#...` directive at the start of a line, honouring backslash continuations. */
  function directiveEnd(i) {
    let k = i;
    while (k < n) {
      const ch = text[k];
      if (ch === '\\' && (text[k + 1] === '\n' || (text[k + 1] === '\r' && text[k + 2] === '\n'))) {
        k += text[k + 1] === '\r' ? 3 : 2;
        continue;
      }
      if (ch === '\n') return k;
      k++;
    }
    return n;
  }

  function atLineStart(i) {
    let j = i - 1;
    while (j >= 0 && (text[j] === ' ' || text[j] === '\t')) j--;
    return j < 0 || text[j] === '\n';
  }

  let i = 0;
  while (i < n) {
    const ch = text[i];

    if (cpp && ch === '#' && atLineStart(i)) {
      const e = directiveEnd(i);
      mark(i, e, KIND.DIRECTIVE);
      i = e;
      continue;
    }

    if (ch === '/' && text[i + 1] === '/') {
      const e = lineEnd(i);
      mark(i, e, KIND.COMMENT);
      i = e;
      continue;
    }

    if (ch === '/' && text[i + 1] === '*') {
      const e = text.indexOf('*/', i + 2);
      const stop = e < 0 ? n : e + 2;
      mark(i, stop, KIND.COMMENT);
      i = stop;
      continue;
    }

    if (cpp && ch === 'R' && text[i + 1] === '"' && !isWordChar(text[i - 1])) {
      const e = rawStringEnd(i);
      mark(i, e, KIND.STRING);
      i = e;
      continue;
    }

    if (ch === '"' || ch === "'") {
      const e = quotedEnd(i);
      mark(i, e, KIND.STRING);
      i = e;
      continue;
    }

    if (ts && ch === '`') {
      i = templateEnd(i);
      continue;
    }

    i++;
  }

  return mask;
}

const PY_TWO_CHAR_PREFIXES = new Set(['rb', 'br', 'fr', 'rf']);
const PY_ONE_CHAR_PREFIXES = new Set(['r', 'b', 'f', 'u']);

/**
 * Python lexer: `#` runs to end of line, strings support single/double and
 * triple quotes plus r/b/f/u/rb/br/fr/rf prefixes. C-style `//` and `/*` stay
 * CODE. Prefixes are marked STRING together with the quotes so a leading
 * `f`/`b`/`r` letter can never be renamed as an identifier.
 */
function classifyPyCode(text) {
  const n = text.length;
  const mask = new Uint8Array(n);

  function mark(from, to, kind) {
    const end = Math.min(to, n);
    for (let k = Math.max(from, 0); k < end; k++) mask[k] = kind;
  }

  /** End (exclusive) of a Python string starting at its opening quote. */
  function pyStringEnd(quoteStart) {
    const quote = text[quoteStart];
    const triple =
      text[quoteStart + 1] === quote && text[quoteStart + 2] === quote;
    if (triple) {
      let k = quoteStart + 3;
      while (k < n) {
        const ch = text[k];
        if (ch === '\\') {
          k += 2;
          continue;
        }
        if (ch === quote && text[k + 1] === quote && text[k + 2] === quote) return k + 3;
        k++;
      }
      return n;
    }
    let k = quoteStart + 1;
    while (k < n) {
      const ch = text[k];
      if (ch === '\\') {
        // `\` + newline (LF or CRLF) is a line continuation inside the string.
        if (text[k + 1] === '\r' && text[k + 2] === '\n') {
          k += 3;
          continue;
        }
        k += 2;
        continue;
      }
      if (ch === quote) return k + 1;
      // An unclosed single-line string stops before the unescaped newline so
      // a half-typed literal cannot swallow the rest of the document.
      if (ch === '\n' || ch === '\r') return k;
      k++;
    }
    return n;
  }

  let i = 0;
  while (i < n) {
    const ch = text[i];
    if (ch === '#') {
      let e = i;
      while (e < n && text[e] !== '\n' && text[e] !== '\r') e++;
      mark(i, e, KIND.COMMENT);
      i = e;
      continue;
    }

    const prev = i > 0 ? text[i - 1] : '';
    const atWordBoundary = !prev || !/[A-Za-z0-9_]/.test(prev);
    if (atWordBoundary) {
      const two = text.slice(i, i + 2).toLowerCase();
      const one = ch.toLowerCase();
      let prefixLen = 0;
      if (PY_TWO_CHAR_PREFIXES.has(two) && (text[i + 2] === '"' || text[i + 2] === "'")) {
        prefixLen = 2;
      } else if (PY_ONE_CHAR_PREFIXES.has(one) && (text[i + 1] === '"' || text[i + 1] === "'")) {
        prefixLen = 1;
      }
      if (prefixLen > 0) {
        const quoteStart = i + prefixLen;
        const end = pyStringEnd(quoteStart);
        mark(i, end, KIND.STRING);
        i = end;
        continue;
      }
    }

    if (ch === '"' || ch === "'") {
      const end = pyStringEnd(i);
      mark(i, end, KIND.STRING);
      i = end;
      continue;
    }

    i++;
  }

  return mask;
}

/** True when the character at `index` is real code (not comment/string/directive). */
export function isCodeAt(mask, index) {
  return index >= 0 && index < mask.length && mask[index] === KIND.CODE;
}
