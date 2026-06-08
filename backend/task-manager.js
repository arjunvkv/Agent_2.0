import { EventEmitter } from 'events';
import { spawn as cpSpawn, exec } from 'child_process';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { getDbSync, createBackgroundTask, updateBackgroundTask } from './database.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const logsDir = path.resolve(__dirname, '.proxima', 'task-logs');

let ptySpawn = null;
try {
  const pty = await import('node-pty');
  ptySpawn = pty.spawn;
} catch (err) {
  console.warn('[BackgroundTaskManager] node-pty import failed. Running with child_process fallback.', err.message);
}

export class BackgroundTaskManager extends EventEmitter {
  constructor() {
    super();
    this.activeTasks = new Map();
  }

  /**
   * Spawns a background task, creates database records, logs stdout/stderr to a file,
   * and handles process termination.
   * 
   * @param {string} id Unique identifier for the task (UUID/string)
   * @param {string} name Display name of the task
   * @param {string} command CLI command to execute
   * @param {string|null} projectId Associated project ID
   */
  runTask(id, name, command, projectId = null) {
    const db = getDbSync();
    if (!db) {
      console.warn('[BackgroundTaskManager] Database is not initialized.');
    }

    const logFilePath = path.join(logsDir, `${id}.log`);
    try {
      if (!fs.existsSync(logsDir)) {
        fs.mkdirSync(logsDir, { recursive: true });
      }
    } catch (err) {
      console.error('[BackgroundTaskManager] Failed to create task logs directory:', err);
    }

    const logStream = fs.createWriteStream(logFilePath, { flags: 'a', encoding: 'utf8' });

    let cwd = process.cwd();
    if (projectId && db) {
      try {
        const project = db.prepare('SELECT * FROM projects WHERE id = ?').get(projectId);
        if (project && project.path && fs.existsSync(project.path)) {
          cwd = project.path;
        }
      } catch (err) {
        console.error(`[BackgroundTaskManager] Failed to resolve project path for ID ${projectId}:`, err);
      }
    }

    let spawnedProcess = null;
    let type = null;
    let pid = null;

    try {
      if (ptySpawn) {
        const shell = process.env.COMSPEC || 'cmd.exe';
        const args = ['/c', command];
        spawnedProcess = ptySpawn(shell, args, {
          name: 'xterm-color',
          cols: 80,
          rows: 24,
          cwd,
          env: process.env
        });
        pid = spawnedProcess.pid;
        type = 'pty';
      } else {
        const isWin = process.platform === 'win32';
        const shell = isWin ? 'cmd.exe' : '/bin/sh';
        const args = isWin ? ['/c', command] : ['-c', command];
        spawnedProcess = cpSpawn(shell, args, {
          cwd,
          env: process.env,
          windowsHide: true
        });
        pid = spawnedProcess.pid;
        type = 'cp';
      }
    } catch (spawnError) {
      console.error(`[BackgroundTaskManager] Failed to spawn task ${id}:`, spawnError);

      try {
        logStream.write(`[Spawn Error]: ${spawnError.message}\n`);
        logStream.end();
      } catch (e) {}

      if (db) {
        try {
          createBackgroundTask(db, {
            id,
            project_id: projectId,
            name,
            command,
            status: 'failed',
            pid: null,
            logs_path: logFilePath
          });
          updateBackgroundTask(db, id, { exit_code: -1 });
        } catch (dbErr) {
          console.error(`[BackgroundTaskManager] Failed to update DB for failed spawn:`, dbErr);
        }
      }

      this.emit('exit', { taskId: id, exitCode: -1, status: 'failed' });
      return;
    }

    const taskInfo = {
      id,
      name,
      command,
      projectId,
      process: spawnedProcess,
      type,
      logStream,
      logFilePath,
      killedManually: false,
      cleanedUp: false
    };

    this.activeTasks.set(id, taskInfo);
    this.emit('spawn', { taskId: id, pid });

    if (db) {
      try {
        createBackgroundTask(db, {
          id,
          project_id: projectId,
          name,
          command,
          status: 'running',
          pid,
          logs_path: logFilePath
        });
      } catch (dbErr) {
        console.error(`[BackgroundTaskManager] Failed to insert task into database:`, dbErr);
      }
    }

    const handleData = (chunk) => {
      const dataStr = chunk.toString();
      try {
        logStream.write(dataStr);
      } catch (writeErr) {
        console.error(`[BackgroundTaskManager] Failed to write data to log file for task ${id}:`, writeErr);
      }
      this.emit('data', { taskId: id, data: dataStr });
    };

    if (type === 'pty') {
      spawnedProcess.onData(handleData);
      spawnedProcess.onExit(({ exitCode }) => {
        this._cleanupTask(id, exitCode);
      });
    } else {
      if (spawnedProcess.stdout) {
        spawnedProcess.stdout.on('data', handleData);
      }
      if (spawnedProcess.stderr) {
        spawnedProcess.stderr.on('data', handleData);
      }
      spawnedProcess.on('exit', (exitCode) => {
        this._cleanupTask(id, exitCode ?? -1);
      });
      spawnedProcess.on('error', (err) => {
        try {
          logStream.write(`\n[Process Error]: ${err.message}\n`);
        } catch (e) {}
        this._cleanupTask(id, -1, 'failed');
      });
    }
  }

  killTask(id) {
    const task = this.activeTasks.get(id);
    if (!task) {
      console.warn(`[BackgroundTaskManager] Task ${id} not found in active tasks.`);
      return false;
    }

    task.killedManually = true;

    if (task.type === 'pty') {
      try {
        task.process.kill();
      } catch (err) {
        console.error(`[BackgroundTaskManager] Failed to kill pty task ${id}:`, err);
      }
    } else {
      const pid = task.process.pid;
      if (process.platform === 'win32' && pid) {
        exec(`taskkill /F /T /PID ${pid}`, (err) => {
          if (err) {
            console.warn(`[BackgroundTaskManager] taskkill failed for pid ${pid}, falling back to process.kill():`, err.message);
            try {
              task.process.kill();
            } catch (e) {}
          }
        });
      } else {
        try {
          task.process.kill();
        } catch (err) {
          console.error(`[BackgroundTaskManager] Failed to kill child process task ${id}:`, err);
        }
      }
    }

    this._cleanupTask(id, -1, 'killed');
    return true;
  }

  getTaskLogs(id) {
    const logFilePath = path.join(logsDir, `${id}.log`);
    try {
      if (fs.existsSync(logFilePath)) {
        return fs.readFileSync(logFilePath, 'utf8');
      }
      return '';
    } catch (err) {
      console.error(`[BackgroundTaskManager] Failed to read logs for task ${id}:`, err);
      return '';
    }
  }

  _cleanupTask(id, exitCode, forcedStatus = null) {
    const task = this.activeTasks.get(id);
    if (!task || task.cleanedUp) return;
    task.cleanedUp = true;

    const status = forcedStatus || (task.killedManually ? 'killed' : (exitCode === 0 ? 'completed' : 'failed'));

    try {
      task.logStream.write(`\n[Process exited. Status: ${status}, Exit Code: ${exitCode}]\n`);
    } catch (err) {}

    try {
      task.logStream.end();
    } catch (err) {}

    const db = getDbSync();
    if (db) {
      try {
        updateBackgroundTask(db, id, { status, exit_code: exitCode });
      } catch (dbErr) {
        console.error(`[BackgroundTaskManager] Failed to update task ${id} status in database:`, dbErr);
      }
    }

    this.activeTasks.delete(id);

    this.emit('exit', { taskId: id, exitCode, status });
  }
}

export const taskManager = new BackgroundTaskManager();
export default taskManager;