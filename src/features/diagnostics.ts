import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { fileURLToPath } from 'url';
import * as cp from 'child_process';
import type { Diagnostic } from '../types';
import { DiagnosticSeverity } from '../types';

const diagCache = new Map<string, { at: number; diags: Diagnostic[] }>();
const DIAG_CACHE_TTL = 1500;

function cacheKey(text: string): string {
  // cheap key: length + head/tail sample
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

  // Write the buffer next to the source file so relative imports resolve.
  // Hidden files are skipped by directory imports. Fall back to os.tmpdir.
  const fileName = `.gray-lsp-${process.pid}-${Math.random().toString(36).slice(2)}.gray`;
  let tmpFile = path.join(os.tmpdir(), fileName);
  if (uri?.startsWith('file:')) {
    try {
      tmpFile = path.join(path.dirname(fileURLToPath(uri)), fileName);
    } catch { /* keep tmpdir fallback */ }
  }
  try {
    fs.writeFileSync(tmpFile, text, 'utf8');
  } catch {
    try {
      tmpFile = path.join(os.tmpdir(), fileName);
      fs.writeFileSync(tmpFile, text, 'utf8');
    } catch {
      return [];
    }
  }

  try {
    const result = cp.spawnSync('gray', ['check', '--diagnostic-format=json', tmpFile], {
      encoding: 'utf8',
      timeout: 10_000,
    });
    const output = (result.stdout ?? '') + (result.stderr ?? '');
    const diags = parseDiagnosticsJson(output, tmpFile) ?? [];
    diagCache.set(key, { at: now, diags });
    return diags;
  } catch {
    return [];
  } finally {
    try { fs.unlinkSync(tmpFile); } catch { /* ignore */ }
  }
}
