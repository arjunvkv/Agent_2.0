/**
 * response-parser.js
 * Parses AI agent responses to extract file change operations.
 * Supports the same format used by Cursor and Antigravity:
 *
 *   ```filepath: src/foo.ts
 *   // full file content
 *   ```
 *
 * Or the alternative marker format:
 *   // FILE: src/foo.ts
 *   ... content ...
 *   // END FILE
 */

import { writeFile, mkdir } from 'fs/promises';
import { dirname, resolve, join, isAbsolute } from 'path';

/**
 * Regex patterns for extracting file blocks from AI output
 */
const PATTERNS = [
  // ```filepath: path/to/file.ts\n...content...\n```
  /```(?:filepath|file|path):\s*([^\n]+)\n([\s\S]*?)```/gi,
  // ```language path/to/file.ts\n...content...\n```  (Cursor style)
  /```\w+\s+([^\n]+\.[a-zA-Z]+)\n([\s\S]*?)```/gi,
  // // FILE: path/to/file.ts\n...content...\n// END FILE
  /\/\/\s*FILE:\s*([^\n]+)\n([\s\S]*?)\/\/\s*END\s*FILE/gi,
  // ## File: path/to/file.ts\n```...```
  /##\s*(?:File|Modified|Updated|New File):\s*`?([^\n`]+)`?\n```(?:\w+)?\n([\s\S]*?)```/gi,
];

/**
 * Extract all file change operations from an AI response
 * @param {string} response - Raw AI text response
 * @returns {{ path: string, content: string }[]}
 */
export function extractFileChanges(response) {
  const changes = new Map(); // path -> content (deduplicate)

  for (const pattern of PATTERNS) {
    pattern.lastIndex = 0;
    let match;
    while ((match = pattern.exec(response)) !== null) {
      const rawPath = match[1].trim().replace(/^['"`]|['"`]$/g, '');
      const content = match[2];
      // Skip if path looks weird or content is empty
      if (!rawPath || !content || rawPath.includes('\n')) continue;
      // Normalize path separators
      const normalizedPath = rawPath.replace(/\\/g, '/');
      // Skip if we've already captured this path (keep first occurrence = more specific)
      if (!changes.has(normalizedPath)) {
        changes.set(normalizedPath, content.replace(/\n$/, ''));
      }
    }
  }

  return Array.from(changes.entries()).map(([path, content]) => ({ path, content }));
}

/**
 * Apply file changes to disk, resolving paths relative to projectPath
 * @param {{ path: string, content: string }[]} changes
 * @param {string} projectPath - Project root directory
 * @returns {{ applied: string[], errors: string[] }}
 */
export async function applyFileChanges(changes, projectPath) {
  const applied = [];
  const errors = [];

  for (const { path: filePath, content } of changes) {
    try {
      // Security: never write outside the project directory
      const absPath = isAbsolute(filePath)
        ? filePath
        : resolve(join(projectPath, filePath));

      const resolvedProject = resolve(projectPath);
      if (!absPath.startsWith(resolvedProject)) {
        errors.push(`Blocked write outside project: ${filePath}`);
        continue;
      }

      // Ensure parent directory exists
      await mkdir(dirname(absPath), { recursive: true });
      await writeFile(absPath, content, 'utf-8');
      applied.push(filePath);
    } catch (err) {
      errors.push(`${filePath}: ${err.message}`);
    }
  }

  return { applied, errors };
}

/**
 * Strip file change blocks from the response to get the "explanation" part only
 * @param {string} response
 * @returns {string}
 */
export function stripFileBlocks(response) {
  let stripped = response;
  for (const pattern of PATTERNS) {
    pattern.lastIndex = 0;
    stripped = stripped.replace(pattern, (match, filePath) => {
      return `[Applied changes to \`${filePath.trim()}\`]`;
    });
  }
  return stripped.trim();
}
