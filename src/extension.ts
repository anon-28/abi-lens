// src/extension.ts

import * as vscode from 'vscode';
import { execFile } from 'child_process';
import * as path from 'path';
import { resolveCompileFlags, ResolvedFlags } from './compileFlags';

/**
 * Represents one record‐layout dump block.
 */
interface RecordLayout {
  name: string;
  lines: string[];
}

/** Flags that make clang dump record layouts without emitting any output file. */
const DUMP_FLAGS = ['-Xclang', '-fdump-record-layouts', '-fsyntax-only'];

export function activate(context: vscode.ExtensionContext) {
  const abiOutput = vscode.window.createOutputChannel('ABI Lens');
  context.subscriptions.push(abiOutput);

  // Hover provider for ABI layout on struct/class
  const hoverProvider = vscode.languages.registerHoverProvider(
    ['c', 'cpp', 'cxx', 'h', 'hpp'],
    {
      provideHover(document, position) {
        const range = document.getWordRangeAtPosition(position, /[A-Za-z_]\w*/);
        if (!range) {
          return;
        }
        const word = document.getText(range);
        // only types start uppercase
        if (!/^[A-Z]/.test(word)) {
          return;
        }

        const file = document.fileName;
        const invocation = buildClangInvocation(file);

        return new Promise<vscode.Hover | undefined>(resolve => {
          runClang(invocation, (err, stdout) => {
            if (err) {
              console.error('ABI Lens error:', err);
              return resolve(undefined);
            }

            // parse all record layouts from stdout
            const records = parseAllRecordLayouts(stdout);
            const rec = records.find(r => r.name === word);
            if (!rec) {
              return resolve(undefined);
            }

            // log to output channel
            abiOutput.appendLine(`Hover layout for ${word}:\n${rec.lines.join('\n')}\n`);

            // build hover tooltip
            const md = new vscode.MarkdownString();
            md.appendMarkdown(`**ABI Layout for \`${word}\`:**\n\n`);
            md.appendCodeblock(rec.lines.join('\n'), 'plaintext');
            resolve(new vscode.Hover(md, range));
          });
        });
      }
    }
  );
  context.subscriptions.push(hoverProvider);

  // Command: summarize all record layouts in active file
  const summaryCmd = vscode.commands.registerCommand('abi-lens.showFileAbi', () => {
    const editor = vscode.window.activeTextEditor;
    if (!editor) {
      vscode.window.showInformationMessage('No active editor');
      return;
    }

    const doc = editor.document;
    const invocation = buildClangInvocation(doc.fileName);

    abiOutput.clear();
    abiOutput.show(true);
    abiOutput.appendLine(`Compile flags source: ${invocation.flagsSource}`);
    abiOutput.appendLine(`Working directory: ${invocation.cwd}`);
    abiOutput.appendLine(`Running: ${displayCommand(invocation)}\n`);

    runClang(invocation, (err, stdout) => {
      if (err) {
        abiOutput.appendLine(`Error: ${err.message}`);
        return;
      }

      const records = parseAllRecordLayouts(stdout);
      if (records.length === 0) {
        abiOutput.appendLine('No struct/class layouts found.');
        return;
      }

      for (const rec of records) {
        abiOutput.appendLine(`--- Layout: ${rec.name} ---`);
        abiOutput.appendLine(rec.lines.join('\n'));
        abiOutput.appendLine('');
      }
    });
  });
  context.subscriptions.push(summaryCmd);
}

export function deactivate() {}

/** A fully-resolved clang invocation ready to be executed. */
interface ClangInvocation {
  compiler: string;
  args: string[];
  cwd: string;
  flagsSource: string;
}

/**
 * Build the clang invocation for a file by resolving its compile flags
 * (clangd-style discovery + configured overrides) and appending the
 * record-layout dump flags.
 */
function buildClangInvocation(file: string): ClangInvocation {
  const config = vscode.workspace.getConfiguration('abiLens');
  const compiler = config.get<string>('compilerPath') || 'clang++';
  const fallbackFlags = config.get<string[]>('fallbackFlags') || ['-std=c++17'];
  const compileCommandsPath = config.get<string>('compileCommandsPath') || '';
  const compileFlagsPath = config.get<string>('compileFlagsPath') || '';

  const workspaceFolder = vscode.workspace.getWorkspaceFolder(vscode.Uri.file(file));
  const workspaceDir = workspaceFolder?.uri.fsPath;

  let resolved: ResolvedFlags | undefined;
  try {
    resolved = resolveCompileFlags(file, workspaceDir, {
      compileCommandsPath,
      compileFlagsPath,
    });
  } catch (e) {
    console.error('ABI Lens: failed to resolve compile flags:', e);
    resolved = undefined;
  }

  const baseFlags = resolved ? resolved.flags : fallbackFlags;
  const cwd = resolved ? resolved.directory : path.dirname(file);
  const flagsSource = resolved
    ? resolved.source
    : `fallback flags (${fallbackFlags.join(' ') || 'none'})`;

  // Combine resolved flags with the dump flags and the input file. execFile is
  // used (not a shell), so no manual quoting is required and no injection risk.
  const args = [...baseFlags, ...DUMP_FLAGS, file];

  return { compiler, args, cwd, flagsSource };
}

/** Run clang via execFile (no shell) and hand back stdout. */
function runClang(
  invocation: ClangInvocation,
  callback: (err: Error | null, stdout: string) => void
): void {
  execFile(
    invocation.compiler,
    invocation.args,
    { cwd: invocation.cwd, maxBuffer: 20 * 1024 * 1024 },
    (err, stdout) => {
      // clang exits non-zero on diagnostics, but still emits layouts on stdout.
      // Only treat it as an error if we got no usable output.
      if (err && (!stdout || stdout.trim() === '')) {
        return callback(err, stdout || '');
      }
      callback(null, stdout || '');
    }
  );
}

/** Render the invocation as a readable command line for logging only. */
function displayCommand(invocation: ClangInvocation): string {
  const quote = (s: string) => (/\s/.test(s) ? `"${s}"` : s);
  return [invocation.compiler, ...invocation.args].map(quote).join(' ');
}

/**
 * Parses Clang -fdump-record-layouts output and returns one RecordLayout per type.
 */
function parseAllRecordLayouts(output: string): RecordLayout[] {
  const lines = output.split('\n');
  const records: RecordLayout[] = [];
  let current: RecordLayout | null = null;

  for (let i = 0; i < lines.length; ++i) {
    const raw = lines[i];
    const trimmed = raw.trim();

    // Start of a new dump block
    if (trimmed.startsWith('*** Dumping AST Record Layout')) {
      // If we were in the middle of one, close it
      if (current) {
        records.push(current);
        current = null;
      }

      // Look ahead to the header line
      const headerLine = (lines[i + 1] || '').trim();
      const m = headerLine.match(/^\d+\s*\|\s*(class|struct)\s+(.+)$/);
      if (m) {
        const [, , fullName] = m;
        current = { name: fullName, lines: [ headerLine ] };
        // skip consuming headerLine in the next iteration
        i += 1;
      }
      continue;
    }

    // If we're inside a block, keep collecting until blank or next dump
    if (current) {
      if (trimmed === '' || trimmed.startsWith('*** Dumping AST Record Layout')) {
        records.push(current);
        current = null;
        // if it's the start of the next block, step back one so it's reprocessed
        if (trimmed.startsWith('***')) {
          i -= 1;
        }
      } else {
        current.lines.push(trimmed);
      }
    }
  }

  // flush any final record
  if (current) {
    records.push(current);
  }

  return records;
}
