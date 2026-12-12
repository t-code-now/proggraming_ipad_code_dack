"""Starts pycode_server.py and checks the computer terminal (PTY) and a program run over the WebSocket.
Usage: python tests/test_server_terminal.py   (needs: pip install websockets)"""
import asyncio
import json
import os
import subprocess
import sys
import tempfile
import threading
import time
from pathlib import Path

import websockets

ROOT = Path(__file__).resolve().parent.parent
PORT = 8877


async def main():
    home = Path(tempfile.mkdtemp())
    env = dict(os.environ, HOME=str(home), USERPROFILE=str(home))
    server = subprocess.Popen([sys.executable, str(ROOT / "server" / "pycode_server.py"), "--port", str(PORT), "--no-tunnel", "--lan",
                               "--projects", str(home / "proj")], env=env, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True)
    try:
        token = None
        got_token = threading.Event()

        def read_output():  # keep printing the server's output (and never let its pipe fill up)
            nonlocal token
            for line in server.stdout:
                print("server:", line.rstrip(), flush=True)
                if "Token:" in line and token is None:
                    token = line.split("Token:")[1].strip()
                    got_token.set()

        threading.Thread(target=read_output, daemon=True).start()
        got_token.wait(60)
        assert token, "server did not print a token"

        async with websockets.connect(f"ws://127.0.0.1:{PORT}") as ws:
            await ws.send(json.dumps({"type": "auth", "token": token}))
            hello = json.loads(await ws.recv())
            print("hello:", hello)
            assert hello["type"] == "hello"

            # a program run
            await ws.send(json.dumps({"type": "run", "id": 1, "path": "t.py", "workspace": "default", "listing": ["t.py"],
                                      "files": [{"path": "t.py", "content": "print('RUN', 6*7)\n"}]}))
            out = ""
            while True:
                m = json.loads(await asyncio.wait_for(ws.recv(), 60))
                if m["type"] in ("out", "err"):
                    out += m["text"]
                if m["type"] == "done":
                    break
            print("run output:", out)
            assert "RUN 42" in out

            # the terminal
            await ws.send(json.dumps({"type": "pty-open", "cols": 100, "rows": 30, "workspace": "default"}))
            seen = ""

            async def until(text, timeout=90):
                nonlocal seen
                end = time.time() + timeout
                while text not in seen:
                    m = json.loads(await asyncio.wait_for(ws.recv(), max(1, end - time.time())))
                    if m["type"] == "pty-out":
                        seen += m["data"]
                    elif m["type"] == "pty-exit":
                        raise AssertionError(f"terminal exited: {m}\n{seen}")

            await asyncio.sleep(3)  # shell start-up (pywinpty may be installed first on Windows)
            await ws.send(json.dumps({"type": "pty-in", "data": "echo PTY_$((6*7))_OK\r" if os.name != "nt" else "echo PTY_$(6*7)_OK\r"}))
            await until("PTY_42_OK")
            await ws.send(json.dumps({"type": "pty-resize", "cols": 120, "rows": 40}))
            await ws.send(json.dumps({"type": "pty-in", "data": "exit\r"}))
            end = time.time() + 30
            exited = False
            while time.time() < end and not exited:
                m = json.loads(await asyncio.wait_for(ws.recv(), 30))
                exited = m["type"] == "pty-exit"
            assert exited, "terminal did not report its exit"
            print("terminal OK")
    finally:
        server.terminate()
        time.sleep(1)


asyncio.run(main())
