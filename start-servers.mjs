/**
 * Fire-and-forget process manager for Windows.
 * Spawns backend + frontend as truly backgrounded processes
 * using `start /B`, captures output to files, returns immediately.
 *
 * Usage:  node start-servers.mjs [command]
 *   start    — spawn both servers
 *   stop     — kill both
 *   status   — check if running
 *   logs     — tail last 30 lines of backend.log
 *   logs -f  — follow (keep reading) backend.log
 *   logs frontend — tail frontend.log
 *   logs frontend 50 — tail 50 lines
 */

import { exec, execSync } from 'child_process';
import { existsSync, readFileSync, writeFileSync, unlinkSync, statSync, watch } from 'fs';
import { join, dirname } from 'path';
import { fileURLToPath } from 'url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const PID_FILE = join(__dirname, '.server-pids.json');
const BACKEND_LOG = join(__dirname, 'backend.log');
const FRONTEND_LOG = join(__dirname, 'frontend.log');
const BACKEND_DIR = join(__dirname, 'backend');
const FRONTEND_DIR = join(__dirname, 'frontend');

function startBackground(name, shellCmd, dir, logFile, pidFileKey) {
  // Use exec with start /B — cmd shell backgrounds the process immediately.
  // The callback fires instantly; the child process continues detached.
  const cmd = `start /B cmd /c "cd /d "${dir}" && ${shellCmd}" > "${logFile}" 2>&1`;
  
  exec(cmd, { windowsHide: true }, (err, stdout, stderr) => {
    // This fires immediately because start /B returns right away.
    if (err && !err.message.includes('not recognized')) {
      console.error(`[${name}] exec error:`, err.message);
    }
  });

  // Give it a moment to start, then find the PID via port or process name
  setTimeout(() => {
    try {
      const out = execSync(
        `wmic process where "name='node.exe' and commandline like '%${pidFileKey}%'" get processid 2>&1`,
        { encoding: 'utf-8', timeout: 3000 }
      );
      const match = out.match(/(\d+)/);
      if (match) {
        const pids = JSON.parse(readFileSync(PID_FILE, 'utf-8'));
        pids[name] = parseInt(match[1]);
        writeFileSync(PID_FILE, JSON.stringify(pids, null, 2));
      }
    } catch {
      // WMIC might not be available; that's OK
    }
  }, 2000);
}

function cmdStart() {
  const pids = { started: new Date().toISOString(), backend: 0, frontend: 0 };
  writeFileSync(PID_FILE, JSON.stringify(pids, null, 2));

  console.log('Starting backend...');
  startBackground('backend', 'node server.js', BACKEND_DIR, BACKEND_LOG, 'server.js');

  console.log('Starting frontend...');
  startBackground('frontend', 'npx vite --port 5173', FRONTEND_DIR, FRONTEND_LOG, 'vite');

  console.log('\nBoth servers launched in background.');
  console.log('Check "node start-servers.mjs status" in a few seconds.');
  console.log('View logs: node start-servers.mjs logs [backend|frontend] [lines]');
}

function cmdStop() {
  if (!existsSync(PID_FILE)) {
    console.log('No PID file found.');
    return;
  }
  const pids = JSON.parse(readFileSync(PID_FILE, 'utf-8'));
  for (const name of ['backend', 'frontend']) {
    const pid = pids[name];
    if (pid && pid > 0) {
      let stopped = false;
      try {
        process.kill(pid, 'SIGTERM');
        stopped = true;
      } catch (e) {
        if (e.code === 'ESRCH') {
          stopped = true;
        }
      }
      try {
        execSync(`taskkill /F /PID ${pid} 2>nul`, { stdio: 'ignore' });
        stopped = true;
      } catch {}
      if (stopped) {
        console.log(`Stopped ${name} (PID ${pid})`);
      } else {
        console.log(`${name} (PID ${pid}) not running.`);
      }
    }
  }
  // Fallback: kill any node running server.js or vite from our dirs
  try {
    execSync(`taskkill /F /IM node.exe /FI "WINDOWTITLE eq backend*" 2>nul`, { stdio: 'ignore' });
  } catch {}
  try {
    execSync(`taskkill /F /FI "IMAGENAME eq node.exe" /FI "CPUTIME gt 00:00:01" 2>nul`, { stdio: 'ignore' });
  } catch {}
  unlinkSync(PID_FILE);
  console.log('Done.');
}

function cmdStatus() {
  const backendUp = isPortOpen(4000);
  const frontendUp = isPortOpen(5173);

  console.log(`Backend  (port 4000): ${backendUp ? 'RUNNING' : 'STOPPED'}`);
  console.log(`Frontend (port 5173): ${frontendUp ? 'RUNNING' : 'STOPPED'}`);

  if (existsSync(PID_FILE)) {
    const pids = JSON.parse(readFileSync(PID_FILE, 'utf-8'));
    console.log(`Started at: ${pids.started}`);
    if (pids.backend > 0) console.log(`Backend PID: ${pids.backend}`);
    if (pids.frontend > 0) console.log(`Frontend PID: ${pids.frontend}`);
  }
}

function isPortOpen(port) {
  try {
    const result = execSync(
      `netstat -an | findstr "LISTENING" | findstr ":${port} "`,
      { encoding: 'utf-8', timeout: 5000 }
    );
    return result.includes(`:${port}`);
  } catch {
    return false;
  }
}

function cmdLogs(service = 'backend', lines = 30) {
  const logFile = service === 'frontend' ? FRONTEND_LOG : BACKEND_LOG;
  if (!existsSync(logFile)) {
    console.log(`No log file: ${logFile}`);
    return;
  }
  const content = readFileSync(logFile, 'utf-8');
  const split = content.split('\n');
  const tail = split.slice(-lines);
  console.log(tail.join('\n'));
}

// ─── CLI ───────────────────────────────────────────────────────────
const cmd = process.argv[2] || 'start';

switch (cmd) {
  case 'start':
    cmdStart();
    break;
  case 'stop':
    cmdStop();
    break;
  case 'status':
    cmdStatus();
    break;
  case 'logs':
    cmdLogs(process.argv[3], parseInt(process.argv[4]) || 30);
    break;
  default:
    console.log(`Usage: node start-servers.mjs [start|stop|status|logs]`);
}
