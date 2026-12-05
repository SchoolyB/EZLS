import {
  Hover,
  HoverParams,
  MarkupKind,
  TextDocuments,
} from 'vscode-languageserver/node';
import { TextDocument } from 'vscode-languageserver-textdocument';
import * as fs from 'fs';
import * as path from 'path';
import { fileURLToPath } from 'url';
import { findStructField } from '../utils/fields';
import { LocalImport, importedSymbols, findImportedMember, findStructFunction, resolveLocalImports } from '../utils/imports';
import { DOCS, MODULE_FUNCTION_DOCS } from '../utils/gray-data';
import {
  attributeAt,
  implicitVariantAt,
  wordAt,
  moduleWordAt,
  structFunctionAt,
  fieldAccessAt,
  isModuleReference,
  compositeTypeAt,
  resolveSymbolAt,
  scanSymbols,
  wildcardAt,
  GraySymbol,
} from '../utils/symbols';
import { findUsedName } from '../utils/using';

// ---------------------------------------------------------------------------
// Composite type rendering  ([T], [[T]], [T,N], map[K:V])
// ---------------------------------------------------------------------------

function renderCompositeType(typeStr: string): string {
  // Map
  if (typeStr.startsWith('map[')) {
    const inner = typeStr.slice(4, -1); // strip 'map[' and trailing ']'
    const colonIdx = inner.indexOf(':');
    if (colonIdx !== -1) {
      const key = inner.slice(0, colonIdx).trim();
      const val = inner.slice(colonIdx + 1).trim();
      return `**Map** \`${typeStr}\`\n\nKey type: \`${key}\`  →  Value type: \`${val}\``;
    }
    return `**Map** \`${typeStr}\``;
  }

  // Fixed-size array: [T, N]
  const fixedMatch = typeStr.match(/^\[([A-Za-z][A-Za-z0-9_]*),\s*(\d+)\]$/);
  if (fixedMatch) {
    return `**Fixed-size array** \`${typeStr}\`\n\nElement type: \`${fixedMatch[1]}\`  Size: ${fixedMatch[2]}`;
  }

  // Dynamic array (possibly nested): [T] or [[T]] etc.
  let inner = typeStr;
  let depth = 0;
  while (inner.startsWith('[') && inner.endsWith(']')) {
    inner = inner.slice(1, -1);
    depth++;
  }
  if (depth === 1) return `**Array** \`${typeStr}\`\n\nElement type: \`${inner}\``;
  return `**${depth}D array** \`${typeStr}\`\n\nElement type: \`${inner}\``;
}

// ---------------------------------------------------------------------------
// User symbol rendering
// ---------------------------------------------------------------------------

function renderEnum(sym: GraySymbol): string {
  const header = `**Enum** \`${sym.name}\`\n\n`;
  if (!sym.enumMembers || sym.enumMembers.length === 0) {
    return header + `\`\`\`gray\n${sym.declaration}\n\`\`\``;
  }
  const tagged = sym.enumMembers.some(m => m.payload && m.payload.length > 0);

  if (tagged) {
    const rows = sym.enumMembers
      .map(m => `| \`${m.name}\` | ${m.payload && m.payload.length > 0 ? `\`${m.payload.join(', ')}\`` : '—'} |`)
      .join('\n');
    return `**Tagged enum** \`${sym.name}\`\n\n| Variant | Payload |\n|---------|---------|\n${rows}`;
  }

  const rows = sym.enumMembers
    .map(m => `| \`${m.name}\` | ${m.value} |`)
    .join('\n');
  return header + `| Variant | Value |\n|---------|-------|\n${rows}`;
}

function renderStruct(sym: GraySymbol): string {
  const header = `**Struct** \`${sym.name}\`\n\n`;
  const functions = sym.structFunctions && sym.structFunctions.length > 0
    ? `\n\n**Functions**\n\n\`\`\`gray\n${sym.structFunctions.map(f => f.declaration).join('\n')}\n\`\`\``
    : '';
  if (!sym.structFields || sym.structFields.length === 0) {
    return header + `\`\`\`gray\n${sym.declaration}\n\`\`\`` + functions;
  }
  const hasDefaults = sym.structFields.some(f => f.default !== undefined);

  if (hasDefaults) {
    const rows = sym.structFields
      .map(f => `| \`${f.name}\` | \`${f.type}\` | ${f.default !== undefined ? `\`${f.default}\`` : '—'} |`)
      .join('\n');
    return header + `| Field | Type | Default |\n|-------|------|---------|\n${rows}` + functions;
  }

  const rows = sym.structFields
    .map(f => `| \`${f.name}\` | \`${f.type}\` |`)
    .join('\n');
  return header + `| Field | Type |\n|-------|------|\n${rows}` + functions;
}

function renderFunction(sym: GraySymbol): string {
  const header = `**Function** \`${sym.name}\`\n\n\`\`\`gray\n${sym.declaration}\n\`\`\``;
  if (!sym.params || sym.params.length === 0) return header;

  const rows = sym.params
    .map(p => `| \`${p.name}\` | \`${p.type}\` | ${p.default !== undefined ? `\`${p.default}\`` : '—'} |`)
    .join('\n');

  // Parameter names double as named-argument labels at the call site.
  const example = sym.params.map(p => `${p.name}: ...`).join(', ');

  return `${header}\n\n| Parameter | Type | Default |\n|-----------|------|---------|\n${rows}\n\nCallable with named arguments:\n\n\`\`\`gray\n${sym.name}(${example})\n\`\`\``;
}

function renderVariable(sym: GraySymbol): string {
  const kindLabel =
    sym.kind === 'constant' ? 'Constant' :
    sym.kind === 'parameter' ? 'Parameter' :
    'Variable';
  const typeInfo  = sym.type ? ` \`${sym.type}\`` : '';
  const container = sym.container ? ` in \`${sym.container}\`` : '';
  return `**${kindLabel}**${typeInfo} \`${sym.name}\`${container}\n\n\`\`\`gray\n${sym.declaration}\n\`\`\``;
}

function renderModule(
  name: string,
  mod: LocalImport,
  docUri: string,
  text: string,
  openText: (fileUri: string) => string | undefined,
): string {
  const relative = path.relative(path.dirname(fileURLToPath(docUri)), mod.target);
  const shown = relative.startsWith('.') ? relative : `./${relative}`;
  const bytes = mod.files.reduce((total, fileUri) => total + fs.statSync(fileURLToPath(fileUri)).size, 0);
  const size = `${bytes.toLocaleString('en-US')} bytes`;
  const kind = mod.isDirectory
    ? `directory, ${mod.files.length} file${mod.files.length === 1 ? '' : 's'}, ${size}`
    : `file, ${size}`;
  let value = `**Module** \`${name}\`\n\n\`${shown}\` (${kind})`;
  if (name !== mod.realName) value += `\n\nAliased from \`${mod.realName}\``;

  const rows = importedSymbols(text, docUri, name, openText).map(({ symbol }) => {
    const detail = symbol.kind === 'struct' || symbol.kind === 'enum' ? symbol.name : symbol.declaration.replace(/\s*\{$/, '');
    return `| ${symbol.kind} | \`${detail.replace(/\|/g, '\\|')}\` |`;
  });
  if (rows.length > 0) value += `\n\n| Kind | Declaration |\n|------|-------------|\n${rows.join('\n')}`;
  return value;
}

function renderSymbol(sym: GraySymbol): string {
  switch (sym.kind) {
    case 'enum':     return renderEnum(sym);
    case 'struct':   return renderStruct(sym);
    case 'function': return renderFunction(sym);
    case 'alias':    return `**Type alias** \`${sym.name}\` → \`${sym.type ?? '?'}\`\n\n\`\`\`gray\n${sym.declaration}\n\`\`\``;
    default:         return renderVariable(sym);
  }
}

// ---------------------------------------------------------------------------
// Main hover handler
// ---------------------------------------------------------------------------

export function provideHover(
  params: HoverParams,
  documents: TextDocuments<TextDocument>,
): Hover | null {
  try {
    const doc = documents.get(params.textDocument.uri);
    if (!doc) return null;

    const text = doc.getText();

    // 1. Composite type: [T], [[T]], [T,N], map[K:V]
    const composite = compositeTypeAt(text, params.position);
    if (composite) {
      return {
        contents: { kind: MarkupKind.Markdown, value: renderCompositeType(composite) },
      };
    }

    // 2. Wildcard type `?` / type parameter `<?>`
    const wildcard = wildcardAt(text, params.position);
    if (wildcard && DOCS[wildcard]) {
      return {
        contents: { kind: MarkupKind.Markdown, value: DOCS[wildcard] },
      };
    }

    // 3. Attribute: #doc, #json, #flags, #strict, #discard
    const attr = attributeAt(text, params.position);
    if (attr && DOCS[attr]) {
      return {
        contents: { kind: MarkupKind.Markdown, value: DOCS[attr] },
      };
    }

    // 3b. Struct function: `Dice.create`, `types.Dice.create`
    const structFn = structFunctionAt(text, params.position);
    if (structFn) {
      const found = findStructFunction(
        text,
        params.textDocument.uri,
        structFn,
        fileUri => documents.get(fileUri)?.getText(),
      );
      if (found) {
        const qualified = { ...found.symbol, name: `${structFn.type}.${found.symbol.name}` };
        return { contents: { kind: MarkupKind.Markdown, value: renderFunction(qualified) } };
      }
    }

    // 4. Module function: arrays.append, math.sqrt, etc.
    const modWord = moduleWordAt(text, params.position);
    if (modWord) {
      const key = `${modWord.module}.${modWord.fn}`;
      if (MODULE_FUNCTION_DOCS[key]) {
        return {
          contents: { kind: MarkupKind.Markdown, value: MODULE_FUNCTION_DOCS[key] },
        };
      }
      // User module: `types.GameState` resolves through the file's local imports.
      const member = findImportedMember(
        text,
        params.textDocument.uri,
        modWord.module,
        modWord.fn,
        fileUri => documents.get(fileUri)?.getText(),
      );
      if (member) {
        return { contents: { kind: MarkupKind.Markdown, value: renderSymbol(member.symbol) } };
      }
      // C interop: any `extern.` member resolves to the imported C header.
      if (modWord.module === 'extern') {
        return {
          contents: {
            kind: MarkupKind.Markdown,
            value: `**\`extern.${modWord.fn}\`** \u2014 C function or constant, resolved by the C compiler from the imported headers.\n\nA C call result has no Grayscale type of its own. Assign it to a type-annotated variable:\n\n\`\`\`gray\nmut x f64 = extern.sqrt(2.0)\n\`\`\``,
          },
        };
      }
    }

    // 5. Implicit enum selector: `.NORTH`
    const variant = implicitVariantAt(text, params.position);
    if (variant) {
      const owners = scanSymbols(text).filter(
        sym => sym.kind === 'enum' && sym.enumMembers?.some(mem => mem.name === variant),
      );
      if (owners.length > 0) {
        const body = owners
          .map(owner => {
            const mem = owner.enumMembers!.find(m => m.name === variant)!;
            const payload = mem.payload && mem.payload.length > 0 ? `(${mem.payload.join(', ')})` : '';
            return `\`${owner.name}.${variant}${payload}\`${payload ? '' : ` = ${mem.value}`}`;
          })
          .join('\n\n');
        return {
          contents: {
            kind: MarkupKind.Markdown,
            value: `**Enum variant** \`.${variant}\`\n\n${body}\n\nImplicit selector \u2014 the enum type is inferred from context.`,
          },
        };
      }
    }

    const word = wordAt(text, params.position);
    if (!word) return null;

    // 5b. Local module name: `types` in `types.Hero` or on its import line.
    const localModule = resolveLocalImports(text, params.textDocument.uri).get(word);
    if (localModule && isModuleReference(text, params.position)) {
      return {
        contents: {
          kind: MarkupKind.Markdown,
          value: renderModule(word, localModule, params.textDocument.uri, text, fileUri => documents.get(fileUri)?.getText()),
        },
      };
    }

    // 5c. Struct field: `dice.sides`, `state.hero.level`
    const fieldAccess = fieldAccessAt(text, params.position);
    if (fieldAccess) {
      const found = findStructField(
        text,
        params.textDocument.uri,
        params.position,
        fieldAccess,
        fileUri => documents.get(fileUri)?.getText(),
      );
      if (found) {
        const def = found.field.default !== undefined ? ` = ${found.field.default}` : '';
        return {
          contents: {
            kind: MarkupKind.Markdown,
            value: `**Field** \`${found.structName}.${found.field.name}\`\n\n\`\`\`gray\n${found.field.name} ${found.field.type}${def}\n\`\`\``,
          },
        };
      }
    }

    // 6. Static docs: keywords, primitive types, builtins, module names
    if (DOCS[word]) {
      return {
        contents: { kind: MarkupKind.Markdown, value: DOCS[word] },
      };
    }

    // 6b. Bare name from `using` or `import and use`
    const used = findUsedName(
      text,
      params.textDocument.uri,
      params.position,
      word,
      key => key in MODULE_FUNCTION_DOCS,
      fileUri => documents.get(fileUri)?.getText(),
    );
    if (used) {
      const value = 'stdlibKey' in used ? MODULE_FUNCTION_DOCS[used.stdlibKey] : renderSymbol(used.symbol);
      return { contents: { kind: MarkupKind.Markdown, value } };
    }

    // 7. User-defined symbols
    const symbols = scanSymbols(text);
    const sym = resolveSymbolAt(word, symbols, params.position);
    if (!sym) return null;

    return {
      contents: { kind: MarkupKind.Markdown, value: renderSymbol(sym) },
    };
  } catch {
    return null;
  }
}
