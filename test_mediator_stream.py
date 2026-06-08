import asyncio, json, sys, urllib.request

async def test():
    # Test streaming to Mediator (what the orchestrator does)
    base = "http://127.0.0.1:8081"
    data = json.dumps({
        "model": "C:\\Users\\arjun\\.config\\opencode\\local-coder.gguf",
        "messages": [
            {"role": "system", "content": "Output ONLY JSON."},
            {"role": "user", "content": "Create hello.txt with content hello world"}
        ],
        "stream": True
    }).encode()

    req = urllib.request.Request(
        f"{base}/v1/chat/completions",
        data=data,
        headers={"Content-Type": "application/json", "Accept": "text/event-stream"}
    )

    sys.stderr.write("Opening streaming connection to Mediator...\n")
    sys.stderr.flush()

    try:
        r = urllib.request.urlopen(req, timeout=30)
        sys.stderr.write(f"Connected, status: {r.status}\n")
        sys.stderr.flush()

        content = []
        for line in r:
            line = line.decode().strip()
            if not line:
                continue
            if line.startswith("data: "):
                d = line[6:]
                if d == "[DONE]":
                    break
                try:
                    chunk = json.loads(d)
                    token = chunk.get("choices", [{}])[0].get("delta", {}).get("content", "")
                    if token:
                        content.append(token)
                        sys.stderr.write(f"Token: {repr(token)}\n")
                        sys.stderr.flush()
                except json.JSONDecodeError:
                    sys.stderr.write(f"Bad JSON: {d[:100]}\n")
                    sys.stderr.flush()
        sys.stderr.write(f"Full content: {''.join(content)}\n")
        sys.stderr.flush()
    except Exception as e:
        sys.stderr.write(f"Error: {type(e).__name__}: {e}\n")
        sys.stderr.flush()

asyncio.run(test())