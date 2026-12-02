import type { Position, Location } from '../types';

export interface EnumMember {
  name: string;
  value: number | string;
  /** Payload types for a tagged variant, e.g. ['f64', 'f64'] for Rect(f64, f64). */
  payload?: string[];
}

export interface FuncParam {
  name: string;
  type: string;
  /** Default value expression, when the parameter declares one. */
  default?: string;
}

export interface StructField {
  name: string;
  type: string;
  /** Default value expression, when the field declares one. */
  default?: string;
}

export interface GraySymbol {
  name: string;
  kind: 'variable' | 'constant' | 'function' | 'struct' | 'enum' | 'alias' | 'parameter';
  line: number;   // 0-indexed
  char: number;   // 0-indexed, start of the name
  declaration: string; // full declaration line text
  type?: string;           // parsed Grayscale type for mut/const/parameter declarations
  enumMembers?: EnumMember[];
  structFields?: StructField[];
  /** Functions declared inside a struct body. */
  structFunctions?: GraySymbol[];
  params?: FuncParam[];
  /** Return signature as written, e.g. `i64` or `(quotient i64, remainder i64)`. */
  returns?: string;
  /** Name of the enclosing function, when this symbol is local/parameter. */
  container?: string;
  /** End line (0-indexed, inclusive) of the enclosing scope, when known. */
  scopeEndLine?: number;
}

/**
 * Names declared by one `mut`/`const` line, after the keyword. A line may declare
 * several: `a, b i64 = 1, 2`, `a i64, b f64 = f()`, `kept, _ = f()`. A type
 * written once after the last name applies to every name that has none of its own.
 */
function declaredNames(afterKeyword: string): { name: string; type?: string }[] {
  const head = afterKeyword.replace(/\/\/.*$/, '').split('=')[0];
  const segments: string[] = [];
  let depth = 0;
  let start = 0;
  for (let k = 0; k < head.length; k++) {
    const c = head[k];
    if (c === '(' || c === '[' || c === '{') depth++;
    else if (c === ')' || c === ']' || c === '}') depth--;
    else if (c === ',' && depth === 0) { segments.push(head.slice(start, k)); start = k + 1; }
  }
  segments.push(head.slice(start));

  const parsed = segments.map(seg => /^\s*([A-Za-z_][A-Za-z0-9_]*)\s*(.*?)\s*$/.exec(seg));
  const sharedType = parsed[parsed.length - 1]?.[2] || undefined;
  const hasOwnTypes = parsed.slice(0, -1).some(p => p && p[2]);
  const result: { name: string; type?: string }[] = [];
  for (const p of parsed) {
    if (!p || p[1] === '_') continue;
    result.push({ name: p[1], type: p[2] || (hasOwnTypes ? undefined : sharedType) });
  }
  return result;
}

// Single-line declaration patterns
const MUT_PATTERN    = /^\s*(?:private\s+)?mut\s+(?=[A-Za-z])/;
const CONST_VAR_PATTERN = /^\s*(?:private\s+)?const\s+(?=[A-Za-z])(?![A-Za-z0-9_]+\s+(?:struct|enum)\b)/;
const FUNC_PATTERN   = /^\s*(?:private\s+)?(?:unsafe\s+)?(?:do|fn|func)\s+([A-Za-z][A-Za-z0-9_]*)\s*\(/;
// Keyword-less variable declaration: `mut` is optional, so `count i64 = 0` and
// `name, other i64` are declarations. A type token is required after the name —
// the fully-inferred form (`name = expr`) is indistinguishable from a plain
// assignment and is left to the assignment path.
const BARE_VAR_PATTERN = /^\s*(?:private\s+)?((?:[A-Za-z][A-Za-z0-9_]*\s*,\s*)*[A-Za-z][A-Za-z0-9_]*)\s+(\[|\^|map\b|[A-Za-z][A-Za-z0-9_]*)/;
// Line-leading words that start a statement, never a keyword-less declaration.
const NON_DECL_HEADS = new Set([
  'return', 'for', 'for_each', 'if', 'when', 'switch', 'otherwise', 'else', 'or',
  'elif', 'is', 'case', 'default', 'break', 'continue', 'loop', 'while',
  'as_long_as', 'import', 'use', 'using', 'ensure', 'defer', 'new', 'and',
  'const', 'mut', 'do', 'fn', 'func', 'alias', 'distinct', 'generic', 'private', 'unsafe', 'range', 'cast',
  'in', 'not_in', 'println', 'print', 'eprintln', 'eprint', 'extern',
]);
const STRUCT_PATTERN = /^\s*(?:private\s+)?const\s+([A-Za-z][A-Za-z0-9_]*)\s+struct\b/;
const ENUM_PATTERN   = /^\s*(?:private\s+)?const\s+([A-Za-z][A-Za-z0-9_]*)\s+enum\b/;
const ALIAS_PATTERN  = /^\s*(?:private\s+)?(?:distinct\s+)?alias\s+([A-Za-z][A-Za-z0-9_]*)\s*=\s*(.+?)\s*$/;
// Tagged-enum destructuring: `is Shape.Circle(radius)` or `is .Circle(radius)`
const IS_PATTERN     = /^\s*(?:is|case)\s+(?:([A-Za-z][A-Za-z0-9_]*)\s*)?\.([A-Za-z_][A-Za-z0-9_]*)\s*\(([^)]*)\)/;

/**
 * Extract the declared Grayscale type from a `mut` or `const` line.
 *
 * Handles:  mut x i64 = 42
 *           mut arr [u8] = {}
 *           mut m map[string:i64] = {:}
 *           mut p ^Foo = addr(x)
 *           mut foo = new(Foo)      ← no annotation, returns undefined
 */
function extractType(line: string): string | undefined {
  // Tokenise loosely: split on whitespace but keep bracket groups intact
  const trimmed = line.trim();
  // Strip leading keyword (mut / const)
  const withoutKw = trimmed.replace(/^(mut|const)\s+/, '');
  // Strip name
  const afterName = withoutKw.replace(/^[A-Za-z][A-Za-z0-9_]*\s*/, '');

  if (!afterName || afterName.startsWith('=')) return undefined;

  // Match the type token: could be [T], [[T]], [T,N], map[K:V], ^T, or a bare identifier
  const typeMatch = afterName.match(
    /^(\[\[.*?\]\]|\[.*?\]|map\[[^\]]*\]|\^?[A-Za-z][A-Za-z0-9_]*(?:\.[A-Za-z][A-Za-z0-9_]*)?(?:\[[^\]]*\])?)/,
  );
  if (!typeMatch) return undefined;

  const candidate = typeMatch[1].trim();
  // If the candidate is '=' it means no type annotation
  return candidate === '=' ? undefined : candidate;
}

/**
 * Extract the type token from the text immediately following a keyword-less
 * declaration's name list (e.g. ` i64 = 0`, ` [u8]`, ` map[string:i64]`).
 */
function extractTypeAfter(afterNames: string): string | undefined {
  const s = afterNames.trim();
  const mt = s.match(
    /^(\[\[.*?\]\]|\[.*?\]|map\[[^\]]*\]|\^?[A-Za-z][A-Za-z0-9_]*(?:\.[A-Za-z][A-Za-z0-9_]*)?(?:\[[^\]]*\])?)/,
  );
  return mt ? mt[1].trim() : undefined;
}

/**
 * Split a parameter or argument list on top-level commas, ignoring commas
 * nested inside brackets, parens, or string literals.
 */
function splitTopLevel(text: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let quote: string | null = null;
  let current = '';

  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quote) {
      current += c;
      if (c === '\\') { current += text[++i] ?? ''; continue; }
      if (c === quote) quote = null;
      continue;
    }
    if (c === '"' || c === "'" || c === '`') { quote = c; current += c; continue; }
    if (c === '(' || c === '[' || c === '{') depth++;
    if (c === ')' || c === ']' || c === '}') depth--;
    if (c === ',' && depth === 0) { parts.push(current); current = ''; continue; }
    current += c;
  }
  if (current.trim()) parts.push(current);
  return parts.map(p => p.trim()).filter(Boolean);
}

/**
 * Parse a function parameter list into names, types, and defaults.
 *
 * Handles grouped names sharing a type (`a, b i64`), defaults
 * (`port i64 = 8080`), reference params (`&buf [u8]`), and type
 * parameters (`T generic`).
 */
function parseParams(list: string): FuncParam[] {
  const params: FuncParam[] = [];
  // Grouped names only bind to the next part that carries a type, so collect
  // bare names until one is found.
  let pending: string[] = [];

  for (const part of splitTopLevel(list)) {
    let decl = part;
    let def: string | undefined;
    const eq = part.search(/=(?!=)/);
    if (eq !== -1) {
      decl = part.slice(0, eq).trim();
      def = part.slice(eq + 1).trim() || undefined;
    }

    const bare = decl.replace(/^&\s*/, '').trim();
    const m = bare.match(/^([A-Za-z][A-Za-z0-9_]*)\s+(.+)$/);
    if (!m) {
      // A name with no type yet: part of a group like `a, b i64`.
      if (/^[A-Za-z][A-Za-z0-9_]*$/.test(bare)) pending.push(bare);
      continue;
    }

    const type = m[2].trim();
    for (const name of [...pending, m[1]]) {
      params.push(def === undefined ? { name, type } : { name, type, default: def });
    }
    pending = [];
  }
  return params;
}

/**
 * Split a function declaration into its parameter list and return signature.
 */
function parseSignature(line: string): { params: FuncParam[]; returns?: string; open: number; close: number } {
  const open = line.indexOf('(');
  if (open === -1) return { params: [], open: -1, close: -1 };

  let depth = 0;
  let close = -1;
  for (let i = open; i < line.length; i++) {
    if (line[i] === '(') depth++;
    else if (line[i] === ')') { depth--; if (depth === 0) { close = i; break; } }
  }
  if (close === -1) return { params: [], open, close: -1 };

  const params = parseParams(line.slice(open + 1, close));
  const arrow = line.indexOf('->', close);
  if (arrow === -1) return { params, open, close };

  // The return signature ends at the `{` that opens the body. Return types
  // never contain braces, so the first one is always the body.
  let tail = line.slice(arrow + 2);
  const brace = tail.indexOf('{');
  if (brace !== -1) tail = tail.slice(0, brace);
  const returns = tail.trim();
  return { params, returns: returns || undefined, open, close };
}

function locateParamChars(line: string, params: FuncParam[], open: number, close: number): number[] {
  if (open < 0 || close < 0) return params.map(() => -1);
  const segment = line.slice(open + 1, close);
  const chars: number[] = [];
  let search = 0;
  for (const p of params) {
    const re = new RegExp(`\\b${p.name}\\b`);
    const m = re.exec(segment.slice(search));
    if (!m) { chars.push(-1); continue; }
    const idx = search + m.index;
    chars.push(open + 1 + idx);
    search = idx + p.name.length;
  }
  return chars;
}

/**
 * Spans of `text` separated by `;`. A `;` inside a string, character literal,
 * parentheses, or brackets does not separate; neither does one inside braces
 * when `splitInsideBraces` is false. Scanning stops at a `//` comment.
 */
function statementSpans(text: string, splitInsideBraces: boolean): { start: number; end: number }[] {
  const spans: { start: number; end: number }[] = [];
  let start = 0;
  let quote: string | null = null;
  let grouping = 0;
  let braces = 0;
  let end = text.length;

  for (let k = 0; k < text.length; k++) {
    const c = text[k];
    if (quote) {
      if (c === '\\') k++;
      else if (c === quote) quote = null;
      continue;
    }
    if (c === '/' && text[k + 1] === '/') { end = k; break; }
    if (c === '"' || c === "'") quote = c;
    else if (c === '(' || c === '[') grouping++;
    else if (c === ')' || c === ']') grouping--;
    else if (c === '{') braces++;
    else if (c === '}') braces--;
    else if (c === ';' && grouping <= 0 && (splitInsideBraces || braces <= 0)) {
      spans.push({ start, end: k });
      start = k + 1;
    }
  }
  spans.push({ start, end });
  return spans;
}

/** Split body lines on `;` so `x i64; y i64` yields two entries. */
function splitOnSemicolons(lines: string[]): string[] {
  return lines.flatMap(line =>
    statementSpans(line, false).map(span => line.slice(span.start, span.end)),
  );
}

/**
 * The statements on one physical line, each padded with leading spaces so its
 * columns match the original line. Ordinary lines come back unchanged. A
 * struct or enum declared entirely on one line stays whole, and the body of a
 * one-line function is split from its signature.
 */
function lineSegments(line: string): string[] {
  const opens = (line.match(/\{/g) || []).length;
  const closes = (line.match(/\}/g) || []).length;
  if ((STRUCT_PATTERN.test(line) || ENUM_PATTERN.test(line)) && opens === closes) return [line];

  const segments = statementSpans(line, true).map(span => ' '.repeat(span.start) + line.slice(span.start, span.end));
  if (!FUNC_PATTERN.test(segments[0])) return segments;

  const signatureClose = segments[0].indexOf(')');
  const bodyOpen = signatureClose === -1 ? -1 : segments[0].indexOf('{', signatureClose);
  if (bodyOpen === -1 || !segments[0].slice(bodyOpen + 1).trim()) return segments;

  const body = ' '.repeat(bodyOpen + 1) + segments[0].slice(bodyOpen + 1);
  return [segments[0].slice(0, bodyOpen + 1), body, ...segments.slice(1)];
}

/**
 * Scan a multi-line block body (between the opening `{` and matching `}`)
 * starting at lineIndex + 1 in lines[]. Returns { members, endLine }.
 */
function scanBlock(
  lines: string[],
  startLine: number,
): { content: string[]; endLine: number } {
  // A body that opens and closes on the declaration line itself:
  // `const Point struct { x i64; y i64 }`.
  const declaration = lines[startLine];
  const open = declaration.indexOf('{');
  if (open !== -1) {
    let nesting = 0;
    for (let k = open; k < declaration.length; k++) {
      if (declaration[k] === '{') nesting++;
      else if (declaration[k] === '}' && --nesting === 0) {
        return { content: [declaration.slice(open + 1, k)], endLine: startLine };
      }
    }
  }

  const content: string[] = [];
  let depth = 1;
  let i = startLine + 1;

  while (i < lines.length && depth > 0) {
    const l = lines[i];
    if (l.includes('{')) depth++;
    if (l.includes('}')) depth--;
    if (depth > 0) content.push(l);
    i++;
  }
  return { content, endLine: i - 1 };
}

function scanEnumMembers(body: string[]): EnumMember[] {
  const members: EnumMember[] = [];
  let autoInt = 0;
  for (const line of splitOnSemicolons(body)) {
    const trimmed = line.trim().replace(/,\s*$/, '').replace(/\/\/.*$/, '').trim();
    if (!trimmed || trimmed.startsWith('//')) continue;

    // Tagged variant with a payload: VARIANT(T) or VARIANT(T, U)
    const tagged = trimmed.match(/^([A-Za-z_][A-Za-z0-9_]*)\s*\(([^)]*)\)/);
    if (tagged) {
      const payload = tagged[2].split(',').map(t => t.trim()).filter(Boolean);
      members.push({ name: tagged[1], value: autoInt, payload });
      autoInt++;
      continue;
    }

    // String value: VARIANT = "..."
    const withString = trimmed.match(/^([A-Z_][A-Za-z0-9_]*)\s*=\s*"([^"]*)"/);
    if (withString) {
      members.push({ name: withString[1], value: `"${withString[2]}"` });
      continue; // string enums don't auto-increment
    }

    // Integer value: VARIANT = 42
    const withInt = trimmed.match(/^([A-Z_][A-Za-z0-9_]*)\s*=\s*(-?\d+)/);
    if (withInt) {
      autoInt = parseInt(withInt[2], 10);
      members.push({ name: withInt[1], value: autoInt });
      autoInt++;
      continue;
    }

    // Plain variant (auto-increment)
    const plain = trimmed.match(/^([A-Z_][A-Za-z0-9_]*)/);
    if (plain) {
      members.push({ name: plain[1], value: autoInt });
      autoInt++;
    }
  }
  return members;
}

function scanStructFunctions(body: string[], firstLine: number): GraySymbol[] {
  const functions: GraySymbol[] = [];
  // Depth relative to the struct body, so nested bodies are skipped.
  let depth = 0;
  body.forEach((line, offset) => {
    const m = depth === 0 ? FUNC_PATTERN.exec(line) : null;
    if (m) {
      const declaration = line.trim().replace(/\/\/.*$/, '').trim().replace(/\s*\{.*$/, '');
      const sig = parseSignature(line);
      functions.push({
        name: m[1],
        kind: 'function',
        line: firstLine + offset,
        char: line.indexOf(m[1]),
        declaration,
        params: sig.params,
        returns: sig.returns,
      });
    }
    depth += (line.match(/\{/g) || []).length - (line.match(/\}/g) || []).length;
    if (depth < 0) depth = 0;
  });
  return functions;
}

function scanStructFields(body: string[]): StructField[] {
  const fields: StructField[] = [];
  // Depth relative to the struct body, so nested struct-function bodies are skipped.
  let depth = 0;

  for (const line of splitOnSemicolons(body)) {
    const trimmed = line.trim().replace(/\/\/.*$/, '').trim();
    const opens  = (line.match(/\{/g) || []).length;
    const closes = (line.match(/\}/g) || []).length;

    if (depth === 0 && trimmed && !trimmed.startsWith('#')) {
      // Split off a default value at the first `=` that is not part of `==`.
      let decl = trimmed;
      let def: string | undefined;
      const eq = trimmed.search(/=(?!=)/);
      if (eq !== -1) {
        decl = trimmed.slice(0, eq).trim();
        def  = trimmed.slice(eq + 1).trim().replace(/,$/, '').trim() || undefined;
      }

      // `name` or `name, name, ...` followed by the shared type.
      const m = decl.match(
        /^((?:[A-Za-z][A-Za-z0-9_]*\s*,\s*)*)([A-Za-z][A-Za-z0-9_]*)\s+([\[\^]?[A-Za-z][A-Za-z0-9_\[\]:,\s\^]*)$/,
      );
      if (m) {
        const names = (m[1] + m[2]).split(',').map(n => n.trim()).filter(Boolean);
        const type  = m[3].trim();
        for (const name of names) {
          fields.push(def === undefined ? { name, type } : { name, type, default: def });
        }
      }
    }

    depth += opens - closes;
    if (depth < 0) depth = 0;
  }
  return fields;
}

/**
 * Blank out the contents of raw string literals, preserving every offset so
 * line and column positions stay valid.
 *
 * Raw strings are backtick-delimited and may span lines, so their contents
 * would otherwise be scanned as declarations. Comments, regular strings, and
 * character literals are stepped over so a backtick inside one cannot open a
 * spurious raw string.
 */
function maskRawStrings(text: string): string {
  const out = text.split('');
  let i = 0;

  while (i < text.length) {
    const c = text[i];

    if (c === '/' && text[i + 1] === '/') {
      while (i < text.length && text[i] !== '\n') i++;
    } else if (c === '/' && text[i + 1] === '*') {
      i += 2;
      while (i < text.length && !(text[i] === '*' && text[i + 1] === '/')) i++;
      i += 2;
    } else if (c === '"' || c === "'") {
      i++;
      while (i < text.length && text[i] !== c && text[i] !== '\n') {
        if (text[i] === '\\') i++;
        i++;
      }
      i++;
    } else if (c === '`') {
      i++;
      while (i < text.length && text[i] !== '`') {
        if (text[i] !== '\n') out[i] = ' ';
        i++;
      }
      i++;
    } else {
      i++;
    }
  }

  return out.join('');
}

/**
 * Scan document text and extract all declared symbols.
 */
export function scanSymbols(text: string): GraySymbol[] {
  const symbols: GraySymbol[] = [];
  // Match against masked text so raw string contents are never scanned;
  // offsets are preserved, so positions remain valid.
  const lines = maskRawStrings(text).split('\n');
  const sourceLines = text.split('\n');
  // Tagged-enum pattern bindings, resolved to payload types after the scan.
  const bindings: { sym: GraySymbol; enumName?: string; variant: string; index: number }[] = [];

  // Line indices that sit directly in a struct/enum body (field region, not a
  // nested struct-function body). `name type` there is a field, not a
  // keyword-less variable declaration, so BARE_VAR_PATTERN must skip them.
  const fieldRegion = new Set<number>();
  {
    let rel = -1; // -1 = not in a struct/enum block; >=0 = brace depth within it
    for (let j = 0; j < lines.length; j++) {
      const l = lines[j];
      if (rel < 0) {
        if (STRUCT_PATTERN.test(l) || ENUM_PATTERN.test(l)) {
          rel = (l.match(/\{/g) || []).length - (l.match(/\}/g) || []).length;
          if (rel <= 0) rel = -1;
        }
        continue;
      }
      if (rel === 1 && !/^\s*(?:private\s+)?(?:unsafe\s+)?(?:do|fn|func)\b/.test(l)) fieldRegion.add(j);
      rel += (l.match(/\{/g) || []).length - (l.match(/\}/g) || []).length;
      if (rel <= 0) rel = -1;
    }
  }

  let i = 0;

  while (i < lines.length) {
    for (const line of lineSegments(lines[i])) {
      let m: RegExpMatchArray | null;

      if ((m = STRUCT_PATTERN.exec(line))) {
        const name = m[1];
        const { content, endLine } = scanBlock(lines, i);
        const fields = scanStructFields(content);
        symbols.push({
          name,
          kind: 'struct',
          line: i,
          char: line.indexOf(name),
          declaration: sourceLines[i].trim(),
          structFields: fields,
          structFunctions: scanStructFunctions(content, endLine === i ? i : i + 1),
        });
      } else if ((m = ENUM_PATTERN.exec(line))) {
        const name = m[1];
        const { content } = scanBlock(lines, i);
        const members = scanEnumMembers(content);
        symbols.push({
          name,
          kind: 'enum',
          line: i,
          char: line.indexOf(name),
          declaration: sourceLines[i].trim(),
          enumMembers: members,
        });
      } else if ((m = IS_PATTERN.exec(line))) {
        const [, enumName, variant, rawBindings] = m;
        let searchFrom = line.indexOf('(', m.index);
        rawBindings.split(',').forEach((raw, index) => {
          const name = raw.trim();
          searchFrom = line.indexOf(name, searchFrom);
          if (!name || name === '_' || !/^[A-Za-z][A-Za-z0-9_]*$/.test(name)) return;
          const sym: GraySymbol = {
            name,
            kind: 'variable',
            line: i,
            char: searchFrom,
            declaration: sourceLines[i].trim(),
          };
          symbols.push(sym);
          bindings.push({ sym, enumName, variant, index });
        });
      } else if ((m = ALIAS_PATTERN.exec(line))) {
        symbols.push({
          name: m[1],
          kind: 'alias',
          line: i,
          char: line.indexOf(m[1]),
          declaration: sourceLines[i].trim(),
          type: m[2].replace(/\/\/.*$/, '').trim(),
        });
      } else if ((m = FUNC_PATTERN.exec(line))) {
        const sig = parseSignature(line);
        const funcName = m[1];
        // Compute function body/scope end line
        let scopeEnd = i;
        {
          const ml = maskRawStrings(text).split('\n');
          let depth = 0;
          let opened = false;
          for (let li = i; li < ml.length; li++) {
            for (const c of ml[li]) {
              if (c === '{') { depth++; opened = true; }
              else if (c === '}') { depth--; if (opened && depth === 0) { scopeEnd = li; li = ml.length; break; } }
            }
          }
        }
        symbols.push({
          name: funcName,
          kind: 'function',
          line: i,
          char: line.indexOf(funcName),
          declaration: sourceLines[i].trim(),
          params: sig.params,
          returns: sig.returns,
          scopeEndLine: scopeEnd,
        });
        const paramChars = locateParamChars(line, sig.params, sig.open, sig.close);
        sig.params.forEach((p, idx) => {
          const ch = paramChars[idx] ?? -1;
          if (ch < 0) return;
          symbols.push({
            name: p.name,
            kind: 'parameter',
            line: i,
            char: ch,
            declaration: sourceLines[i].trim(),
            type: p.type,
            container: funcName,
            scopeEndLine: scopeEnd,
          });
        });
      } else if ((m = MUT_PATTERN.exec(line)) || (m = CONST_VAR_PATTERN.exec(line))) {
        const kind = /^\s*(?:private\s+)?mut\b/.test(line) ? 'variable' : 'constant';
        const declared = declaredNames(line.slice(m[0].length));
        let searchFrom = m[0].length;
        for (const entry of declared) {
          const ch = line.indexOf(entry.name, searchFrom);
          if (ch >= 0) searchFrom = ch + entry.name.length;
          symbols.push({
            name: entry.name,
            kind,
            line: i,
            char: ch >= 0 ? ch : line.indexOf(entry.name),
            declaration: sourceLines[i].trim(),
            type: entry.type ?? (declared.length === 1 ? extractType(line) : undefined),
          });
        }
      } else if (!fieldRegion.has(i) && (m = BARE_VAR_PATTERN.exec(line))) {
        const headNames = m[1].split(',').map(s => s.trim()).filter(Boolean);
        if (!NON_DECL_HEADS.has(headNames[0])) {
          const declared = declaredNames(line.replace(/^\s*(?:private\s+)?/, ''));
          if (declared.length > 0) {
            let searchFrom = 0;
            for (const entry of declared) {
              const ch = line.indexOf(entry.name, searchFrom);
              if (ch >= 0) searchFrom = ch + entry.name.length;
              symbols.push({
                name: entry.name,
                kind: 'variable',
                line: i,
                char: ch >= 0 ? ch : line.indexOf(entry.name),
                declaration: sourceLines[i].trim(),
                type: entry.type,
              });
            }
          }
        }
      }
    }

    i++;
  }

  // Resolve destructured payload types now that every enum has been scanned.
  for (const b of bindings) {
    const enums = symbols.filter(
      sym => sym.kind === 'enum' && (b.enumName === undefined || sym.name === b.enumName),
    );
    for (const e of enums) {
      const member = e.enumMembers?.find(mem => mem.name === b.variant);
      if (member?.payload && member.payload[b.index]) {
        b.sym.type = member.payload[b.index];
        break;
      }
    }
  }

  // Assign function container/scope to locals declared inside function bodies.
  const functionScopes = symbols
    .filter(s => s.kind === 'function' && typeof s.scopeEndLine === 'number')
    .map(s => ({ name: s.name, start: s.line, end: s.scopeEndLine as number }))
    .sort((a, b) => (a.end - a.start) - (b.end - b.start));

  for (const sym of symbols) {
    if (sym.kind === 'function' || sym.kind === 'parameter') continue;
    if (sym.container && typeof sym.scopeEndLine === 'number') continue;
    for (const fn of functionScopes) {
      if (sym.line > fn.start && sym.line <= fn.end) {
        sym.container = sym.container ?? fn.name;
        if (typeof sym.scopeEndLine !== 'number') sym.scopeEndLine = fn.end;
        break;
      }
    }
  }

  return symbols;
}

/**
 * If the cursor is on the variant of an implicit enum selector (`.NORTH`),
 * return the variant name. Returns null when the dot is a member access on a
 * value or module (`Direction.NORTH`, `strings.to_upper`).
 */
export function implicitVariantAt(text: string, position: Position): string | null {
  const lines = text.split('\n');
  if (position.line >= lines.length) return null;
  const line = lines[position.line];
  const ch = position.character;

  let start = ch;
  let end = ch;
  while (start > 0 && /[A-Za-z0-9_]/.test(line[start - 1])) start--;
  while (end < line.length && /[A-Za-z0-9_]/.test(line[end])) end++;
  if (start === end) return null;
  if (start === 0 || line[start - 1] !== '.') return null;
  // A preceding identifier or `)`/`]` makes this a member access, not a selector.
  if (start >= 2 && /[A-Za-z0-9_)\]]/.test(line[start - 2])) return null;

  return line.slice(start, end);
}

/**
 * If the cursor is on an attribute name, return the attribute key including the
 * hash (e.g. `#discard`). Handles both the stacked form (`#discard`) and the
 * single-line container form (`#[doc("x"), json]`). Returns null otherwise.
 */
export function attributeAt(text: string, position: Position): string | null {
  const lines = text.split('\n');
  if (position.line >= lines.length) return null;
  const line = lines[position.line];
  const ch = position.character;

  let start = ch;
  let end = ch;
  while (start > 0 && /[A-Za-z0-9_]/.test(line[start - 1])) start--;
  while (end < line.length && /[A-Za-z0-9_]/.test(line[end])) end++;
  if (start === end) return null;

  // Stacked form: name immediately preceded by `#`.
  if (line[start - 1] === '#') return '#' + line.slice(start, end);

  // Container form: `#[a, b, c]` — the name sits inside a `#[ ... ]` group,
  // reachable by scanning left past identifiers, commas, whitespace, and
  // balanced `(...)` argument groups until a `[` preceded by `#`.
  let i = start - 1;
  let depth = 0;
  while (i >= 0) {
    const c = line[i];
    if (c === ')') depth++;
    else if (c === '(') { if (depth === 0) return null; depth--; }
    else if (depth === 0) {
      if (c === '[') return line[i - 1] === '#' ? '#' + line.slice(start, end) : null;
      if (!/[A-Za-z0-9_,\s".]/.test(c)) return null;
    }
    i--;
  }
  return null;
}

/**
 * Find the word at the given position in text.
 */
export function wordAt(text: string, position: Position): string {
  const lines = text.split('\n');
  if (position.line >= lines.length) return '';
  const line = lines[position.line];
  const ch = position.character;

  let start = ch;
  let end = ch;
  while (start > 0 && /[A-Za-z0-9_]/.test(line[start - 1])) start--;
  while (end < line.length && /[A-Za-z0-9_]/.test(line[end])) end++;

  return line.slice(start, end);
}

/**
 * True when the word under the cursor is used as a module: `name.member`, or
 * anywhere on an `import` line. A word after a `.` is a member, not a module.
 */
export function isModuleReference(text: string, position: Position): boolean {
  const line = text.split('\n')[position.line] ?? '';
  let start = position.character;
  let end = position.character;
  while (start > 0 && /[A-Za-z0-9_]/.test(line[start - 1])) start--;
  while (end < line.length && /[A-Za-z0-9_]/.test(line[end])) end++;
  if (start > 0 && line[start - 1] === '.') return false;
  return line[end] === '.' || /^\s*import\b/.test(line);
}

/**
 * If the cursor is on `field` in `a.b.field`, return the identifiers before it
 * (`['a', 'b']`) and the field name. Null when the word has no `ident.` before it.
 */
export function fieldAccessAt(
  text: string,
  position: Position,
): { chain: string[]; field: string } | null {
  const line = text.split('\n')[position.line];
  if (line === undefined) return null;
  const isWord = (c: string | undefined) => c !== undefined && /[A-Za-z0-9_]/.test(c);

  let start = position.character;
  let end = position.character;
  while (isWord(line[start - 1])) start--;
  while (isWord(line[end])) end++;
  if (start === end) return null;

  const chain: string[] = [];
  let cursor = start;
  while (line[cursor - 1] === '.') {
    let wordStart = cursor - 1;
    while (isWord(line[wordStart - 1])) wordStart--;
    const word = line.slice(wordStart, cursor - 1);
    if (!word) break;
    chain.unshift(word);
    cursor = wordStart;
  }
  return chain.length > 0 ? { chain, field: line.slice(start, end) } : null;
}

/**
 * If the cursor is on `fn` in `Type.fn(...)` or `module.Type.fn(...)`, return
 * the parts. Returns null when the word is not preceded by a `Type.` qualifier.
 */
export function structFunctionAt(
  text: string,
  position: Position,
): { module?: string; type: string; fn: string } | null {
  const line = text.split('\n')[position.line];
  if (line === undefined) return null;
  const isWord = (c: string | undefined) => c !== undefined && /[A-Za-z0-9_]/.test(c);

  let start = position.character;
  let end = position.character;
  while (isWord(line[start - 1])) start--;
  while (isWord(line[end])) end++;
  if (start === end || line[start - 1] !== '.') return null;

  let typeStart = start - 1;
  while (isWord(line[typeStart - 1])) typeStart--;
  const type = line.slice(typeStart, start - 1);
  if (!type) return null;

  let module: string | undefined;
  if (line[typeStart - 1] === '.') {
    let moduleStart = typeStart - 1;
    while (isWord(line[moduleStart - 1])) moduleStart--;
    module = line.slice(moduleStart, typeStart - 1) || undefined;
  }
  return { module, type, fn: line.slice(start, end) };
}

/**
 * If the cursor is on `fn` in `module.fn(...)`, return { module, fn }.
 * Returns null if there is no qualifying module prefix.
 */
export function moduleWordAt(
  text: string,
  position: Position,
): { module: string; fn: string } | null {
  const lines = text.split('\n');
  if (position.line >= lines.length) return null;
  const line = lines[position.line];
  const ch = position.character;

  // Find word boundaries at cursor
  let end = ch;
  let start = ch;
  while (end < line.length && /[A-Za-z0-9_]/.test(line[end])) end++;
  while (start > 0 && /[A-Za-z0-9_]/.test(line[start - 1])) start--;

  const fn = line.slice(start, end);
  if (!fn) return null;

  // Check if immediately preceded by '.'
  if (start > 0 && line[start - 1] === '.') {
    let modEnd = start - 1;
    let modStart = modEnd;
    while (modStart > 0 && /[A-Za-z0-9_]/.test(line[modStart - 1])) modStart--;
    const mod = line.slice(modStart, modEnd);
    if (mod) return { module: mod, fn };
  }

  return null;
}

/**
 * If the cursor is on a type token that is part of a composite type —
 * an array `[T]`, nested array `[[T]]`, fixed-size array `[T, N]`, or
 * map `map[K:V]` — return the full composite type string.
 * Returns null when the cursor is on a plain identifier outside brackets.
 *
 * Examples:
 *   cursor on `u8`    in `mut x [u8] = {}`         → "[u8]"
 *   cursor on `i64`   in `mut m [[i64]] = {}`       → "[[i64]]"
 *   cursor on `i64`   in `const a [i64, 5] = {}`    → "[i64, 5]"
 *   cursor on `string` in `mut m map[string:i64]`   → "map[string:i64]"
 *   cursor on `i64`   in `mut m map[string:i64]`    → "map[string:i64]"
 */


export function wildcardAt(text: string, position: Position): string | null {
  const lines = text.split('\n');
  if (position.line >= lines.length) return null;
  const line = lines[position.line];
  const ch = position.character;

  // The cursor may sit on either side of the character it refers to.
  for (const i of [ch, ch - 1]) {
    if (i < 0 || i >= line.length || line[i] !== '?') continue;
    if (line[i - 1] === '<' && line[i + 1] === '>') return '<?>';
    return '?';
  }
  return null;
}
export function compositeTypeAt(text: string, position: Position): string | null {
  const lines = text.split('\n');
  if (position.line >= lines.length) return null;
  const line = lines[position.line];
  const ch = position.character;

  // Word boundaries at cursor
  let wStart = ch, wEnd = ch;
  while (wStart > 0 && /[A-Za-z0-9_]/.test(line[wStart - 1])) wStart--;
  while (wEnd < line.length && /[A-Za-z0-9_]/.test(line[wEnd])) wEnd++;
  if (wStart === wEnd) return null;

  // Helper: from an opening '[' position, find the matching ']' and return the
  // full slice including both brackets.
  function matchedBracket(openPos: number): string | null {
    let depth = 0, i = openPos;
    while (i < line.length) {
      if (line[i] === '[') depth++;
      else if (line[i] === ']') { depth--; if (depth === 0) return line.slice(openPos, i + 1); }
      i++;
    }
    return null;
  }

  // Case 1: cursor is immediately to the right of '[', e.g. [u8], [[i64]], [i64, 5]
  if (wStart > 0 && line[wStart - 1] === '[') {
    // Find the outermost '[' (handles [[i64]] where wStart-1 is inner '[')
    let outerLeft = wStart - 1;
    while (outerLeft > 0 && line[outerLeft - 1] === '[') outerLeft--;

    // If preceded by 'map', the type starts at 'map'
    const typeStart = (outerLeft >= 3 && line.slice(outerLeft - 3, outerLeft) === 'map')
      ? outerLeft - 3
      : outerLeft;

    const bracket = matchedBracket(outerLeft);
    if (bracket) return line.slice(typeStart, outerLeft) + bracket;
  }

  // Case 2: cursor is on the value side of map[K:V] (e.g. on 'i64' in map[string:i64])
  const prefix = line.slice(0, wStart);
  const mapIdx = prefix.lastIndexOf('map[');
  if (mapIdx !== -1) {
    // Verify no unmatched ']' between 'map[' and cursor (would mean we've left the map type)
    const between = prefix.slice(mapIdx + 4);
    const opens  = (between.match(/\[/g) || []).length;
    const closes = (between.match(/\]/g) || []).length;
    if (opens === closes) {
      const bracket = matchedBracket(mapIdx + 3); // '[' is at mapIdx+3
      if (bracket) return 'map' + bracket;
    }
  }

  return null;
}

function symbolContains(sym: GraySymbol, position: Position): boolean {
  if (sym.scopeEndLine === undefined) return true;
  if (position.line < sym.line) return false;
  if (position.line > sym.scopeEndLine) return false;
  return true;
}

/**
 * Resolve the best matching symbol for `word` at `position`.
 * Prefers the innermost in-scope declaration (e.g. parameters/locals over globals).
 */
export function resolveSymbolAt(word: string, symbols: GraySymbol[], position: Position): GraySymbol | undefined {
  const candidates = symbols.filter(s => s.name === word);
  if (candidates.length === 0) return undefined;

  // Exact declaration site match (cursor on the symbol name itself)
  const exact = candidates.find(
    sym =>
      sym.line === position.line &&
      position.character >= sym.char &&
      position.character <= sym.char + sym.name.length,
  );
  if (exact) return exact;

  // Prefer symbols whose scope contains the position (locals/params), choosing the latest declaration <= position.
  let best: GraySymbol | undefined;
  for (const sym of candidates) {
    if (sym.scopeEndLine !== undefined && !symbolContains(sym, position)) continue;
    if (sym.line > position.line) continue;
    if (!best) { best = sym; continue; }
    const bestScoped = best.scopeEndLine !== undefined;
    const symScoped = sym.scopeEndLine !== undefined;
    if (symScoped !== bestScoped) { if (symScoped) best = sym; continue; }
    if (sym.line > best.line || (sym.line === best.line && sym.char >= best.char)) best = sym;
  }
  return best ?? candidates[0];
}

/**
 * Given a word and a set of symbols, find the best declaration location.
 */
export function findDeclaration(
  word: string,
  symbols: GraySymbol[],
  uri: string,
  position?: Position,
): Location | null {
  const sym = position ? resolveSymbolAt(word, symbols, position) : symbols.find(s => s.name === word);
  if (!sym) return null;
  return {
    uri,
    range: {
      start: { line: sym.line, character: sym.char },
      end:   { line: sym.line, character: sym.char + sym.name.length },
    },
  };
}
