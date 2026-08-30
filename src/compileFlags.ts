// src/compileFlags.ts
//
// clangd-style resolution of compile flags for a single source file.
//
// Resolution order (mirrors how clangd finds a compilation database):
//   1. Explicit override from settings (abiLens.compileCommandsPath /
//      abiLens.compileFlagsPath).
//   2. If a CMakeLists.txt is found while walking up from the source file and it
//      enables CMAKE_EXPORT_COMPILE_COMMANDS, prefer the generated
//      compile_commands.json (searched in the source dir, that CMake dir and its
//      build/ subdir).
//   3. Walk up from the source file's directory. At each level look for
//      compile_commands.json (in the dir and its build/ subdir), then
//      compile_flags.txt.
//   4. If nothing is found, return undefined so the caller can fall back to the
//      configured default flags.

import * as fs from 'fs';
import * as path from 'path';

/** A single entry from a compile_commands.json file. */
interface CompileCommandEntry {
  directory: string;
  file: string;
  command?: string;
  arguments?: string[];
  output?: string;
}

/** The resolved flags for a file, plus a note about where they came from. */
export interface ResolvedFlags {
  /** Compiler arguments (excluding the compiler executable and the input file). */
  flags: string[];
  /** Working directory the compiler should run in. */
  directory: string;
  /** Human-readable description of the resolution source, for logging. */
  source: string;
}

const COMPILE_COMMANDS = 'compile_commands.json';
const COMPILE_FLAGS = 'compile_flags.txt';
const CMAKE_LISTS = 'CMakeLists.txt';

/**
 * Resolve the compile flags for `filePath`.
 *
 * @param filePath    Absolute path to the source file.
 * @param workspaceDir Optional workspace root, used to resolve relative
 *                     override paths and to bound the upward search.
 * @param overrides   Explicit override paths from configuration.
 */
export function resolveCompileFlags(
  filePath: string,
  workspaceDir: string | undefined,
  overrides: { compileCommandsPath?: string; compileFlagsPath?: string }
): ResolvedFlags | undefined {
  const absFile = path.resolve(filePath);
  const fileDir = path.dirname(absFile);
  const base = workspaceDir ? path.resolve(workspaceDir) : fileDir;

  // 1. Explicit compile_commands.json override.
  if (overrides.compileCommandsPath && overrides.compileCommandsPath.trim() !== '') {
    const dbPath = resolveOverridePath(overrides.compileCommandsPath, base, COMPILE_COMMANDS);
    if (dbPath) {
      const resolved = flagsFromCompileCommands(dbPath, absFile);
      if (resolved) {
        return { ...resolved, source: `override compile_commands.json (${dbPath})` };
      }
    }
  }

  // 2. CMake export detection. If we find a CMakeLists.txt that exports compile
  //    commands, prefer a generated compile_commands.json.
  const cmakeDb = resolveViaCMake(absFile, fileDir);
  if (cmakeDb) {
    const resolved = flagsFromCompileCommands(cmakeDb.dbPath, absFile);
    if (resolved) {
      return { ...resolved, source: `CMake export -> ${cmakeDb.dbPath}` };
    }
  }

  // 3. Walk up from the file directory looking for compile_commands.json (and a
  //    build/ subdir) then compile_flags.txt, the same way clangd does.
  for (const dir of ancestorDirs(fileDir)) {
    for (const candidate of [dir, path.join(dir, 'build')]) {
      const dbPath = path.join(candidate, COMPILE_COMMANDS);
      if (fileExists(dbPath)) {
        const resolved = flagsFromCompileCommands(dbPath, absFile);
        if (resolved) {
          return { ...resolved, source: `discovered compile_commands.json (${dbPath})` };
        }
      }
    }

    const flagsPath = path.join(dir, COMPILE_FLAGS);
    if (fileExists(flagsPath)) {
      const flags = parseCompileFlagsTxt(flagsPath);
      return { flags, directory: dir, source: `discovered compile_flags.txt (${flagsPath})` };
    }
  }

  // 3b. Explicit compile_flags.txt override, used only if discovery failed.
  if (overrides.compileFlagsPath && overrides.compileFlagsPath.trim() !== '') {
    const flagsPath = resolveOverridePath(overrides.compileFlagsPath, base, COMPILE_FLAGS);
    if (flagsPath) {
      const flags = parseCompileFlagsTxt(flagsPath);
      return {
        flags,
        directory: path.dirname(flagsPath),
        source: `override compile_flags.txt (${flagsPath})`,
      };
    }
  }

  // 4. Nothing found.
  return undefined;
}

/**
 * Resolve an override path that may point at either a file or the directory
 * containing `defaultName`. Returns the absolute file path if it exists.
 */
function resolveOverridePath(
  configured: string,
  base: string,
  defaultName: string
): string | undefined {
  const abs = path.isAbsolute(configured) ? configured : path.resolve(base, configured);
  try {
    const stat = fs.statSync(abs);
    if (stat.isDirectory()) {
      const inside = path.join(abs, defaultName);
      return fileExists(inside) ? inside : undefined;
    }
    return abs;
  } catch {
    return undefined;
  }
}

/**
 * Look for a CMakeLists.txt while walking up from the source file. If one is
 * found that enables CMAKE_EXPORT_COMPILE_COMMANDS, try to locate the generated
 * compile_commands.json in the source dir, the CMake dir and its build/ subdir.
 */
function resolveViaCMake(
  absFile: string,
  fileDir: string
): { dbPath: string } | undefined {
  for (const dir of ancestorDirs(fileDir)) {
    const cmakePath = path.join(dir, CMAKE_LISTS);
    if (!fileExists(cmakePath)) {
      continue;
    }

    if (!cmakeExportsCompileCommands(cmakePath)) {
      // Found a project root without export enabled; stop climbing since a
      // parent CMakeLists is unlikely to be more specific.
      return undefined;
    }

    // Export is enabled. Look for the generated database in the usual places.
    const candidates = [
      path.join(fileDir, COMPILE_COMMANDS),
      path.join(dir, COMPILE_COMMANDS),
      path.join(dir, 'build', COMPILE_COMMANDS),
    ];
    for (const dbPath of candidates) {
      if (fileExists(dbPath)) {
        return { dbPath };
      }
    }
    // Export declared but database not generated yet; nothing usable.
    return undefined;
  }
  return undefined;
}

/**
 * Heuristically determine whether a CMakeLists.txt enables
 * CMAKE_EXPORT_COMPILE_COMMANDS. Matches:
 *   set(CMAKE_EXPORT_COMPILE_COMMANDS ON|TRUE|1 ...)
 * while ignoring assignments that turn it OFF.
 */
export function cmakeExportsCompileCommands(cmakePath: string): boolean {
  let contents: string;
  try {
    contents = fs.readFileSync(cmakePath, 'utf8');
  } catch {
    return false;
  }

  // Strip line comments to avoid matching commented-out lines.
  const withoutComments = contents.replace(/#.*$/gm, '');

  const re =
    /set\s*\(\s*CMAKE_EXPORT_COMPILE_COMMANDS\s+("?)(ON|TRUE|YES|1)\1\b/i;
  return re.test(withoutComments);
}

/**
 * Parse a compile_commands.json file and produce flags for `absFile`.
 * Returns undefined if the file cannot be parsed or has no matching entry.
 */
function flagsFromCompileCommands(
  dbPath: string,
  absFile: string
): { flags: string[]; directory: string } | undefined {
  let entries: CompileCommandEntry[];
  try {
    entries = JSON.parse(fs.readFileSync(dbPath, 'utf8'));
  } catch {
    return undefined;
  }
  if (!Array.isArray(entries)) {
    return undefined;
  }

  const entry = findEntryForFile(entries, absFile);
  if (!entry) {
    return undefined;
  }

  const directory = entry.directory || path.dirname(dbPath);
  const rawArgs = entry.arguments
    ? entry.arguments.slice()
    : entry.command
      ? tokenizeCommand(entry.command)
      : [];

  const flags = cleanCompileArgs(rawArgs, absFile, directory);
  return { flags, directory };
}

/** Find the compile_commands entry whose `file` matches `absFile`. */
function findEntryForFile(
  entries: CompileCommandEntry[],
  absFile: string
): CompileCommandEntry | undefined {
  const target = path.normalize(absFile);
  for (const entry of entries) {
    if (!entry || typeof entry.file !== 'string') {
      continue;
    }
    const entryFile = path.isAbsolute(entry.file)
      ? path.normalize(entry.file)
      : path.normalize(path.resolve(entry.directory || '', entry.file));
    if (entryFile === target) {
      return entry;
    }
  }
  return undefined;
}

/**
 * Strip the compiler executable, the input/output file, and driver actions
 * (-c, -o, -MMD ...) from a compile command, leaving only flags relevant to a
 * syntax-only layout dump.
 */
function cleanCompileArgs(args: string[], absFile: string, directory: string): string[] {
  if (args.length === 0) {
    return [];
  }

  const normFile = path.normalize(absFile);
  const result: string[] = [];

  // First token is the compiler executable; drop it.
  let start = 0;
  if (args.length > 0 && !args[0].startsWith('-')) {
    start = 1;
  }

  for (let i = start; i < args.length; i++) {
    const arg = args[i];

    // Drop output flags and their values.
    if (arg === '-o' || arg === '--output') {
      i++; // skip value
      continue;
    }
    if (arg.startsWith('-o') && arg.length > 2) {
      continue;
    }

    // Drop compile/assemble/preprocess-only actions; we add -fsyntax-only later.
    if (arg === '-c' || arg === '-S' || arg === '-E') {
      continue;
    }

    // Drop dependency-generation flags that write files.
    if (arg === '-MMD' || arg === '-MD' || arg === '-MP' || arg === '-M' || arg === '-MM') {
      continue;
    }
    if (arg === '-MF' || arg === '-MT' || arg === '-MQ') {
      i++; // skip value
      continue;
    }

    // Drop the input file itself.
    const argAsPath = path.isAbsolute(arg)
      ? path.normalize(arg)
      : path.normalize(path.resolve(directory, arg));
    if (argAsPath === normFile) {
      continue;
    }

    result.push(arg);
  }

  return result;
}

/**
 * Parse a compile_flags.txt file: one flag per line, blank lines and lines that
 * are only comments are ignored. (clangd treats each non-empty line as one arg.)
 */
export function parseCompileFlagsTxt(flagsPath: string): string[] {
  let contents: string;
  try {
    contents = fs.readFileSync(flagsPath, 'utf8');
  } catch {
    return [];
  }
  return contents
    .split(/\r?\n/)
    .map(line => line.trim())
    .filter(line => line !== '' && !line.startsWith('#'));
}

/**
 * Very small shell-like tokenizer for the `command` string form of a
 * compile_commands entry. Handles single/double quotes and backslash escapes.
 */
export function tokenizeCommand(command: string): string[] {
  const tokens: string[] = [];
  let current = '';
  let quote: '"' | "'" | null = null;
  let hasToken = false;

  for (let i = 0; i < command.length; i++) {
    const ch = command[i];

    if (quote) {
      if (ch === quote) {
        quote = null;
      } else if (ch === '\\' && quote === '"' && i + 1 < command.length) {
        current += command[++i];
      } else {
        current += ch;
      }
      continue;
    }

    if (ch === '"' || ch === "'") {
      quote = ch;
      hasToken = true;
      continue;
    }
    if (ch === '\\' && i + 1 < command.length) {
      current += command[++i];
      hasToken = true;
      continue;
    }
    if (/\s/.test(ch)) {
      if (hasToken) {
        tokens.push(current);
        current = '';
        hasToken = false;
      }
      continue;
    }
    current += ch;
    hasToken = true;
  }
  if (hasToken) {
    tokens.push(current);
  }
  return tokens;
}

/** Yield `dir` and each of its ancestors up to the filesystem root. */
function ancestorDirs(dir: string): string[] {
  const dirs: string[] = [];
  let current = path.resolve(dir);
  while (true) {
    dirs.push(current);
    const parent = path.dirname(current);
    if (parent === current) {
      break;
    }
    current = parent;
  }
  return dirs;
}

function fileExists(p: string): boolean {
  try {
    return fs.statSync(p).isFile();
  } catch {
    return false;
  }
}
