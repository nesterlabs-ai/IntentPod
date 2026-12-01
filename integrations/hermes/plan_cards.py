"""Project-level card identity on the pinned Hermes Kanban backend."""
import json
import sys
import time
from pathlib import Path

# The managed image installs the pinned checkout here.
if Path("/opt/hermes/hermes_cli").is_dir():
    sys.path.insert(0, "/opt/hermes")
from hermes_cli import kanban_db as kanban


def owner_key(project, feature):
    return "intentpod:feature:" + project + ":" + feature


def record_event(conn, task_id, kind, data):
    conn.execute("INSERT INTO task_events(task_id,kind,payload,created_at) VALUES(?,?,?,?)",
        (task_id, kind, json.dumps(data), int(time.time())))


def reserve(conn, board, project, cards):
    result = {}
    with kanban.write_txn(conn):
        for card in cards:
            key = owner_key(project, card["featureId"])
            rows = conn.execute("SELECT id,created_by FROM tasks WHERE idempotency_key=?", (key,)).fetchall()
            if len(rows) > 1 or (rows and rows[0]["created_by"] != "nesterai"):
                raise ValueError("ambiguous project task identity")
            if rows:
                native = rows[0]["id"]
            else:
                native = kanban.create_task(conn, title=card["title"], body=card["description"],
                    created_by="nesterai", idempotency_key=key, board=board, initial_status="blocked",
                    parents=[result[parent] for parent in card["dependencies"]])
                # Hermes refreshes dependency readiness even on a CLI list. An explicit
                # blocked event holds the card until the Pod authorizes this scope.
                record_event(conn, native, "blocked", {"reason":"Waiting for Pod approval and prerequisites"})
            result[card["featureId"]] = native
    return result


def update(conn, request):
    key = owner_key(request["projectId"], request["featureId"])
    native = request["taskId"]
    with kanban.write_txn(conn):
        row = conn.execute("SELECT * FROM tasks WHERE id=? AND idempotency_key=? AND created_by='nesterai'", (native, key)).fetchone()
        if not row:
            raise ValueError("unrelated project task")
        if request["operation"] == "activate":
            body = request["body"]
            if row["body"] == body:
                return native
            if row["assignee"] and row["status"] != "done" and not request["priorStopped"]:
                raise ValueError("wait for a confirmed stop before reusing an assigned card")
            if row["status"] not in ("blocked", "archived", "done") or row["claim_lock"] or row["worker_pid"] or row["current_run_id"]:
                raise ValueError("prior run still owns this card")
            # The CLI cannot set scope, checkout, budget and routing together.
            # Publish the entire assignment atomically before the dispatcher can claim it.
            conn.execute("""UPDATE tasks SET title=?,body=?,assignee=?,workspace_kind='worktree',
                workspace_path=?,branch_name=?,model_override=?,provider_override=?,skills=?,max_runtime_seconds=?,
                max_retries=?,status='ready',completed_at=NULL,started_at=NULL,result=NULL,consecutive_failures=0,
                last_failure_error=NULL WHERE id=?""",
                (request["title"], body, request["profile"], request["workspace"], request["branch"],
                 request.get("model"), request.get("provider"), json.dumps(["nesterai-delivery"]),
                 request["maxRuntimeSeconds"], request["maxRetries"] + 1, native))
            pending = conn.execute("""SELECT 1 FROM task_links l JOIN tasks t ON t.id=l.parent_id
                WHERE l.child_id=? AND t.status != 'done' LIMIT 1""", (native,)).fetchone()
            if pending:
                conn.execute("UPDATE tasks SET status='todo' WHERE id=?", (native,))
            event = "unblocked"
        else:
            state = request["status"]
            if state not in ("review", "done", "archived", "blocked", "running"):
                raise ValueError("invalid project card state")
            version = request["version"]
            if type(version) is not int or version < 1:
                raise ValueError("invalid observation version")
            previous = conn.execute("SELECT payload FROM task_events WHERE task_id=? AND kind='intentpod_state' ORDER BY id DESC LIMIT 1", (native,)).fetchone()
            if previous and json.loads(previous["payload"])["version"] >= version:
                return native
            record_event(conn, native, "intentpod_state", {"version": version, "state": state})
            if state == row["status"]:
                return native
            if row["assignee"] and (state not in ("done","archived") or row["status"] not in ("review","blocked","done")):
                raise ValueError("shared worker controls the active task")
            if row["worker_pid"] or row["claim_lock"] or row["current_run_id"]:
                raise ValueError("cannot replace an active worker state")
            conn.execute("UPDATE tasks SET status=?,completed_at=? WHERE id=?",
                (state, int(time.time()) if state == "done" else None, native))
            event = "blocked" if state == "blocked" else "intentpod_" + state
        record_event(conn, native, event, {"featureId": request["featureId"]})
    return native


if __name__ == "__main__":
    request = json.load(sys.stdin)
    with kanban.connect_closing(board=request["board"]) as conn:
        value = reserve(conn, request["board"], request["projectId"], request["cards"]) if request["operation"] == "reserve" else update(conn, request)
    print(json.dumps(value))
