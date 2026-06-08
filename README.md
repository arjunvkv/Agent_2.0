# Proxima IDE — Multi-Engine Agentic Development Environment

A high-performance agentic IDE powered by Proxima's multi-LLM orchestration gateway.

## Prerequisites

- Node.js 24+
- Proxima Desktop v4.1+ (running on localhost:3210 with REST API & CLI enabled)
- npm

## Quick Start

```bash
# 1. Install dependencies
npm run setup

# 2. Make sure Proxima Desktop is running with REST API & CLI enabled
#    Settings → REST API & CLI → ON

# 3. Start development
npm run dev
```

## Architecture

```
React Frontend (:5173) ← WebSocket → Node.js Backend (:4000) ← WebSocket → Proxima (:3210)
     ├── Monaco Editor                          ├── Session Manager
     ├── Thinking Panel                         ├── Dependency Graph
     ├── File Tracker                           ├── Terminal Pool
     └── Task Input                             └── Memory Compression
```

## Build for Production

```bash
npm run build           # Build frontend only
npm run build:tauri     # Build desktop app with Tauri
```

## Project Structure

```
proxima-ide/
├── backend/            # Node.js orchestrator
│   ├── server.js       # Main entry — Express + WebSocket
│   ├── dynamic-memory.js   # Session compression
│   ├── dependency-graph.js # File import tracking
│   ├── remembrance-engine.js
│   ├── terminal-pool.js
│   ├── database.js     # SQLite persistence
│   └── cache.js        # LRU cache
├── frontend/           # React IDE
│   ├── src/
│   │   ├── App.tsx     # Main layout
│   │   ├── store.ts    # Zustand state
│   │   ├── WebSocketClient.ts
│   │   └── components/
│   ├── vite.config.ts
│   └── index.html
├── shared/             # Shared protocol
│   └── protocol.ts     # Binary frame spec + types
├── src-tauri/          # Tauri desktop shell
└── scripts/            # Dev scripts
```
