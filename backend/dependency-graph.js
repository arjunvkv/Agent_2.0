import { readFileSync, existsSync, statSync } from 'fs';
import { readdir, readFile } from 'fs/promises';
import { join, extname, resolve, dirname, relative } from 'path';

const IMPORT_RE = /from\s+['"]\.?\.?\/([^'"]+)['"]/g;
const EXTENSIONS = new Set(['.js', '.ts', '.jsx', '.tsx', '.mjs', '.cjs']);

export class CodebaseGraph {
  constructor() {
    this.adj = new Map();
    this.reverse = new Map();
  }

  analyzeFile(filePath) {
    if (!existsSync(filePath)) return;
    const ext = extname(filePath);
    if (!EXTENSIONS.has(ext)) return;

    const source = resolve(filePath);
    let content;
    try {
      content = readFileSync(source, 'utf-8');
    } catch {
      return;
    }

    const imports = [];
    let match;
    while (true) {
      match = IMPORT_RE.exec(content);
      if (match === null) break;
      imports.push(match[1]);
    }

    const absDir = dirname(source);
    const resolvedTargets = [];
    for (const imp of imports) {
      let resolved = false;
      const directCandidate = resolve(absDir, imp);
      if (existsSync(directCandidate) && statSync(directCandidate).isFile()) {
        resolvedTargets.push(directCandidate);
        resolved = true;
      }
      if (!resolved) {
        for (const tryExt of EXTENSIONS) {
          const candidate = resolve(absDir, imp + tryExt);
          if (existsSync(candidate) && statSync(candidate).isFile()) {
            resolvedTargets.push(candidate);
            break;
          }
        }
      }
    }

    if (!this.adj.has(source)) this.adj.set(source, new Set());
    for (const target of resolvedTargets) {
      this.adj.get(source).add(target);
    }

    for (const target of resolvedTargets) {
      if (!this.reverse.has(target)) this.reverse.set(target, new Set());
      this.reverse.get(target).add(source);
    }
  }

  async analyzeDirectory(rootPath) {
    const entries = await readdir(rootPath, { withFileTypes: true, recursive: true });
    for (const entry of entries) {
      if (entry.isFile()) {
        const ext = extname(entry.name);
        if (EXTENSIONS.has(ext)) {
          this.analyzeFile(join(entry.parentPath || entry.path, entry.name));
        }
      }
    }
  }

  getImpactCone(changedFilePath) {
    const resolved = resolve(changedFilePath);
    const visited = new Set();
    const queue = [resolved];
    while (queue.length > 0) {
      const node = queue.shift();
      if (visited.has(node)) continue;
      visited.add(node);
      const dependents = this.reverse.get(node);
      if (dependents) {
        for (const dep of dependents) {
          if (!visited.has(dep)) queue.push(dep);
        }
      }
    }
    return Array.from(visited).filter(f => f !== resolved);
  }

  getDependencies(filePath) {
    const resolved = resolve(filePath);
    const set = this.adj.get(resolved);
    if (!set) return [];
    return Array.from(set);
  }

  invalidate(filePath) {
    const resolved = resolve(filePath);
    this.adj.delete(resolved);
    this.reverse.delete(resolved);
    for (const [, targets] of this.adj) {
      targets.delete(resolved);
    }
    for (const [, sources] of this.reverse) {
      sources.delete(resolved);
    }
  }

  toJSON() {
    const adj = {};
    for (const [k, v] of this.adj) {
      adj[k] = Array.from(v);
    }
    const rev = {};
    for (const [k, v] of this.reverse) {
      rev[k] = Array.from(v);
    }
    return { adj, reverse: rev };
  }
}
