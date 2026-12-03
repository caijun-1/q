#!/usr/bin/env python3
"""
Q <-> Google Antigravity (google-antigravity) Python SDK NDJSON stdio 桥接器。
- 从 stdin 读取一行 JSON 请求：{"id":"...","cmd":"chat","prompt":"...","cwd":"..."}
- 向 stdout 输出逐行 JSON 事件：thinking / tool_call / delta / done / error
"""
import asyncio
import json
import os
import sys


def emit(obj: dict) -> None:
    sys.stdout.write(json.dumps(obj, ensure_ascii=False) + "\n")
    sys.stdout.flush()


async def handle_chat(req: dict) -> None:
    req_id = req.get("id", "")
    prompt = str(req.get("prompt", "")).strip()
    cwd = req.get("cwd") or os.getcwd()
    if not prompt:
        emit({"id": req_id, "event": "error", "message": "prompt required"})
        return

    try:
        from google.antigravity import Agent, LocalAgentConfig, CapabilitiesConfig
    except ImportError:
        emit({
            "id": req_id,
            "event": "error",
            "message": "未检测到 google-antigravity Python SDK，请先执行: pip install google-antigravity",
        })
        return

    try:
        os.chdir(cwd)
    except OSError:
        pass

    config = LocalAgentConfig(capabilities=CapabilitiesConfig())
    chunks = []
    try:
        async with Agent(config) as agent:
            response = await agent.chat(prompt)
            emit({"id": req_id, "event": "thinking"})
            async for token in response:
                text = str(token)
                chunks.append(text)
                emit({"id": req_id, "event": "delta", "text": text})
        emit({"id": req_id, "event": "done", "finalText": "".join(chunks)})
    except Exception as exc:
        emit({"id": req_id, "event": "error", "message": str(exc)})


async def main() -> None:
    for line in sys.stdin:
        raw = line.strip()
        if not raw:
            continue
        try:
            req = json.loads(raw)
        except Exception as exc:
            emit({"id": "", "event": "error", "message": f"invalid json: {exc}"})
            continue
        if req.get("cmd") == "ping":
            emit({"id": req.get("id", ""), "event": "pong"})
        else:
            await handle_chat(req)


if __name__ == "__main__":
    asyncio.run(main())
