/**
 * Proxima IDE — Terminal Pool
 *
 * Manages terminal instances for executing shell commands.
 * Uses node-pty when available (real PTY), falls back to
 * basic child_process in headless environments.
 *
 * In headless mode (no TTY), child_process.spawn can hang.
 * We detect this and use execSync-based dummy terminals instead.
 */

import { spawn as ptySpawn } from 'node-pty';
import { execSync } from 'child_process';

const IS_HEADLESS = !process.stdin.isTTY && !process.env.TERM;

/**
 * Create a basic terminal that runs commands via execSync.
 * Simulates the PTY interface for headless environments.
 */
function createCpTerminal(shell) {
  let buffer = '';
  const term = {
    pid: -1,
    _inUse: false,
    write(data) {
      // Run a single command synchronously and capture output
      try {
        const cmd = data
          .split(/\r?\n/)
          .map(line => line.trim())
          .filter(Boolean)
          .join(' && ');

        if (!cmd) return;

        const result = execSync(cmd, {
          shell,
          timeout: 30000,
          maxBuffer: 1024 * 1024,
          windowsHide: true,
        });
        buffer += result.toString();
      } catch (e) {
        buffer += e.stdout?.toString() || '';
        buffer += e.stderr?.toString() || '';
        buffer += `\n[exit code: ${e.status}]\n`;
      }
    },
    kill() {},
    onData() {},
    resize() {},
  };
  Object.defineProperty(term, '_buffer', {
    get() { return buffer; },
    set(val) { buffer = val; },
    enumerable: true,
  });
  return term;
}

/**
 * Create a node-pty terminal.
 */
function createPtyTerminal(shell, options) {
  const pty = ptySpawn(shell, [], options);
  let buffer = '';
  pty.onData((data) => { buffer += data; });
  pty._buffer = buffer;
  pty._inUse = false;
  return pty;
}

export class TerminalPool {
  constructor(shell = process.env.SHELL || (process.platform === 'win32' ? 'cmd.exe' : 'bash'), maxSize = 3) {
    this.shell = shell;
    this.maxSize = maxSize;
    this.pool = [];
    this._usePty = !IS_HEADLESS;
  }

  init() {
    if (this.pool.length > 0) return;
    // Don't prewarm in headless mode — create terminals lazily
    if (this._usePty) {
      try {
        while (this.pool.length < this.maxSize) {
          this.pool.push(createPtyTerminal(this.shell, {
            name: 'xterm-color',
            cols: 80,
            rows: 24,
            handleFlowControl: false,
          }));
        }
      } catch (err) {
        console.warn(`[TerminalPool] PTY init failed (${err.message}), using execSync fallback`);
        this._usePty = false;
      }
    }
    if (!this._usePty) {
      console.log('[TerminalPool] Headless mode — using execSync-based terminals');
    }
  }

  acquire() {
    // Find an available terminal
    let term = this.pool.find(t => !t._inUse);

    // If none available and we have capacity, create a new one
    if (!term && this.pool.length < this.maxSize) {
      if (this._usePty) {
        try {
          term = createPtyTerminal(this.shell, {
            name: 'xterm-color',
            cols: 80,
            rows: 24,
            handleFlowControl: false,
          });
          this.pool.push(term);
        } catch {
          term = null;
        }
      }
      if (!term) {
        term = createCpTerminal(this.shell);
        this.pool.push(term);
      }
    }

    // If still none, reuse first one
    if (!term && this.pool.length > 0) {
      term = this.pool[0];
    }

    // Last resort: create a new CP terminal
    if (!term) {
      term = createCpTerminal(this.shell);
      this.pool.push(term);
    }

    term._inUse = true;
    term._buffer = '';
    return term;
  }

  release(pty) {
    if (!pty) return;
    pty._inUse = false;
  }

  destroy() {
    for (const pty of this.pool) {
      try { pty.kill(); } catch {}
    }
    this.pool = [];
  }
}
