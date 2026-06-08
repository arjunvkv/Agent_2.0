/**
 * agent-tools.js
 * Implements local system capabilities for the AI agent loop.
 */

import { readFileSync, writeFileSync, readdirSync, statSync, existsSync, mkdirSync } from 'fs';
import { resolve, join, relative, isAbsolute, dirname } from 'path';
import { exec } from 'child_process';

/**
 * Security helper: Ensures resolved path is inside the project root
 */
function getSafePath(projectPath, filePath) {
  const resolvedProject = resolve(projectPath);
  const resolvedFile = isAbsolute(filePath)
    ? resolve(filePath)
    : resolve(join(resolvedProject, filePath));

  if (!resolvedFile.startsWith(resolvedProject)) {
    throw new Error(`Access Denied: Path is outside the project root directory.`);
  }
  return resolvedFile;
}

/**
 * Recursively list all files (ignoring common build/git directories)
 */
export function list_files(projectPath) {
  const ignoredDirs = new Set(['node_modules', '.git', 'dist', 'build', '.proxima', '.next', 'out']);
  const ignoredFiles = new Set(['package-lock.json', '.DS_Store', 'thumbs.db']);

  function walk(current) {
    let files = [];
    const entries = readdirSync(current, { withFileTypes: true });
    for (const entry of entries) {
      if (entry.isDirectory()) {
        if (ignoredDirs.has(entry.name)) continue;
        files.push(...walk(join(current, entry.name)));
      } else {
        if (ignoredFiles.has(entry.name)) continue;
        files.push(join(current, entry.name));
      }
    }
    return files;
  }

  const allFiles = walk(projectPath);
  const relFiles = allFiles.map(f => relative(projectPath, f).replace(/\\/g, '/'));
  return `### Project Files List:\n${relFiles.map(f => `- \`${f}\``).join('\n')}`;
}

/**
 * Read file contents
 */
export function read_file(projectPath, filePath) {
  const absPath = getSafePath(projectPath, filePath);
  if (!existsSync(absPath)) {
    return `Error: File not found at \`${filePath}\``;
  }
  const stats = statSync(absPath);
  if (stats.size > 150_000) {
    return `Error: File is too large to read (${Math.round(stats.size / 1024)}KB). Limit is 150KB.`;
  }
  const content = readFileSync(absPath, 'utf-8');
  if (content.includes('\u0000')) {
    return `Error: File appears to be binary.`;
  }
  return `### File: \`${filePath}\`\n\`\`\`\n${content}\n\`\`\``;
}

/**
 * Create a new file
 */
export function create_file(projectPath, filePath, content) {
  const absPath = getSafePath(projectPath, filePath);
  mkdirSync(dirname(absPath), { recursive: true });
  writeFileSync(absPath, content, 'utf-8');
  return `Success: Created file \`${filePath}\` with ${content.length} characters.`;
}

/**
 * Parse and apply search/replace diff blocks
 */
export function edit_file(projectPath, filePath, diffContent) {
  const absPath = getSafePath(projectPath, filePath);
  if (!existsSync(absPath)) {
    return `Error: File not found for editing at \`${filePath}\`. If you want to create a new file, use create_file.`;
  }

  let original = readFileSync(absPath, 'utf-8');
  const blocks = [];
  const regex = /<<<<<<<\s*SEARCH\r?\n([\s\S]*?)\r?\n=======\r?\n([\s\S]*?)\r?\n>>>>>>>[^\n]*/g;
  let match;

  while ((match = regex.exec(diffContent)) !== null) {
    blocks.push({
      search: match[1],
      replace: match[2]
    });
  }

  if (blocks.length === 0) {
    return `Error: No valid Search/Replace blocks found. Please ensure you use the exact format:\n<<<<<<< SEARCH\n[old code]\n=======\n[new code]\n>>>>>>>`;
  }

  let successCount = 0;
  let failCount = 0;
  const errors = [];

  for (const block of blocks) {
    const searchStr = block.search;
    const replaceStr = block.replace;

    // Direct match check
    if (original.includes(searchStr)) {
      original = original.replace(searchStr, replaceStr);
      successCount++;
    } else {
      // Line-ending normalization fallback check
      const normalizedOriginal = original.replace(/\r\n/g, '\n');
      const normalizedSearch = searchStr.replace(/\r\n/g, '\n');

      if (normalizedOriginal.includes(normalizedSearch)) {
        const idx = normalizedOriginal.indexOf(normalizedSearch);
        const before = normalizedOriginal.slice(0, idx);
        const after = normalizedOriginal.slice(idx + normalizedSearch.length);
        original = before + replaceStr.replace(/\r\n/g, '\n') + after;
        successCount++;
      } else {
        failCount++;
        errors.push(`Failed to find target match block:\n${searchStr.slice(0, 150)}...`);
      }
    }
  }

  if (successCount > 0) {
    writeFileSync(absPath, original, 'utf-8');
  }

  return [
    `### Edit Results for \`${filePath}\`:`,
    `- Successfully applied: ${successCount} change(s).`,
    failCount > 0 ? `- Failed: ${failCount} change(s).` : '',
    errors.length > 0 ? `\nErrors:\n${errors.join('\n\n')}` : ''
  ].filter(Boolean).join('\n');
}

/**
 * Run a command and return stdout/stderr
 */
export function run_command(projectPath, command) {
  const resolvedProject = resolve(projectPath);
  return new Promise((r) => {
    exec(command, { cwd: resolvedProject, timeout: 30000 }, (error, stdout, stderr) => {
      const output = [];
      if (stdout) output.push(`### Stdout:\n${stdout}`);
      if (stderr) output.push(`### Stderr:\n${stderr}`);
      if (error) {
        output.push(`### Exec Error (Exit Code ${error.code}):\n${error.message}`);
      }
      if (output.length === 0) {
        output.push(`Command completed with no output.`);
      }
      r(output.join('\n\n'));
    });
  });
}

/**
 * Search file contents for keyword/query
 */
export function search_codebase(projectPath, query) {
  const ignoredDirs = new Set(['node_modules', '.git', 'dist', 'build', '.proxima', '.next', 'out']);
  const ignoredFiles = new Set(['package-lock.json', '.DS_Store', 'thumbs.db']);

  function walk(current) {
    let files = [];
    const entries = readdirSync(current, { withFileTypes: true });
    for (const entry of entries) {
      if (entry.isDirectory()) {
        if (ignoredDirs.has(entry.name)) continue;
        files.push(...walk(join(current, entry.name)));
      } else {
        if (ignoredFiles.has(entry.name)) continue;
        files.push(join(current, entry.name));
      }
    }
    return files;
  }

  const allFiles = walk(projectPath);
  const matches = [];

  for (const filePath of allFiles) {
    try {
      const content = readFileSync(filePath, 'utf-8');
      if (content.includes('\u0000')) continue;

      const relPath = relative(projectPath, filePath).replace(/\\/g, '/');
      const lines = content.split('\n');
      lines.forEach((line, idx) => {
        if (line.toLowerCase().includes(query.toLowerCase())) {
          matches.push({ file: relPath, line: idx + 1, content: line.trim() });
        }
      });
    } catch {}
  }

  if (matches.length === 0) {
    return `No matches found for "${query}" in the codebase.`;
  }

  const capped = matches.slice(0, 50);
  const list = capped.map(m => `- \`${m.file}\` (Line ${m.line}): \`${m.content}\``).join('\n');
  return `### Search results for "${query}" (capped at 50 matches):\n${list}${matches.length > 50 ? '\n\n... and more matches truncated' : ''}`;
}
