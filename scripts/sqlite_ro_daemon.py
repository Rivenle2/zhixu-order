#!/usr/bin/env python3
"""常驻轻量只读 SQLite 查询守护（仅在插件运行时既无 bun:sqlite 又无 node:sqlite 时自动启用）。

协议：stdin 每行一个 JSON 请求 {"id": 1, "db": "/abs/path.db", "sql": "...", "params": [...]}
      stdout 每行一个 JSON 响应 {"id": 1, "ok": true, "rows": [...]}
严格只读（mode=ro，绝不使用 immutable=1，不阻塞 Orca WAL 写入）。
"""
from __future__ import annotations

import json
import os
import sqlite3
import sys
from urllib.parse import quote

_CONNS: dict[str, tuple[int, sqlite3.Connection]] = {}


def _get_conn(db_path: str) -> sqlite3.Connection:
    st = os.stat(db_path)
    ino = st.st_ino
    cached = _CONNS.get(db_path)
    if cached and cached[0] == ino:
        return cached[1]
    if cached:
        try:
            cached[1].close()
        except Exception:
            pass
    uri = f"file:{quote(db_path, safe='/')}?mode=ro"
    conn = sqlite3.connect(uri, uri=True, timeout=0.08, check_same_thread=False)
    conn.row_factory = sqlite3.Row
    conn.execute("PRAGMA query_only = ON")
    conn.execute("PRAGMA busy_timeout = 80")
    _CONNS[db_path] = (ino, conn)
    return conn


def _run_query(db_path: str, sql: str, params: list) -> list[dict]:
    conn = _get_conn(db_path)
    cur = conn.execute(sql, params)
    return [dict(row) for row in cur.fetchall()]


def main() -> int:
    for raw in sys.stdin:
        line = raw.strip()
        if not line:
            continue
        req_id = None
        try:
            req = json.loads(line)
            req_id = req.get("id")
            if req.get("op") == "close":
                for _, c in _CONNS.values():
                    try:
                        c.close()
                    except Exception:
                        pass
                _CONNS.clear()
                sys.stdout.write(json.dumps({"id": req_id, "ok": True}) + "\n")
                sys.stdout.flush()
                break
            rows = _run_query(str(req["db"]), str(req["sql"]), list(req.get("params") or []))
            sys.stdout.write(json.dumps({"id": req_id, "ok": True, "rows": rows}, ensure_ascii=False) + "\n")
        except Exception as exc:
            # 若数据库文件被替换，清缓存让下次重开
            try:
                db_p = str(req.get("db", "")) if isinstance(req, dict) else ""
                if db_p in _CONNS:
                    try:
                        _CONNS[db_p][1].close()
                    except Exception:
                        pass
                    del _CONNS[db_p]
            except Exception:
                pass
            sys.stdout.write(json.dumps({"id": req_id, "ok": False, "error": str(exc)}, ensure_ascii=False) + "\n")
        sys.stdout.flush()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
