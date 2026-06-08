import express from 'express';
import { createServer } from 'http';
import { WebSocketServer } from 'ws';
import axios from 'axios';
import chokidar from 'chokidar';
import { randomUUID } from 'crypto';
import { existsSync, readFileSync } from 'fs';
import { resolve as resolvePath, extname } from 'path';

import { CompressibleSession } from './dynamic-memory.js';
import { CodebaseGraph } from './dependency-graph.js';
import { RemembranceEngine } from './remembrance-engine.js';
import { TerminalPool } from './terminal-pool.js';
import { getDatabase, closeDatabase } from './database.js';
import { createStreamBridge, encodeWsMessage, decodeWsMessage } from './stream-parser.js';
import { startScheduler } from './scheduler.js';
import { taskManager } from './task-manager.js';
import { exec } from 'child_process';
import { scanProject } from './project-scanner.js';
import { extractFileChanges, applyFileChanges } from './response-parser.js';
import {
  getDbSync,
  createProject,
  listProjects,
  deleteProject,
  createScheduledTask,
  listScheduledTasks,
  deleteScheduledTask,
  listBackgroundTasks,
  deleteBackgroundTask,
  listSessions,
  createSession
} from './database.js';

const PORT = 4000;
const PROXIMA_WS = 'ws://127.0.0.1:3210/ws';
const PROXIMA_API = 'http://127.0.0.1:3210/v1/chat/completions';

const app = express();
app.use(express.json({ limit: '10mb' }));

// Enable CORS for frontend requests
app.use((req, res, next) => {
  res.header('Access-Control-Allow-Origin', '*');
  res.header('Access-Control-Allow-Headers', 'Origin, X-Requested-With, Content-Type, Accept, Authorization');
  res.header('Access-Control-Allow-Methods', 'GET, POST, PUT, DELETE, OPTIONS');
  if (req.method === 'OPTIONS') {
    return res.sendStatus(200);
  }
  next();
});

function getErrorMessage(err) {
  const target = (err && err.cause) ? err.cause : err;
  if (target instanceof AggregateError && target.errors && target.errors.length > 0) {
    return target.errors.map(e => e.message).join(', ');
  }
  if (target && target.errors && Array.isArray(target.errors) && target.errors.length > 0) {
    return target.errors.map(e => e.message).join(', ');
  }
  return err ? (err.message || err.toString()) : 'Unknown error';
}

const server = createServer(app);

const sessions = new Map();
const graph = new CodebaseGraph();
let db = null;
let remembrance = null;
let terminalPool = null;
let fileWatcher = null;

// Lazy init — called after database is ready
function initCore(readyDb) {
  db = readyDb;
  remembrance = new RemembranceEngine(db);
  terminalPool = new TerminalPool();
  terminalPool.init();
}

// ─── WebSocket (main frontend<->backend) ──────────────────────────────

const wss = new WebSocketServer({ server });

// Stream background task execution events to connected UI clients
taskManager.on('spawn', ({ taskId, pid }) => {
  const msg = encodeWsMessage(0x08, JSON.stringify({ taskId, pid }));
  wss.clients.forEach((client) => {
    if (client.readyState === 1) client.send(msg);
  });
});

taskManager.on('data', ({ taskId, data }) => {
  const msg = encodeWsMessage(0x09, JSON.stringify({ taskId, data }));
  wss.clients.forEach((client) => {
    if (client.readyState === 1) client.send(msg);
  });
});

taskManager.on('exit', ({ taskId, exitCode, status }) => {
  const msg = encodeWsMessage(0x0A, JSON.stringify({ taskId, exitCode, status }));
  wss.clients.forEach((client) => {
    if (client.readyState === 1) client.send(msg);
  });
});

wss.on('connection', (ws) => {
  console.log('[WebSocket] Client connected');
  ws._alive = true;

  ws.on('pong', () => { ws._alive = true; });

  ws.on('message', async (raw) => {
    const { type, payload } = decodeWsMessage(raw);
    console.log('[WebSocket] Received frame:', type, 'payload:', payload.slice(0, 200));

    if (type === 0x03) {
      ws.send(encodeWsMessage(0x03, 'pong'));
      return;
    }

    let msg;
    try { msg = JSON.parse(payload); } catch {
      ws.send(encodeWsMessage(0x05, JSON.stringify({ error: 'Invalid JSON' })));
      return;
    }

    try {
      switch (msg.type) {
        case 'TRIGGER_TASK':
          await handleTriggerTask(ws, msg);
          break;
        case 'COMMIT_FILE':
          await handleCommitFile(ws, msg);
          break;
        case 'DELETE_SESSION':
          await handleDeleteSession(ws, msg);
          break;
        default:
          ws.send(encodeWsMessage(0x05, JSON.stringify({ error: `Unknown action: ${msg.type}` })));
      }
    } catch (err) {
      console.error('[WebSocket message handler error]', err);
      ws.send(encodeWsMessage(0x05, JSON.stringify({ error: getErrorMessage(err) })));
    }
  });

  ws.on('close', () => {});
});

// ─── Action Handlers ──────────────────────────────────────────────────

async function handleTriggerTask(ws, { sessionId, filePath, prompt, projectPath }) {
  // ── 1. Load / init session ─────────────────────────────────────────
  let session = sessions.get(sessionId);
  if (!session) {
    session = new CompressibleSession(db, sessionId);
    session.load();
    sessions.set(sessionId, session);
  }
  await session.append('user', prompt);

  // Resolve active project path — use what frontend sent, or auto-detect from DB
  let activeProjectPath = (projectPath && existsSync(projectPath)) ? projectPath : null;
  if (!activeProjectPath && db) {
    try {
      const projects = listProjects(db);
      if (projects && projects.length > 0) {
        // Prefer the most recently added project that exists on disk
        const found = projects.find(p => p.path && existsSync(p.path));
        if (found) {
          activeProjectPath = found.path;
          console.log(`[Agent] Auto-detected project path from DB: ${activeProjectPath}`);
        }
      }
    } catch (e) {
      console.warn('[Agent] Could not auto-detect project path:', e.message);
    }
  }

  // We will build a temporary message history for this tool loop
  const messages = [];

  // System Prompt containing the tool docs
  const systemPrompt = [
    '## ROLE',
    'You are an expert AI developer embedded in a local IDE. You have direct read/write access to the codebase and shell execution.',
    'Your goal is to solve the user\'s request by analyzing the project files, making precise changes, and running verification tests.',
    '',
    '## MARKDOWN COMMAND FORMATTING',
    'To inspect or modify files, or to run terminal commands, write one of the following exact markdown blocks. The IDE will execute it and display the results in the next turn. Output only ONE markdown command block per message, and stop generating text immediately after the block.',
    '',
    '### 1. list_files',
    'List all files in the project recursively.',
    'Format:',
    '```list_files',
    '```',
    '',
    '### 2. search_codebase',
    'Search for query text across all files.',
    'Format:',
    '```search_codebase: keyword_to_search',
    '```',
    '',
    '### 3. read_file',
    'Read the content of an existing file (relative path).',
    'Format:',
    '```read_file: relative/path/to/file.ext',
    '```',
    '',
    '### 4. edit_file',
    'Make precise edits to an existing file using search/replace diff blocks. Do not write the full file, only the changes.',
    'Format:',
    '```edit_file: relative/path/to/file.ext',
    '<<<<<<< SEARCH',
    '[exact code lines in the file to replace]',
    '=======',
    '[new code lines to write]',
    '>>>>>>> REPLACE',
    '```',
    '',
    '### 5. create_file',
    'Create a new file with content.',
    'Format:',
    '```create_file: relative/path/to/file.ext',
    '[full content of the new file]',
    '```',
    '',
    '### 6. run_command',
    'Run a shell command in the project root and returns stdout/stderr.',
    'Format:',
    '```run_command: npm run build',
    '```',
    '',
    '## SOLVING WORKFLOW',
    'Follow these steps in order. NEVER skip step 1 or 2.',
    '',
    '### Step 1 — ALWAYS read relevant files FIRST (mandatory)',
    'Before answering ANY question about a file, class, function, or module — even if you think you know the answer — you MUST call read_file on it first.',
    'Examples:',
    '- User asks "what does task-manager.js do?" → immediately call: ```read_file: backend/task-manager.js```',
    '- User asks "why does the login fail?" → call read_file on the auth module first',
    '- User asks "explain the database schema" → call read_file on database.js first',
    'If the file path is unknown, call list_files first, then read the relevant file.',
    'Do NOT answer from memory or inference. Always verify with actual file content.',
    '',
    '### Step 2 — Understand before acting',
    'After reading, analyze the code. If you need to understand dependencies, call read_file on those too.',
    '',
    '### Step 3 — Implement changes',
    'Use edit_file for precise search/replace edits to existing files, or create_file for new files.',
    'Never rewrite entire files unless explicitly asked.',
    '',
    '### Step 4 — Verify',
    'Run a command (e.g. npm run build, npm test) via run_command to confirm no errors were introduced.',
    '',
    '### Step 5 — Conclude',
    'Summarize what you found or changed. Be specific about file names and line numbers.',
    '',
    '## RULES',
    '- Output EXACTLY ONE markdown command block per message, then stop.',
    '- Never guess file contents. Always use read_file to verify.',
    '- If tools are unavailable (no project selected), say so immediately and ask the user to select a project.',
  ].join('\n');

  messages.push({ role: 'system', content: systemPrompt });

  // Add initial project context (file tree) to kickstart the agent
  if (activeProjectPath) {
    try {
      ws.send(encodeWsMessage(0x06, 'scanning'));
      const { fileTree } = scanProject(activeProjectPath, filePath || null);
      messages.push({
        role: 'system',
        content: `## Initial Codebase Structure:\n\`\`\`\n${fileTree}\n\`\`\`\n(Use tools like read_file, search_codebase, edit_file to explore and edit this project.)`
      });
    } catch (scanErr) {
      console.error('[Agent] Scan error:', scanErr.message);
    }
  }

  // Load conversation history (previous logs)
  const sessionHistory = session.getOptimizedPayload();
  if (Array.isArray(sessionHistory)) {
    messages.push(...sessionHistory);
  } else if (sessionHistory) {
    messages.push({ role: 'user', content: sessionHistory });
  }

  // Function to stream chunks of text to client, matching thinking patterns
  function streamTextToClient(fullText) {
    const CHUNK = 80;
    for (let i = 0; i < fullText.length; i += CHUNK) {
      const chunk = fullText.slice(i, i + CHUNK);
      const thinkMatch = chunk.match(/<thinking>([\s\S]*?)<\/thinking>/);
      if (thinkMatch) {
        const before = chunk.slice(0, thinkMatch.index);
        const think = thinkMatch[1];
        const after = chunk.slice(thinkMatch.index + thinkMatch[0].length);
        if (before) ws.send(encodeWsMessage(0x01, before));
        if (think) ws.send(encodeWsMessage(0x02, think));
        if (after) ws.send(encodeWsMessage(0x01, after));
      } else {
        ws.send(encodeWsMessage(0x01, chunk));
      }
    }
  }

  const MAX_STEPS = 8;
  let accumulatedFullResponse = '';

  ws.send(encodeWsMessage(0x06, 'generating'));

  for (let step = 1; step <= MAX_STEPS; step++) {
    console.log(`[Agent Loop] Step ${step}/${MAX_STEPS}`);

    // Call completions endpoint
    let responseText = '';
    try {
      console.log(`[Agent Loop] Sending ${messages.length} messages to Proxima API...`);
      const resp = await axios.post(PROXIMA_API, {
        model: 'chatgpt',
        messages: messages,
        stream: false,
      }, { timeout: 180000 });

      console.log('[Agent Loop] Raw Proxima API Response:', JSON.stringify(resp.data, null, 2));

      const choices = resp.data.choices || [];
      responseText = (choices[0]?.message?.content || '').trim();
    } catch (err) {
      console.error('[Agent Loop] API Call failed:', err.message);
      ws.send(encodeWsMessage(0x05, JSON.stringify({ error: `LLM API Error: ${getErrorMessage(err)}` })));
      break;
    }

    if (!responseText) {
      responseText = '⚠️ Agent returned empty response.';
      streamTextToClient(responseText + '\n');
      accumulatedFullResponse += responseText + '\n';
      break;
    }

    // Stream the assistant response to client
    streamTextToClient(responseText + '\n');
    accumulatedFullResponse += responseText + '\n';

    // Append assistant response to messages history
    messages.push({ role: 'assistant', content: responseText });

    // Parse for tool calls using new Markdown Command Formatting regex
    const toolMatch = responseText.match(/```(list_files|search_codebase|read_file|edit_file|create_file|run_command)(?::\s*([^\n]+))?(?:\r?\n([\s\S]*?))?\r?\n?```/);
    if (!toolMatch) {
      console.log(`[Agent Loop] No command block called in step ${step}. Ending loop.`);
      break;
    }

    const toolName = toolMatch[1];
    const toolHeaderParam = (toolMatch[2] || '').trim();
    const toolBodyParam = (toolMatch[3] || '').trim();

    // Stream tool execution info to frontend
    const statusMsg = `\n\n⚙️ **[Agent Status]** Running command: \`${toolName}\`...\n`;
    streamTextToClient(statusMsg);
    accumulatedFullResponse += statusMsg;

    let toolResult = '';
    try {
      if (!activeProjectPath) {
        throw new Error('No project path is active. File and terminal command blocks are disabled.');
      }

      switch (toolName) {
        case 'list_files': {
          const { list_files } = await import('./agent-tools.js');
          toolResult = list_files(activeProjectPath);
          break;
        }
        case 'search_codebase': {
          const { search_codebase } = await import('./agent-tools.js');
          let query = toolHeaderParam || toolBodyParam;
          const queryMatch = query.match(/^query:\s*(.*)/i);
          if (queryMatch) query = queryMatch[1].trim();
          toolResult = search_codebase(activeProjectPath, query);
          break;
        }
        case 'read_file': {
          const { read_file } = await import('./agent-tools.js');
          let path = toolHeaderParam || toolBodyParam;
          const pathMatch = path.match(/^path:\s*(.*)/i);
          if (pathMatch) path = pathMatch[1].trim();
          path = path.replace(/^['"`]|['"`]$/g, '');
          toolResult = read_file(activeProjectPath, path);
          break;
        }
        case 'create_file': {
          const { create_file } = await import('./agent-tools.js');
          let path = toolHeaderParam;
          const pathMatch = path.match(/^path:\s*(.*)/i);
          if (pathMatch) path = pathMatch[1].trim();
          path = path.replace(/^['"`]|['"`]$/g, '');
          toolResult = create_file(activeProjectPath, path, toolBodyParam);
          break;
        }
        case 'edit_file': {
          const { edit_file } = await import('./agent-tools.js');
          let path = toolHeaderParam;
          const pathMatch = path.match(/^path:\s*(.*)/i);
          if (pathMatch) path = pathMatch[1].trim();
          path = path.replace(/^['"`]|['"`]$/g, '');
          toolResult = edit_file(activeProjectPath, path, toolBodyParam);

          // Tell frontend about file edit events so file tree changes flash
          ws.send(encodeWsMessage(0x04, JSON.stringify([
            { path, event: 'change', timestamp: Date.now() }
          ])));

          // Re-analyze changed file in dependency graph
          try { graph.analyzeFile(resolvePath(activeProjectPath, path)); } catch {}
          break;
        }
        case 'run_command': {
          const { run_command } = await import('./agent-tools.js');
          const command = toolHeaderParam || toolBodyParam;
          toolResult = await run_command(activeProjectPath, command);
          break;
        }
        default:
          throw new Error(`Unknown command block: ${toolName}`);
      }
    } catch (err) {
      toolResult = `Error running command block \`${toolName}\`: ${err.message}`;
    }

    // Stream tool result back to client
    const resultMsg = `\n📥 **[Result]**\n${toolResult}\n\n`;
    streamTextToClient(resultMsg);
    accumulatedFullResponse += resultMsg;

    // Append tool result to messages history for the next iteration
    messages.push({
      role: 'user',
      content: `[RESULT]\nExecution output for ${toolName}:\n${toolResult}`
    });
  }

  // Done signal
  ws.send(encodeWsMessage(0x07, ''));

  // Commit history to database
  if (accumulatedFullResponse) {
    remembrance.commit(sessionId, `Task: ${prompt.slice(0, 80)}`, filePath ? [filePath] : [], '');
    await session.append('assistant', accumulatedFullResponse);
  }
}

async function handleCommitFile(ws, { sessionId, filePath, content }) {
  const { writeFile } = await import('fs/promises');
  await writeFile(filePath, content, 'utf-8');

  graph.analyzeFile(filePath);

  let session = sessions.get(sessionId);
  if (session) {
    await session.append('assistant', `Committed ${filePath}`);
  }

  remembrance.commit(sessionId, `Committed ${filePath}`, [filePath], 'File write operation');

  ws.send(encodeWsMessage(0x03, JSON.stringify({ status: 'committed', path: filePath })));
}

async function handleDeleteSession(ws, { sessionId }) {
  const session = sessions.get(sessionId);
  if (session) {
    session.destroy();
    sessions.delete(sessionId);
  } else {
    const tmp = new CompressibleSession(db, sessionId);
    tmp.destroy();
  }
  remembrance.db.prepare('DELETE FROM remembrance WHERE session_id = ?').run(sessionId);
  ws.send(encodeWsMessage(0x03, JSON.stringify({ status: 'deleted', sessionId })));
}

// ─── Express Routes ───────────────────────────────────────────────────

app.get('/health', (req, res) => {
  res.json({ status: 'ok' });
});

app.post('/api/generate-plan', async (req, res) => {
  const { prompt, files = [] } = req.body;
  if (!prompt) return res.status(400).json({ error: 'prompt is required' });

  try {
    const userPrompt = [
      `Plan the following task: ${prompt}`,
      `Relevant files: ${files.join(', ')}`,
      `Generate a step-by-step execution plan as a JSON object matching this exact schema:`,
      `{ "steps": [{ "step": 1, "path": "file.js", "instruction": "do X", "status": "pending" }] }`,
      `CRITICAL: Respond with valid JSON only. Do NOT include any explanations, markdown headers, or surrounding text. The response must start with '{' and end with '}'.`
    ].join('\n');

    const resp = await axios.post(PROXIMA_API, {
      model: 'all',
      messages: [
        { role: 'system', content: 'You are a planning agent. Generate a step-by-step execution plan as JSON matching the requested schema.' },
        { role: 'user', content: userPrompt },
      ],
      stream: false,
    }, { timeout: 30000 });

    const text = resp.data?.choices?.[0]?.message?.content || '{}';
    console.log('[/api/generate-plan LLM raw response]:', text);

    let cleanText = text;
    const jsonBlockMatch = text.match(/```json\s*([\s\S]*?)\s*```/);
    if (jsonBlockMatch) {
      cleanText = jsonBlockMatch[1];
    } else {
      const start = text.indexOf('{');
      const end = text.lastIndexOf('}');
      if (start !== -1 && end !== -1 && end > start) {
        cleanText = text.substring(start, end + 1);
      }
    }
    console.log('[/api/generate-plan cleaned response]:', cleanText.trim());

    let plan;
    try {
      plan = JSON.parse(cleanText.trim());
    } catch (parseErr) {
      console.warn('[/api/generate-plan] JSON parsing failed, falling back to unstructured single-step plan:', parseErr.message);
      plan = {
        steps: [
          {
            step: 1,
            path: files[0] || 'workspace',
            instruction: text,
            status: 'pending'
          }
        ]
      };
    }

    res.json({ prompt, steps: plan.steps || [] });
  } catch (err) {
    console.error('[/api/generate-plan error]', err);
    res.status(500).json({ error: getErrorMessage(err) });
  }
});

app.post('/api/execute-step', async (req, res) => {
  const { step } = req.body;
  if (!step) return res.status(400).json({ error: 'step is required' });

  try {
    const term = terminalPool.acquire();
    term.write(`${step.instruction}\n`);

    await new Promise((r) => setTimeout(r, 2000));

    const output = term._buffer || '';
    terminalPool.release(term);

    res.json({ step, output: output.slice(0, 5000) });
  } catch (err) {
    console.error('[/api/execute-step error]', err);
    res.status(500).json({ error: getErrorMessage(err) });
  }
});

app.delete('/api/session/:id', (req, res) => {
  const { id } = req.params;
  const session = sessions.get(id);
  if (session) {
    session.destroy();
    sessions.delete(id);
  } else {
    const tmp = new CompressibleSession(db, id);
    tmp.destroy();
  }
  remembrance.db.prepare('DELETE FROM remembrance WHERE session_id = ?').run(id);
  res.json({ status: 'deleted', sessionId: id });
});

// ─── Sessions Listing, Loading, and Creation ──────────────────────────
app.get('/api/sessions', (req, res) => {
  try {
    const dbInstance = getDbSync();
    if (!dbInstance) return res.status(500).json({ error: 'Database not initialized' });
    res.json(listSessions(dbInstance));
  } catch (err) {
    res.status(500).json({ error: getErrorMessage(err) });
  }
});

app.get('/api/sessions/:id', (req, res) => {
  const { id } = req.params;
  try {
    const dbInstance = getDbSync();
    if (!dbInstance) return res.status(500).json({ error: 'Database not initialized' });

    let session = sessions.get(id);
    if (!session) {
      session = new CompressibleSession(dbInstance, id);
      const loaded = session.load();
      if (!loaded) return res.status(404).json({ error: 'Session not found' });
      sessions.set(id, session);
    }

    res.json({ id, summary: session.summary, logs: session.logs, created_at: session.created_at });
  } catch (err) {
    res.status(500).json({ error: getErrorMessage(err) });
  }
});

app.post('/api/sessions', (req, res) => {
  const { id, summary } = req.body;
  const targetId = id || `session_${randomUUID()}`;
  try {
    const dbInstance = getDbSync();
    if (!dbInstance) return res.status(500).json({ error: 'Database not initialized' });

    const sessionObj = createSession(dbInstance, targetId, summary || 'Fresh session started.');
    const session = new CompressibleSession(dbInstance, targetId);
    session.load();
    sessions.set(targetId, session);

    res.json(sessionObj);
  } catch (err) {
    res.status(500).json({ error: getErrorMessage(err) });
  }
});

// ─── Git Diff Route ───────────────────────────────────────────────────
app.get('/api/git/diff', (req, res) => {
  exec('git diff --numstat', (err, stdout, stderr) => {
    if (err) {
      return res.json({ files: [], summary: { added: 0, deleted: 0, totalFiles: 0 } });
    }

    const files = [];
    let totalAdded = 0;
    let totalDeleted = 0;

    const lines = stdout.trim().split('\n');
    for (const line of lines) {
      if (!line.trim()) continue;
      const parts = line.split(/\s+/);
      if (parts.length >= 3) {
        const added = parseInt(parts[0], 10) || 0;
        const deleted = parseInt(parts[1], 10) || 0;
        const filePath = parts[2];
        files.push({ path: filePath, added, deleted });
        totalAdded += added;
        totalDeleted += deleted;
      }
    }

    res.json({
      files,
      summary: {
        added: totalAdded,
        deleted: totalDeleted,
        totalFiles: files.length
      }
    });
  });
});

// ─── Projects CRUD Routes ─────────────────────────────────────────────
app.get('/api/projects', (req, res) => {
  try {
    const dbInstance = getDbSync();
    if (!dbInstance) return res.status(500).json({ error: 'Database not initialized' });
    res.json(listProjects(dbInstance));
  } catch (err) {
    res.status(500).json({ error: getErrorMessage(err) });
  }
});

app.post('/api/projects', (req, res) => {
  const { name, path: projectPath } = req.body;
  if (!name || !projectPath) return res.status(400).json({ error: 'name and path are required' });
  try {
    const dbInstance = getDbSync();
    if (!dbInstance) return res.status(500).json({ error: 'Database not initialized' });
    const id = `project_${randomUUID()}`;
    const project = createProject(dbInstance, { id, name, path: projectPath });
    res.json(project);
  } catch (err) {
    res.status(500).json({ error: getErrorMessage(err) });
  }
});

app.delete('/api/projects/:id', (req, res) => {
  const { id } = req.params;
  try {
    const dbInstance = getDbSync();
    if (!dbInstance) return res.status(500).json({ error: 'Database not initialized' });
    deleteProject(dbInstance, id);
    res.json({ status: 'deleted', projectId: id });
  } catch (err) {
    res.status(500).json({ error: getErrorMessage(err) });
  }
});

// ─── Scheduled Tasks CRUD Routes ─────────────────────────────────────
app.get('/api/scheduled-tasks', (req, res) => {
  const { projectId } = req.query;
  try {
    const dbInstance = getDbSync();
    if (!dbInstance) return res.status(500).json({ error: 'Database not initialized' });
    res.json(listScheduledTasks(dbInstance, projectId || null));
  } catch (err) {
    res.status(500).json({ error: getErrorMessage(err) });
  }
});

app.post('/api/scheduled-tasks', (req, res) => {
  const { name, command, cron, projectId } = req.body;
  if (!name || !command || !cron) return res.status(400).json({ error: 'name, command, and cron are required' });
  try {
    const dbInstance = getDbSync();
    if (!dbInstance) return res.status(500).json({ error: 'Database not initialized' });
    const id = `sched_${randomUUID()}`;
    const task = createScheduledTask(dbInstance, { id, project_id: projectId || null, name, command, cron });
    res.json(task);
  } catch (err) {
    res.status(500).json({ error: getErrorMessage(err) });
  }
});

app.delete('/api/scheduled-tasks/:id', (req, res) => {
  const { id } = req.params;
  try {
    const dbInstance = getDbSync();
    if (!dbInstance) return res.status(500).json({ error: 'Database not initialized' });
    deleteScheduledTask(dbInstance, id);
    res.json({ status: 'deleted', taskId: id });
  } catch (err) {
    res.status(500).json({ error: getErrorMessage(err) });
  }
});

// ─── Background Tasks Execution Routes ───────────────────────────────
app.get('/api/tasks', (req, res) => {
  const { projectId } = req.query;
  try {
    const dbInstance = getDbSync();
    if (!dbInstance) return res.status(500).json({ error: 'Database not initialized' });
    res.json(listBackgroundTasks(dbInstance, projectId || null));
  } catch (err) {
    res.status(500).json({ error: getErrorMessage(err) });
  }
});

app.post('/api/tasks/run', (req, res) => {
  const { name, command, projectId } = req.body;
  if (!name || !command) return res.status(400).json({ error: 'name and command are required' });
  try {
    const id = `task_${randomUUID()}`;
    taskManager.runTask(id, name, command, projectId || null);
    res.json({ status: 'spawned', taskId: id });
  } catch (err) {
    res.status(500).json({ error: getErrorMessage(err) });
  }
});

app.delete('/api/tasks/:id', (req, res) => {
  const { id } = req.params;
  try {
    const killed = taskManager.killTask(id);
    res.json({ status: killed ? 'killed' : 'not_found', taskId: id });
  } catch (err) {
    res.status(500).json({ error: getErrorMessage(err) });
  }
});

app.post('/api/tasks/:id/kill', (req, res) => {
  const { id } = req.params;
  try {
    const killed = taskManager.killTask(id);
    res.json({ status: killed ? 'killed' : 'not_found', taskId: id });
  } catch (err) {
    res.status(500).json({ error: getErrorMessage(err) });
  }
});

app.get('/api/tasks/:id/logs', (req, res) => {
  const { id } = req.params;
  try {
    const logs = taskManager.getTaskLogs(id);
    res.json({ taskId: id, logs });
  } catch (err) {
    res.status(500).json({ error: getErrorMessage(err) });
  }
});

// ─── File Watcher (debounced) ─────────────────────────────────────────

let watchTimeout = null;
const watchBatch = new Map();

function startFileWatcher(rootDir = process.cwd()) {
  if (fileWatcher) fileWatcher.close();
  fileWatcher = chokidar.watch(rootDir, {
    ignored: /(node_modules|\.git|\.proxima|dist|build)/,
    persistent: true,
    ignoreInitial: true,
  });

  fileWatcher.on('all', (event, path) => {
    watchBatch.set(path, { path, event, timestamp: Date.now() });
    if (watchTimeout) clearTimeout(watchTimeout);
    watchTimeout = setTimeout(() => {
      const events = Array.from(watchBatch.values());
      watchBatch.clear();
      watchTimeout = null;
      broadcastFileEvents(events);
    }, 150);
  });
}

function broadcastFileEvents(events) {
  const msg = encodeWsMessage(0x04, JSON.stringify(events));
  wss.clients.forEach((client) => {
    if (client.readyState === 1) {
      client.send(msg);
    }
  });
}

// ─── Heartbeat ────────────────────────────────────────────────────────

setInterval(() => {
  wss.clients.forEach((ws) => {
    if (!ws._alive) { ws.terminate(); return; }
    ws._alive = false;
    ws.ping();
  });
}, 30000);

// ─── Start ────────────────────────────────────────────────────────────

async function start() {
  try {
    const dbInstance = await getDatabase();
    initCore(dbInstance);
    console.log('Database initialized (sql.js in-memory + periodic save)');
    startScheduler();
  } catch (err) {
    console.error('Database init error:', err);
    process.exit(1);
  }

  server.listen(PORT, () => {
    console.log(`Antigravity backend running on port ${PORT}`);
    startFileWatcher();
  });
}

start();

process.on('SIGINT', () => {
  terminalPool?.destroy();
  if (fileWatcher) fileWatcher.close();
  if (db) closeDatabase();
  process.exit(0);
});

process.on('SIGTERM', () => {
  terminalPool?.destroy();
  if (fileWatcher) fileWatcher.close();
  if (db) closeDatabase();
  process.exit(0);
});
