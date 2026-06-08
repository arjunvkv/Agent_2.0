#!/bin/bash
echo "Starting Proxima IDE Development Environment..."
echo ""
echo "Make sure Proxima Desktop is running on localhost:3210"
echo ""

# Start backend
cd "$(dirname "$0")/../backend"
npm install
node --watch server.js &
BACKEND_PID=$!

# Start frontend
cd "$(dirname "$0")/../frontend"
npm install
npx vite &
FRONTEND_PID=$!

echo "Backend: http://localhost:4000 (PID: $BACKEND_PID)"
echo "Frontend: http://localhost:5173 (PID: $FRONTEND_PID)"

trap "kill $BACKEND_PID $FRONTEND_PID 2>/dev/null" EXIT
wait
