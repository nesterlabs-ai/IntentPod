"""Subprocess fixture implementing only the CLI boundary consumed by the bridge."""
import json
import os
from pathlib import Path
import sys
import time

path = Path(os.environ["HERMES_HOME"]) / "fake-tasks.json"
path.parent.mkdir(parents=True, exist_ok=True)
data = json.loads(path.read_text()) if path.exists() else {"boards": [], "tasks": [], "counter": 0}
args = sys.argv[1:]
if args[:2] == ["profile", "create"]:
    (path.parent / "profiles" / args[2]).mkdir(parents=True, exist_ok=True)
    print("created")
    raise SystemExit()
if args[:2] == ["kanban", "boards"]:
    if args[2] == "create":
        data["boards"].append({"slug": args[3]})
        path.write_text(json.dumps(data))
        print("created")
    else:
        print(json.dumps(data["boards"]))
    raise SystemExit()
board = args[2]
args = args[3:]
action = args[0]


def value(flag, default=None):
    return args[args.index(flag) + 1] if flag in args else default


if action == "create":
    data["counter"] += 1
    task = {"id": "t_" + str(data["counter"]), "title": args[1], "body": value("--body"),
            "created_by": value("--created-by"), "status": "ready", "assignee": value("--assignee"),
            "workspace_path": value("--workspace").split(":", 1)[1], "board": board}
    data["tasks"].append({"task": task, "comments": [], "events": [], "runs": []})
    path.write_text(json.dumps(data))
    print(json.dumps(task))
elif action == "list":
    print(json.dumps([entry["task"] for entry in data["tasks"] if entry["task"]["board"] == board]))
else:
    entry = next(entry for entry in data["tasks"] if entry["task"]["id"] == args[1] or action == "unblock")
    if action == "show":
        print(json.dumps(entry))
    elif action == "comment":
        entry["comments"].append({"body": args[2], "author": value("--author"), "created_at": time.time()})
    elif action == "block":
        entry["task"]["status"] = "blocked"
    elif action == "unblock":
        entry["task"]["status"] = "ready"
    elif action == "complete":
        entry["task"]["status"] = "done"
        entry["runs"].append({"metadata": json.loads(value("--metadata", "{}")), "status": "completed"})
    elif action == "archive":
        entry["task"]["status"] = "archived"
    elif action == "request-review":
        entry["task"]["status"] = "review"
        entry["runs"].append({"metadata": json.loads(value("--metadata", "{}")), "status": "review", "summary": value("--summary")})
    elif action == "reopen-review":
        entry["task"]["status"] = "ready"
        entry["events"].append({"kind": "review_reopened", "created_at": time.time()})
    elif action == "schedule":
        entry["task"]["status"] = "scheduled"
    else:
        raise SystemExit(2)
    path.write_text(json.dumps(data))
