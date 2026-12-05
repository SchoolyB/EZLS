import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { fileURLToPath } from 'url';
import * as cp from 'child_process';
import type { Diagnostic } from '../types';
import { DiagnosticSeverity } from '../types';

const diagCache = new Map<string, { at: number; diags: Diagnostic[] }>();
const DIAG_CACHE_TTL = 1500;

const SOURCE_FILE = /\.(gray|grayscale)$/;
const MAIN_DECLARATION = /^[ \t]*do[ \t]+main[ \t]*\(/m;

function cacheKey(text: string): string {
  const head = text.slice(0, 256);
  const tail = text.slice(-256);
  return `${text.length}:${head}:${tail}`;
}

function parseDiagnosticsJson(output: string, checkedFile?: string): Diagnostic[] | null {
  const trimmed = output.trim();
  if (!trimmed.startsWith('{')) return null;
  try {
    const obj = JSON.parse(trimmed) as { diagnostics?: any[] };
    if (!obj || !Array.isArray(obj.diagnostics)) return null;
    const diags: Diagnostic[] = [];
    for (const d of obj.diagnostics) {
      const sev = d?.severity === 'error' ? DiagnosticSeverity.Error
        : d?.severity === 'warning' ? DiagnosticSeverity.Warning
        : null;
      if (!sev) continue;
      if (checkedFile && typeof d.file === 'string' && d.file
        && path.basename(d.file) !== path.basename(checkedFile)) {
        continue;
      }
      const line = Math.max(0, (Number(d.line) || 1) - 1);
      const col = Math.max(0, (Number(d.column) || 1) - 1);
      const endCol = Math.max(col + 1, (Number(d.endColumn) || (col + 2)));
      const baseMsg = typeof d.message === 'string' ? d.message : String(d.message ?? '');
      const help = typeof d.help === 'string' && d.help ? `\n\nHelp: ${d.help}` : '';
      diags.push({
        range: { start: { line, character: col }, end: { line, character: endCol } },
        severity: sev,
        code: typeof d.code === 'string' ? d.code : undefined,
        message: baseMsg + help,
        source: 'grayc',
      });
    }
    return diags;
  } catch {
    return null;
  }
}

interface CheckFiles {
  target: string;
  buffer: string;
  remove(): void;
}

let runCount = 0;

function moduleSiblings(file: string, text: string): string[] | null {
  const own = path.basename(file);
  if (own.startsWith('.') || !SOURCE_FILE.test(own) || MAIN_DECLARATION.test(text)) return null;
  try {
    const directory = path.dirname(file);
    const siblings = fs.readdirSync(directory, { withFileTypes: true })
      .filter(e => !e.isDirectory() && e.name !== own && !e.name.startsWith('.') && SOURCE_FILE.test(e.name))
      .map(e => path.join(directory, e.name));
    const hasMain = siblings.some(s => MAIN_DECLARATION.test(fs.readFileSync(s, 'utf8')));
    return hasMain ? null : siblings;
  } catch {
    return null;
  }
}

function writeModuleCopy(text: string, file: string, siblings: string[], name: string): CheckFiles {
  const parent = path.dirname(path.dirname(file));
  const copyDir = path.join(parent, `${name}-module`);
  const buffer = path.join(copyDir, path.basename(file));
  const remove = () => fs.rmSync(copyDir, { recursive: true, force: true });
  try {
    fs.mkdirSync(copyDir, { recursive: true });
    for (const sibling of siblings) {
      fs.copyFileSync(sibling, path.join(copyDir, path.basename(sibling)));
    }
    fs.writeFileSync(buffer, text, 'utf8');
  } catch (error) {
    remove();
    throw error;
  }
  return { target: copyDir, buffer, remove };
}

function writeCheckFiles(text: string, uri?: string): CheckFiles | null {
  const name = `.gray-lsp-${process.pid}-${++runCount}`;
  if (uri?.startsWith('file:')) {
    try {
      const file = fileURLToPath(uri);
      const siblings = moduleSiblings(file, text);
      if (siblings) return writeModuleCopy(text, file, siblings, name);
    } catch {
      // fall through
    }
  }

  const directories = [os.tmpdir()];
  if (uri?.startsWith('file:')) {
    try { directories.unshift(path.dirname(fileURLToPath(uri))); } catch { /* ignore */ }
  }
  for (const directory of directories) {
    const buffer = path.join(directory, `${name}.gray`);
    try {
      fs.writeFileSync(buffer, text, 'utf8');
    } catch {
      continue;
    }
    return { target: buffer, buffer, remove: () => fs.rmSync(buffer, { force: true }) };
  }
  return null;
}

/** Run `gray check` on a temporary copy and parse the compiler diagnostics. */
export function computeDiagnostics(text: string, uri?: string): Diagnostic[] {
  const key = `${uri ?? ''}\n${cacheKey(text)}`;
  const now = Date.now();
  const cached = diagCache.get(key);
  if (cached && now - cached.at < DIAG_CACHE_TTL) return cached.diags;
  if (diagCache.size > 32) {
    const first = diagCache.keys().next().value;
    if (first) diagCache.delete(first);
  }

  const files = writeCheckFiles(text, uri);
  if (!files) return [];

  try {
    const result = cp.spawnSync('gray', ['check', '--diagnostic-format=json', files.target], {
      encoding: 'utf8',
      timeout: 10_000,
    });
    const output = (result.stdout ?? '') + (result.stderr ?? '');
    const diags = parseDiagnosticsJson(output, files.buffer) ?? [];
    diagCache.set(key, { at: now, diags });
    return diags;
  } catch {
    return [];
  } finally {
    try { files.remove(); } catch { /* ignore */ }
  }
}
