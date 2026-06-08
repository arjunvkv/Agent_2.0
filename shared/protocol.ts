/**
 * Proxima Agentic IDE — Shared WebSocket Protocol & Data Types
 *
 * Binary frame protocol:
 *   Byte 0: message type (0x01–0x07)
 *   Bytes 1..N: UTF-8 payload
 *
 * All WebSocket messages between backend <-> frontend use this binary format.
 */

// ─── Binary Frame Types ───────────────────────────────────────────────

export enum WsMessageType {
  CODE_TOKEN  = 0x01, // Streaming code token from AI
  THINK_TOKEN = 0x02, // Streaming thinking/reasoning token
  STATUS      = 0x03, // Status update (string)
  FILE_EVENT  = 0x04, // File change notification
  ERROR       = 0x05, // Error payload (JSON string)
  TRUNCATED   = 0x06, // Terminal output truncated notification
  DONE        = 0x07, // Stream complete signal
  TASK_SPAWNED = 0x08, // Task process spawned
  TASK_OUTPUT  = 0x09, // Task output chunk (stdout/stderr)
  TASK_EXIT    = 0x0A, // Task process exited
}

export function encodeWsMessage(type: WsMessageType, payload: string): Uint8Array {
  const enc = new TextEncoder();
  const encoded = enc.encode(payload);
  const buf = new Uint8Array(1 + encoded.length);
  buf[0] = type;
  buf.set(encoded, 1);
  return buf;
}

export function decodeWsMessage(data: ArrayBuffer): { type: WsMessageType; payload: string } {
  const view = new Uint8Array(data);
  const type = view[0] as WsMessageType;
  const payload = new TextDecoder().decode(view.subarray(1));
  return { type, payload };
}

// ─── Frontend → Backend Action Messages ───────────────────────────────

export interface TriggerTaskAction {
  type: 'TRIGGER_TASK';
  sessionId: string;
  filePath: string;
  prompt: string;
  projectPath?: string;  // Root directory of the active project to scan for context
}

export interface CommitFileAction {
  type: 'COMMIT_FILE';
  sessionId: string;
  filePath: string;
  content: string;
}

export interface DeleteSessionAction {
  type: 'DELETE_SESSION';
  sessionId: string;
}

export type ClientAction = TriggerTaskAction | CommitFileAction | DeleteSessionAction;

// ─── File Change Tracking ─────────────────────────────────────────────

export interface FileMutation {
  name: string;
  mutation: 'idle' | 'scanning' | 'writing' | 'finalized';
}

export interface FileEvent {
  path: string;
  event: 'change' | 'add' | 'unlink';
  timestamp: number;
}

// ─── Session & State ──────────────────────────────────────────────────

export interface SessionState {
  id: string;
  summary: string;
  logs: Array<{ role: 'user' | 'assistant'; content: string }>;
  created_at: number;
  updated_at: number;
}

export interface ExecutionPlanStep {
  step: number;
  path: string;
  instruction: string;
  status: 'pending' | 'processing' | 'completed' | 'failed';
}

export interface ExecutionPlan {
  prompt: string;
  steps: ExecutionPlanStep[];
}

// ─── IDE Application State ────────────────────────────────────────────

export interface IDEState {
  sessionId: string;
  currentFile: string;
  content: string;
  thinkingLog: string;
  fileQueue: FileMutation[];
  status: 'idle' | 'thinking' | 'generating' | 'writing' | 'error';
  errorMessage?: string;
}
