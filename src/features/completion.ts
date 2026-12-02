import {
  CompletionItem,
  CompletionItemKind,
  CompletionParams,
  TextDocuments,
} from 'vscode-languageserver/node';
import { TextDocument } from 'vscode-languageserver-textdocument';
import {
  KEYWORDS, TYPES, BUILTINS, STDLIB_MODULES, ATTRIBUTES, DOCS, MODULE_FUNCTION_DOCS,
} from '../utils/gray-data';
import { GraySymbol, resolveSymbolAt, scanSymbols } from '../utils/symbols';
import { importedSymbols } from '../utils/imports';
import { usedModulesAt } from '../utils/using';
import { fileScopeSymbols } from '../utils/scope';

// Pre-built static completion lists (created once)
const KEYWORD_ITEMS: CompletionItem[] = KEYWORDS.map(k => ({
  label: k,
  kind: CompletionItemKind.Keyword,
  detail: 'keyword',
  documentation: DOCS[k],
}));

const TYPE_ITEMS: CompletionItem[] = TYPES.map(t => ({
  label: t,
  kind: CompletionItemKind.TypeParameter,
  detail: 'type',
  documentation: DOCS[t],
}));

const BUILTIN_ITEMS: CompletionItem[] = BUILTINS.map(b => ({
  label: b,
  kind: CompletionItemKind.Function,
  detail: 'builtin',
  documentation: DOCS[b],
}));

const ATTRIBUTE_ITEMS: CompletionItem[] = ATTRIBUTES.map(a => ({
  label: `#${a}`,
  kind: CompletionItemKind.Property,
  detail: 'attribute',
  documentation: DOCS[`#${a}`],
  filterText: a,
  insertText: a,
}));

const MODULE_ITEMS: CompletionItem[] = STDLIB_MODULES.map(m => ({
  label: m,
  kind: CompletionItemKind.Module,
  detail: 'stdlib module',
  documentation: DOCS[m],
  insertText: m,
}));

// Members of each stdlib module (functions, constants, types), keyed by module name.
const MODULE_MEMBER_ITEMS = new Map<string, CompletionItem[]>();
for (const [key, doc] of Object.entries(MODULE_FUNCTION_DOCS)) {
  const dot = key.indexOf('.');
  const module = key.slice(0, dot);
  const name = key.slice(dot + 1);
  const heading = doc.slice(0, doc.indexOf('—'));
  const kind = heading.includes('(')
    ? CompletionItemKind.Function
    : heading.includes('=')
      ? CompletionItemKind.Constant
      : CompletionItemKind.Struct;
  const items = MODULE_MEMBER_ITEMS.get(module) ?? [];
  items.push({ label: name, kind, detail: key, documentation: doc });
  MODULE_MEMBER_ITEMS.set(module, items);
}

const STATIC_ITEMS: CompletionItem[] = [
  ...KEYWORD_ITEMS,
  ...TYPE_ITEMS,
  ...BUILTIN_ITEMS,
];

function enclosingCall(prefix: string): string | null {
  let depth = 0;
  for (let i = prefix.length - 1; i >= 0; i--) {
    const c = prefix[i];
    if (c === ')') depth++;
    else if (c === '(') {
      if (depth === 0) {
        const m = prefix.slice(0, i).match(/([A-Za-z][A-Za-z0-9_]*)\s*$/);
        return m ? m[1] : null;
      }
      depth--;
    }
  }
  return null;
}

function getLinePrefix(doc: TextDocument, params: CompletionParams): string {
  const lines = doc.getText().split('\n');
  const line = lines[params.position.line] ?? '';
  return line.slice(0, params.position.character);
}

function symbolItem(sym: GraySymbol): CompletionItem {
  return {
    label: sym.name,
    kind: sym.kind === 'function'
      ? CompletionItemKind.Function
      : sym.kind === 'struct'
        ? CompletionItemKind.Struct
        : sym.kind === 'enum'
          ? CompletionItemKind.Enum
          : sym.kind === 'alias'
            ? CompletionItemKind.TypeParameter
            : sym.kind === 'constant'
              ? CompletionItemKind.Constant
              : CompletionItemKind.Variable,
    detail: `${sym.kind} — ${sym.declaration}`,
  };
}

function typeMemberItems(owner: GraySymbol | undefined): CompletionItem[] {
  if (owner?.kind === 'struct') return (owner.structFunctions ?? []).map(symbolItem);
  if (owner?.kind === 'enum') {
    return (owner.enumMembers ?? []).map(mem => ({
      label: mem.name,
      kind: CompletionItemKind.EnumMember,
      detail: `${owner.name}.${mem.name}`,
    }));
  }
  return [];
}

function importedModules(text: string): Set<string> {
  const set = new Set<string>();
  const re = /^\s*import\s+(?:and\s+use\s+)?(.+)$/gm;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) {
    const modRe = /@([A-Za-z_][A-Za-z0-9_]*)/g;
    let mm: RegExpExecArray | null;
    while ((mm = modRe.exec(m[1])) !== null) set.add(mm[1]);
  }
  return set;
}

function importInsertEdit(text: string, moduleName: string) {
  const lines = text.split('\n');
  let insertLine = 0;
  for (let i = 0; i < lines.length; i++) {
    const t = lines[i].trim();
    if (t === '' || t.startsWith('//')) { insertLine = i + 1; continue; }
    if (/^import\b/.test(t)) { insertLine = i + 1; continue; }
    break;
  }
  return {
    range: { start: { line: insertLine, character: 0 }, end: { line: insertLine, character: 0 } },
    newText: `import @${moduleName}\n`,
  };
}

function withAutoImport(items: CompletionItem[], text: string, moduleName: string): CompletionItem[] {
  if (importedModules(text).has(moduleName)) return items;
  const edit = importInsertEdit(text, moduleName);
  return items.map(it => ({ ...it, additionalTextEdits: [edit], detail: `${it.detail ?? moduleName} (auto-import @${moduleName})` }));
}

function normalizeTypeName(type: string | undefined): string | null {
  if (!type) return null;
  let t = type.trim().replace(/^\^+/, '').trim();
  if (!t || t.startsWith('[') || t.startsWith('map[')) return null;
  const m = t.match(/^([A-Za-z_][A-Za-z0-9_]*)/);
  return m ? m[1] : null;
}

export function provideCompletion(
  params: CompletionParams,
  documents: TextDocuments<TextDocument>,
): CompletionItem[] {
  const doc = documents.get(params.textDocument.uri);
  if (!doc) return [];

  const prefix = getLinePrefix(doc, params);
  const documentText = doc.getText();
  const openText = (fileUri: string) => documents.get(fileUri)?.getText();

  if (/^\s*import\s+(?:and\s+use\s+)?(?:@\w*\s*,\s*)*@\w*$/.test(prefix)) {
    return MODULE_ITEMS;
  }

  if (/#\w*$/.test(prefix)) {
    return ATTRIBUTE_ITEMS;
  }

  // Context: after `module.Type.` or `Type.` → struct functions or enum variants
  const typeMatch = prefix.match(/(?<![A-Za-z0-9_.])(?:([A-Za-z_]\w*)\.)?([A-Za-z_]\w*)\.\w*$/);
  if (typeMatch) {
    const [, moduleName, typeName] = typeMatch;
    const owner = moduleName
      ? importedSymbols(documentText, params.textDocument.uri, moduleName, openText).find(m => m.symbol.name === typeName)?.symbol
      : scanSymbols(documentText).find(sym => sym.name === typeName && (sym.kind === 'struct' || sym.kind === 'enum'));
    const items = typeMemberItems(owner);
    if (items.length > 0) return items;
  }

  // Context: after `module.` for local import or stdlib module
  const localMatch = prefix.match(/(?<![A-Za-z0-9_.])([A-Za-z_]\w*)\.\w*$/);
  if (localMatch) {
    const base = localMatch[1];
    const localMembers = importedSymbols(documentText, params.textDocument.uri, base, openText);
    if (localMembers.length > 0) return localMembers.map(m => symbolItem(m.symbol));

    const stdlibMembers = MODULE_MEMBER_ITEMS.get(base);
    if (stdlibMembers) return withAutoImport(stdlibMembers, documentText, base);

    // Struct field completion on variable instance: `point.`
    const fileSymbols = scanSymbols(documentText);
    const baseSym = resolveSymbolAt(base, fileSymbols, params.position);
    const typeName = normalizeTypeName(baseSym?.type);
    if (typeName) {
      let structSym = fileSymbols.find(s => s.kind === 'struct' && s.name === typeName);
      if (!structSym) {
        const alias = fileSymbols.find(s => s.kind === 'alias' && s.name === typeName);
        const aliased = normalizeTypeName(alias?.type);
        if (aliased) structSym = fileSymbols.find(s => s.kind === 'struct' && s.name === aliased);
      }
      if (structSym?.structFields?.length) {
        return structSym.structFields.map(f => ({
          label: f.name,
          kind: CompletionItemKind.Field,
          detail: `${structSym!.name}.${f.name} ${f.type}${f.default !== undefined ? ` = ${f.default}` : ''}`,
        }));
      }
    }
  }

  const text = documentText;
  const fileSymbols = scanSymbols(text);

  // Context: a bare `.` not preceded by an identifier → implicit enum selector.
  if (/(?:^|[\s({\[,:=!<>+\-*/])\.\w*$/.test(prefix)) {
    const variantItems: CompletionItem[] = [];
    for (const sym of fileSymbols) {
      if (sym.kind !== 'enum' || !sym.enumMembers) continue;
      for (const mem of sym.enumMembers) {
        const payload = mem.payload && mem.payload.length > 0 ? `(${mem.payload.join(', ')})` : '';
        variantItems.push({
          label: mem.name,
          kind: CompletionItemKind.EnumMember,
          detail: `${sym.name}.${mem.name}${payload}`,
          documentation: payload ? undefined : `= ${mem.value}`,
        });
      }
    }
    if (variantItems.length > 0) return variantItems;
  }

  const symbolItems: CompletionItem[] = fileSymbols.map(symbolItem);

  const namedItems: CompletionItem[] = [];
  const call = enclosingCall(prefix);
  if (call) {
    const fn = fileSymbols.find(sym => sym.kind === 'function' && sym.name === call);
    for (const p of fn?.params ?? []) {
      namedItems.push({
        label: `${p.name}:`,
        kind: CompletionItemKind.Field,
        detail: `named argument — ${p.type}${p.default !== undefined ? ` = ${p.default}` : ''}`,
        insertText: `${p.name}: `,
        sortText: `0${p.name}`,
      });
    }
  }

  const declaredHere = new Set(fileScopeSymbols(text).map(sym => sym.name));
  const usedItems = usedModulesAt(text, params.position)
    .flatMap(({ name, isStdlib }) => isStdlib
      ? MODULE_MEMBER_ITEMS.get(name) ?? []
      : importedSymbols(text, params.textDocument.uri, name, openText).map(m => symbolItem(m.symbol)))
    .filter(item => !declaredHere.has(item.label));

  return [...namedItems, ...STATIC_ITEMS, ...symbolItems, ...usedItems];
}
