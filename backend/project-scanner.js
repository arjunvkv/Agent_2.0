/**
 * project-scanner.js
 * Scans a project directory, builds a file tree, and reads key file contents.
 * Mimics how Cursor/Antigravity builds codebase context for AI agents.
 */

import { readFileSync, statSync, existsSync } from 'fs';
import { readdirSync } from 'fs';
import { join, relative, extname, basename } from 'path';

// Directories to always skip
const IGNORED_DIRS = new Set([
  'node_modules', '.git', '.svn', 'dist', 'build', 'out', '.next', '.nuxt',
  '__pycache__', '.pytest_cache', '.mypy_cache', 'venv', '.venv', 'env',
  '.env', 'coverage', '.nyc_output', '.cache', 'tmp', 'temp', 'logs',
  '.idea', '.vscode', '.DS_Store', 'vendor', 'Pods', '.gradle',
]);

// Files to always skip
const IGNORED_FILES = new Set([
  '.env', '.env.local', '.env.production', '.env.development',
  'package-lock.json', 'yarn.lock', 'pnpm-lock.yaml', 'bun.lockb',
  '.gitignore', '.npmignore', '.eslintcache', '.prettierignore',
  'thumbs.db', '.ds_store',
]);

// Extensions that are readable source code
const CODE_EXTENSIONS = new Set([
  '.js', '.mjs', '.cjs', '.ts', '.tsx', '.jsx',
  '.py', '.rb', '.go', '.rs', '.java', '.cs', '.cpp', '.c', '.h',
  '.css', '.scss', '.sass', '.less',
  '.html', '.vue', '.svelte',
  '.json', '.yaml', '.yml', '.toml',
  '.md', '.mdx', '.txt', '.sh', '.bash', '.zsh', '.ps1',
  '.sql', '.graphql', '.gql', '.prisma',
  '.env.example', '.env.template',
]);

// High-priority files — always read first
const PRIORITY_FILES = [
  'README.md', 'readme.md', 'README.txt',
  'package.json', 'pyproject.toml', 'Cargo.toml', 'go.mod', 'pom.xml',
  'tsconfig.json', 'jsconfig.json', 'vite.config.ts', 'vite.config.js',
  'webpack.config.js', 'rollup.config.js', 'babel.config.js',
  'tailwind.config.js', 'tailwind.config.ts',
  '.eslintrc.js', '.eslintrc.json', '.prettierrc',
  'Dockerfile', 'docker-compose.yml', 'docker-compose.yaml',
  'main.py', 'main.ts', 'main.js', 'index.ts', 'index.js',
  'App.tsx', 'App.jsx', 'App.ts', 'App.js',
  'server.js', 'server.ts', 'app.js', 'app.ts',
];

const MAX_FILE_SIZE = 80_000;   // 80KB per file
const MAX_TOTAL_CHARS = 120_000; // ~30k tokens total context budget
const MAX_FILES_READ = 40;       // max files to include content of

/**
 * Walk directory recursively, returning all file paths
 */
function walkDir(rootPath, currentPath = rootPath, depth = 0, maxDepth = 6) {
  if (depth > maxDepth) return [];
  const results = [];
  let entries;
  try {
    entries = readdirSync(currentPath, { withFileTypes: true });
  } catch {
    return [];
  }

  for (const entry of entries) {
    if (IGNORED_FILES.has(entry.name.toLowerCase())) continue;
    const fullPath = join(currentPath, entry.name);

    if (entry.isDirectory()) {
      if (IGNORED_DIRS.has(entry.name)) continue;
      results.push(...walkDir(rootPath, fullPath, depth + 1, maxDepth));
    } else if (entry.isFile()) {
      const ext = extname(entry.name).toLowerCase();
      const nameLC = entry.name.toLowerCase();
      if (CODE_EXTENSIONS.has(ext) || CODE_EXTENSIONS.has(nameLC)) {
        results.push(fullPath);
      }
    }
  }
  return results;
}

/**
 * Build an ASCII file tree (like `tree` command)
 */
function buildFileTree(rootPath, currentPath = rootPath, prefix = '', depth = 0, maxDepth = 4) {
  if (depth > maxDepth) return '';
  let lines = [];
  let entries;
  try {
    entries = readdirSync(currentPath, { withFileTypes: true });
  } catch {
    return '';
  }

  // Dirs first, then files
  const dirs = entries.filter(e => e.isDirectory() && !IGNORED_DIRS.has(e.name));
  const files = entries.filter(e => e.isFile() && !IGNORED_FILES.has(e.name.toLowerCase()));
  const sorted = [...dirs, ...files];

  sorted.forEach((entry, idx) => {
    const isLast = idx === sorted.length - 1;
    const connector = isLast ? '└── ' : '├── ';
    const childPrefix = prefix + (isLast ? '    ' : '│   ');

    if (entry.isDirectory()) {
      lines.push(`${prefix}${connector}${entry.name}/`);
      const subTree = buildFileTree(rootPath, join(currentPath, entry.name), childPrefix, depth + 1, maxDepth);
      if (subTree) lines.push(subTree);
    } else {
      lines.push(`${prefix}${connector}${entry.name}`);
    }
  });

  return lines.join('\n');
}

/**
 * Get language identifier for a file extension (for code fences)
 */
function getLang(filePath) {
  const ext = extname(filePath).toLowerCase();
  const map = {
    '.js': 'javascript', '.mjs': 'javascript', '.cjs': 'javascript',
    '.ts': 'typescript', '.tsx': 'tsx', '.jsx': 'jsx',
    '.py': 'python', '.rb': 'ruby', '.go': 'go', '.rs': 'rust',
    '.java': 'java', '.cs': 'csharp', '.cpp': 'cpp', '.c': 'c',
    '.css': 'css', '.scss': 'scss', '.sass': 'sass', '.less': 'less',
    '.html': 'html', '.vue': 'vue', '.svelte': 'svelte',
    '.json': 'json', '.yaml': 'yaml', '.yml': 'yaml', '.toml': 'toml',
    '.md': 'markdown', '.mdx': 'markdown',
    '.sh': 'bash', '.bash': 'bash', '.zsh': 'bash', '.ps1': 'powershell',
    '.sql': 'sql', '.graphql': 'graphql', '.prisma': 'prisma',
  };
  return map[ext] || 'text';
}

/**
 * Score a file for priority (higher = read first)
 */
function scoreFile(filePath, rootPath) {
  const rel = relative(rootPath, filePath);
  const name = basename(filePath);
  const parts = rel.split(/[\\/]/);
  let score = 0;

  // Priority files get highest score
  const priorityIdx = PRIORITY_FILES.indexOf(name);
  if (priorityIdx !== -1) score += 1000 - priorityIdx;

  // Penalise deep nesting
  score -= parts.length * 10;

  // Penalise test files slightly
  if (/\.(test|spec)\.[^.]+$/.test(name)) score -= 50;
  if (/^(test|tests|__tests__|spec|specs)$/i.test(parts[0])) score -= 30;

  // Reward src/ files
  if (parts[0] === 'src') score += 20;

  return score;
}

/**
 * Main export — scan a project and return structured context for the AI
 * @param {string} projectPath - Root directory of the project
 * @param {string|null} focusFile - Currently open file (read with highest priority)
 * @returns {{ fileTree: string, fileContents: string, fileList: string[] }}
 */
export function scanProject(projectPath, focusFile = null) {
  if (!existsSync(projectPath)) {
    return { fileTree: '', fileContents: '', fileList: [] };
  }

  // 1. Build file tree
  const projectName = basename(projectPath);
  const fileTree = `${projectName}/\n${buildFileTree(projectPath)}`;

  // 2. Walk all files
  let allFiles = walkDir(projectPath);

  // 3. Sort by priority score
  allFiles.sort((a, b) => scoreFile(b, projectPath) - scoreFile(a, projectPath));

  // 4. Put the focus file first if specified
  if (focusFile && existsSync(focusFile)) {
    allFiles = [focusFile, ...allFiles.filter(f => f !== focusFile)];
  }

  // 5. Read file contents up to budget
  const sections = [];
  let totalChars = 0;
  let filesRead = 0;

  for (const filePath of allFiles) {
    if (filesRead >= MAX_FILES_READ) break;
    if (totalChars >= MAX_TOTAL_CHARS) break;

    let stat;
    try { stat = statSync(filePath); } catch { continue; }
    if (stat.size === 0 || stat.size > MAX_FILE_SIZE) continue;

    let content;
    try { content = readFileSync(filePath, 'utf-8'); } catch { continue; }

    // Skip binary-looking files
    if (content.includes('\u0000')) continue;

    const relPath = relative(projectPath, filePath).replace(/\\/g, '/');
    const lang = getLang(filePath);
    const section = `### ${relPath}\n\`\`\`${lang}\n${content}\n\`\`\``;

    if (totalChars + section.length > MAX_TOTAL_CHARS) {
      // If it's the focus file, truncate it rather than skip
      if (filePath === focusFile) {
        const budget = MAX_TOTAL_CHARS - totalChars - 200;
        const truncated = content.slice(0, budget);
        sections.push(`### ${relPath}\n\`\`\`${lang}\n${truncated}\n... [truncated]\n\`\`\``);
      }
      break;
    }

    sections.push(section);
    totalChars += section.length;
    filesRead++;
  }

  return {
    fileTree,
    fileContents: sections.join('\n\n'),
    fileList: allFiles.map(f => relative(projectPath, f).replace(/\\/g, '/')),
  };
}
