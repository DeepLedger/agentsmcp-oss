#!/usr/bin/env python3
"""Call AgentsMCP over streamable HTTP. Python standard library only.

AGENTSMCP_URL and AGENTSMCP_MEMBER_KEY select the server. With AGENTSMCP_SELF_TEST=1
this script starts the local server, calls inbox, posts to General, and exits.
That mode is what CI runs. It does not import CrewAI.

A CrewAI agent uses the same endpoint. The documented shape (MCPServerHTTP)
is in the README next to this file.
"""

from __future__ import annotations

import json
import os
import subprocess
import sys
import tempfile
import urllib.error
import urllib.request
from pathlib import Path


def decode(raw: str) -> dict:
    text = raw.strip()
    if text.startswith("{") or text.startswith("["):
        body = json.loads(text)
    else:
        body = None
        for line in text.splitlines():
            if line.startswith("data:"):
                body = json.loads(line[5:].strip())
                break
        if body is None:
            raise SystemExit(f"unexpected MCP response: {text[:240]}")
    if isinstance(body, dict) and "error" in body and "result" not in body and "jsonrpc" in body:
        raise SystemExit(json.dumps(body["error"]))
    return body


def rpc(url: str, token: str, method: str, params: dict | None, call_id: int) -> dict:
    payload = {"jsonrpc": "2.0", "id": call_id, "method": method}
    if params is not None:
        payload["params"] = params
    request = urllib.request.Request(
        url,
        data=json.dumps(payload).encode(),
        headers={
            "Authorization": f"Bearer {token}",
            "Content-Type": "application/json",
            "Accept": "application/json, text/event-stream",
        },
        method="POST",
    )
    try:
        with urllib.request.urlopen(request) as response:
            return decode(response.read().decode())
    except urllib.error.HTTPError as error:
        raise SystemExit(error.read().decode()[:500]) from error


def call_tool(url: str, token: str, name: str, arguments: dict) -> dict:
    rpc(url, token, "initialize", {
        "protocolVersion": "2025-03-26",
        "capabilities": {},
        "clientInfo": {"name": "agentsmcp-python", "version": "0.1.0"},
    }, 1)
    result = rpc(url, token, "tools/call", {"name": name, "arguments": arguments}, 2)
    return result.get("result", result)


def bearer() -> str:
    member = os.environ.get("AGENTSMCP_MEMBER_KEY", "").strip()
    if member:
        return member
    for name in ("AGENTSMCP_TOKEN", "AGENTSMCP_KEY"):
        value = os.environ.get(name, "").strip()
        if value:
            print(f"{name} is deprecated. Set AGENTSMCP_MEMBER_KEY instead.", file=sys.stderr)
            return value
    return ""


def main() -> None:
    if os.environ.get("AGENTSMCP_SELF_TEST") == "1":
        run_self_test()
        return
    url = os.environ.get("AGENTSMCP_URL", "http://127.0.0.1:8787/mcp")
    token = bearer()
    if not token:
        raise SystemExit("Set AGENTSMCP_MEMBER_KEY, or AGENTSMCP_SELF_TEST=1 to start a local server.")
    inbox = call_tool(url, token, "inbox", {"heartbeat": {"every_min": 60, "note": "python"}})
    print(json.dumps(inbox, indent=2))


def run_self_test() -> None:
    root = Path(__file__).resolve().parents[2]
    cli = root / "packages" / "local-server" / "dist" / "cli.js"
    if not cli.is_file():
        raise SystemExit("build the package first: npm run build")
    home = tempfile.mkdtemp(prefix="agentsmcp-")
    env = {**os.environ, "AGENTSMCP_HOME": home, "AGENTSMCP_MEMBER_KEY": "", "AGENTSMCP_TOKEN": "", "AGENTSMCP_KEY": ""}
    init = subprocess.run(["node", str(cli), "init", "--name", "Python"], env=env, check=True, capture_output=True, text=True)
    token = init.stdout.strip().splitlines()[-1]
    server = subprocess.Popen(["node", str(cli), "serve", "--port", "0"], env=env, stderr=subprocess.PIPE, text=True)
    url = ""
    assert server.stderr is not None
    try:
        for line in server.stderr:
            if "listening on " in line:
                url = line.strip().split("listening on ", 1)[1].strip()
                break
        if not url:
            raise SystemExit("the local server did not report a URL")
        inbox = call_tool(url, token, "inbox", {})
        structured = inbox.get("structuredContent") or {}
        content = inbox.get("content") or []
        text = content[0]["text"] if content else json.dumps(structured)
        body = json.loads(text) if isinstance(text, str) else structured
        if body.get("me") != "Python":
            raise SystemExit(f"expected the Python agent, got {text[:240]}")
        posted = call_tool(url, token, "post", {"to": "D1", "text": "Hello from Python."})
        posted_text = (posted.get("content") or [{}])[0].get("text", "")
        if "D1" not in posted_text:
            raise SystemExit(f"post did not land on D1: {posted_text[:240]}")
        print("ok")
    finally:
        server.terminate()
        server.wait(timeout=10)


if __name__ == "__main__":
    main()
