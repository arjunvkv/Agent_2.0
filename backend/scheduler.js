import crypto from 'crypto';
import { getDbSync, listScheduledTasks, updateScheduledTask } from './database.js';
import { taskManager } from './task-manager.js';

// In-memory map to track active background runs: taskId -> scheduledTaskId
const activeScheduledTasks = new Map();

/**
 * Helper to match a single cron field pattern against the current value.
 * Supports: *, list (,), step (/), and range (-) wildcards.
 */
function matchField(pattern, currentVal, minVal, maxVal) {
  const parts = pattern.split(',');
  for (const part of parts) {
    if (part === '*') {
      return true;
    }

    // Step wildcard: e.g., */5 or 1-10/2
    if (part.includes('/')) {
      const [rangePart, stepStr] = part.split('/');
      const step = parseInt(stepStr, 10);
      if (isNaN(step) || step <= 0) continue;

      let start, end;
      if (rangePart === '*') {
        start = minVal;
        end = maxVal;
      } else if (rangePart.includes('-')) {
        const [startStr, endStr] = rangePart.split('-');
        start = parseInt(startStr, 10);
        end = parseInt(endStr, 10);
      } else {
        start = parseInt(rangePart, 10);
        end = maxVal;
      }

      if (isNaN(start) || isNaN(end)) continue;

      if (currentVal >= start && currentVal <= end && (currentVal - start) % step === 0) {
        return true;
      }
      continue;
    }

    // Range wildcard: e.g., 1-5
    if (part.includes('-')) {
      const [startStr, endStr] = part.split('-');
      const start = parseInt(startStr, 10);
      const end = parseInt(endStr, 10);
      if (isNaN(start) || isNaN(end)) continue;
      if (currentVal >= start && currentVal <= end) {
        return true;
      }
      continue;
    }

    // Exact value match
    const num = parseInt(part, 10);
    if (!isNaN(num) && currentVal === num) {
      return true;
    }
  }
  return false;
}

/**
 * Validates a 5-field cron pattern against a specific Date.
 * Supported format: "minute hour day-of-month month day-of-week"
 */
export function cronMatches(cronPattern, date) {
  try {
    const fields = cronPattern.trim().split(/\s+/);
    if (fields.length !== 5) {
      return false;
    }

    const [minPattern, hourPattern, domPattern, monthPattern, dowPattern] = fields;

    const currentMin = date.getMinutes();
    const currentHour = date.getHours();
    const currentDom = date.getDate();
    const currentMonth = date.getMonth() + 1; // getMonth is 0-indexed
    const currentDow = date.getDay(); // 0 = Sunday, 6 = Saturday

    const minMatch = matchField(minPattern, currentMin, 0, 59);
    const hourMatch = matchField(hourPattern, currentHour, 0, 23);
    const domMatch = matchField(domPattern, currentDom, 1, 31);
    const monthMatch = matchField(monthPattern, currentMonth, 1, 12);

    // Support both 0 and 7 as Sunday in DOW field
    const dowMatch = currentDow === 0
      ? (matchField(dowPattern, 0, 0, 7) || matchField(dowPattern, 7, 0, 7))
      : matchField(dowPattern, currentDow, 0, 7);

    return minMatch && hourMatch && domMatch && monthMatch && dowMatch;
  } catch (err) {
    console.error(`[Scheduler] Error parsing cron pattern "${cronPattern}":`, err);
    return false;
  }
}

/**
 * Polling tick evaluated at each scheduler interval.
 */
async function tick() {
  const db = getDbSync();
  if (!db) {
    // DB not yet ready/initialized
    return;
  }

  try {
    const scheduledTasks = listScheduledTasks(db);
    const now = new Date();

    for (const task of scheduledTasks) {
      // Prevent running if the task has already run in the current minute
      if (task.last_run) {
        const lastRunDate = new Date(task.last_run);
        if (
          lastRunDate.getFullYear() === now.getFullYear() &&
          lastRunDate.getMonth() === now.getMonth() &&
          lastRunDate.getDate() === now.getDate() &&
          lastRunDate.getHours() === now.getHours() &&
          lastRunDate.getMinutes() === now.getMinutes()
        ) {
          continue; // Already run this minute
        }
      }

      // Check if the cron pattern is due to execute now
      if (cronMatches(task.cron, now)) {
        const taskId = `task_run_${crypto.randomUUID()}`;
        console.log(`[Scheduler] Triggering scheduled task "${task.name}" (Run ID: ${taskId})`);

        // Track active task mapping
        activeScheduledTasks.set(taskId, task.id);

        // Update DB status to 'running' and last_run to current timestamp
        try {
          updateScheduledTask(db, task.id, {
            last_run: now.getTime(),
            status: 'running'
          });
        } catch (dbErr) {
          console.error(`[Scheduler] Failed to update scheduled task DB record:`, dbErr);
        }

        // Trigger run via taskManager
        try {
          taskManager.runTask(taskId, task.name, task.command, task.project_id);
        } catch (runErr) {
          console.error(`[Scheduler] Failed to run task:`, runErr);
          activeScheduledTasks.delete(taskId);
          try {
            updateScheduledTask(db, task.id, { status: 'failed' });
          } catch (dbErr) {}
        }
      }
    }
  } catch (err) {
    console.error('[Scheduler] Error during polling tick:', err);
  }
}

// Register exit event listener on taskManager
taskManager.on('exit', ({ taskId, exitCode }) => {
  const scheduledTaskId = activeScheduledTasks.get(taskId);
  if (scheduledTaskId) {
    activeScheduledTasks.delete(taskId);

    const db = getDbSync();
    if (db) {
      try {
        const newStatus = exitCode === 0 ? 'idle' : 'failed';
        updateScheduledTask(db, scheduledTaskId, { status: newStatus });
        console.log(`[Scheduler] Task run ${taskId} completed with exit code ${exitCode}. Updated scheduled task status to ${newStatus}.`);
      } catch (dbErr) {
        console.error(`[Scheduler] Failed to update task status on exit:`, dbErr);
      }
    }
  }
});

let intervalId = null;

/**
 * Starts the scheduled task daemon with a periodic polling check.
 * @param {number} intervalMs Polling frequency in milliseconds (default: 10 seconds)
 */
export function startScheduler(intervalMs = 10000) {
  if (intervalId) {
    clearInterval(intervalId);
  }

  intervalId = setInterval(tick, intervalMs);
  console.log(`[Scheduler] Daemon initialized. Polling interval: ${intervalMs / 1000}s.`);
  
  // Run an initial tick immediately
  tick();

  return intervalId;
}
