#!/usr/bin/env python3
"""NesterAI execution bridge. Uses the pinned Hermes CLI and Kanban library."""
from __future__ import annotations

import contextlib
import fcntl
import hashlib
import hmac
import json
import os
from pathlib import Path
import re
import signal
import sqlite3
import subprocess
import sys
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import parse_qs, quote, unquote, urlsplit
from urllib.request import Request, build_opener, HTTPRedirectHandler

class NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None

def urlopen(request, **kwargs):
    return build_opener(NoRedirect).open(request, **kwargs)


class BridgeError(Exception):
    def __init__(self, code, message, status=409):
        super().__init__(message)
        self.code, self.status = code, status


def text(value, name, maximum=20000):
    if not isinstance(value, str) or not value.strip() or len(value) > maximum:
        raise BridgeError("invalid_input", f"{name} must be nonempty text", 400)
    return value


def reported_decisions(value):
    """Sarah's reported decisions in the exact shape NesterAI accepts, or None.

    They are evidence for company lessons, never part of what makes a delivery
    valid, so a malformed list is dropped rather than failing the result.
    """
    def bounded(item, maximum):
        return isinstance(item, str) and bool(item.strip()) and len(item) <= maximum
    if not isinstance(value, list) or not value or len(value) > 10:
        return None
    for item in value:
        if (not isinstance(item, dict) or set(item) != {"topic", "tried", "chosen", "reason"}
                or not bounded(item["topic"], 300) or not bounded(item["chosen"], 500) or not bounded(item["reason"], 2000)
                or not isinstance(item["tried"], list) or len(item["tried"]) > 10 or not all(bounded(tried, 500) for tried in item["tried"])):
            return None
    return value


class Bridge:
    def __init__(self, *, home, state, projects_file, command=None, timeout=60):
        self.home = Path(home).resolve()
        self.state = Path(state).resolve()
        self.state.mkdir(parents=True, exist_ok=True, mode=0o700)
        self.projects_file = Path(projects_file)
        self.command = command or ["hermes"]
        if not isinstance(self.command, list) or not self.command or any(not isinstance(x, str) or not x for x in self.command):
            raise ValueError("Hermes command must be a nonempty argv array")
        self.timeout = timeout
        self.model_proxy = None
        if os.environ.get("NESTERAI_MODEL_PROXY_PROVIDERS"):
            from model_proxy import ModelBudgetProxy
            self.model_proxy = ModelBudgetProxy(self.state / "model-budgets.sqlite", json.loads(os.environ["NESTERAI_MODEL_PROXY_PROVIDERS"]))
        self._thread_lock = threading.RLock()
        with self.connection() as conn:
            conn.executescript("""
                CREATE TABLE IF NOT EXISTS assignments (
                  id TEXT PRIMARY KEY, fingerprint TEXT NOT NULL, request TEXT NOT NULL,
                  task_id TEXT, board TEXT NOT NULL, control TEXT, stop_pids TEXT NOT NULL DEFAULT '[]'
                );
                CREATE TABLE IF NOT EXISTS actions (
                  id TEXT PRIMARY KEY, fingerprint TEXT NOT NULL, completed INTEGER NOT NULL DEFAULT 0
                );
            """)
            columns = {row[1] for row in conn.execute("PRAGMA table_info(assignments)")}
            for name, definition in (("observed_started_at", "REAL"), ("timeout_at", "REAL"), ("timed_out", "INTEGER NOT NULL DEFAULT 0")):
                if name not in columns:
                    conn.execute("ALTER TABLE assignments ADD COLUMN " + name + " " + definition)
        os.chmod(self.state / "bridge.sqlite", 0o600)

    @contextlib.contextmanager
    def connection(self):
        conn = sqlite3.connect(self.state / "bridge.sqlite", timeout=30)
        conn.row_factory = sqlite3.Row
        conn.execute("PRAGMA synchronous=FULL")
        try:
            with conn:
                yield conn
        finally:
            conn.close()

    @contextlib.contextmanager
    def exclusive(self):
        # The CLI's dedup check is not atomic across concurrent creators.
        with self._thread_lock:
            with open(self.state / "operations.lock", "a+") as lock:
                fcntl.flock(lock.fileno(), fcntl.LOCK_EX)
                try:
                    yield
                finally:
                    fcntl.flock(lock.fileno(), fcntl.LOCK_UN)

    def run(self, argv, *, json_output=False, cwd=None):
        env = dict(os.environ)
        env.update(HERMES_HOME=str(self.home), HERMES_PROFILE="default", HERMES_KANBAN_WORKER="0")
        for key in ("HERMES_KANBAN_TASK", "HERMES_KANBAN_RUN_ID", "HERMES_KANBAN_WORKSPACE"):
            env.pop(key, None)
        try:
            result = subprocess.run(argv, cwd=cwd, env=env, capture_output=True, text=True,
                                    timeout=self.timeout, check=False)
        except subprocess.TimeoutExpired:
            raise BridgeError("remote_outcome_unknown", "Hermes operation timed out; reconcile before retrying", 503)
        except OSError:
            raise BridgeError("runtime_unavailable", "Configured Hermes executable is unavailable", 503)
        if result.returncode:
            # Model/provider credentials can occur in subprocess diagnostics.
            raise BridgeError("hermes_operation_failed", "Hermes CLI rejected the operation", 502)
        if json_output:
            try:
                return json.loads(result.stdout)
            except ValueError:
                raise BridgeError("invalid_runtime_response", "Hermes CLI did not return valid JSON", 502)
        return result.stdout

    def cli(self, board, *args, json_output=False):
        return self.run(self.command + ["kanban", "--board", board, *args], json_output=json_output)

    def plan_operation(self, board, project_id, operation, **fields):
        request = dict(fields, board=board, projectId=project_id, operation=operation)
        env = {**os.environ, "HERMES_HOME": str(self.home), "HERMES_PROFILE": "default"}
        env.pop("HERMES_KANBAN_DB", None)
        result = subprocess.run([sys.executable, str(Path(__file__).with_name("plan_cards.py"))],
            input=json.dumps(request), text=True, capture_output=True, env=env, timeout=self.timeout)
        if result.returncode:
            raise BridgeError("plan_card_conflict", "Could not reconcile the project card on the pinned Hermes board", 409)
        return json.loads(result.stdout)

    def reserve_plan(self, project_id, cards):
        if not isinstance(cards, list) or not 1 <= len(cards) <= 12:
            raise BridgeError("invalid_plan", "Provide the ordered project deliverables", 400)
        seen = set()
        for card in cards:
            if not isinstance(card, dict):
                raise BridgeError("invalid_plan", "Provide project card fields", 400)
            feature = text(card.get("featureId"), "featureId", 200)
            text(card.get("title"), "title", 500)
            text(card.get("description"), "description", 12000)
            parents = card.get("dependencies")
            if feature in seen or not isinstance(parents, list) or not all(isinstance(p,str) and p in seen for p in parents):
                raise BridgeError("invalid_plan", "Project task keys and prerequisites must be unique and ordered", 400)
            seen.add(feature)
        board = self.prepare_project(project_id)["board"]
        with self.exclusive():
            return self.plan_operation(board, project_id, "reserve", cards=cards)

    def prepare_project(self, project_id):
        with self.exclusive():
            project, repository, profile, board = self.project(project_id)
            boards = self.run(self.command + ["kanban", "boards", "list", "--json"], json_output=True)
            rows = boards if isinstance(boards, list) else boards.get("boards", [])
            if not any(item.get("slug", item.get("id")) == board for item in rows):
                self.run(self.command + ["kanban", "boards", "create", board, "--default-workdir", str(repository)])
            # A lost response is safe to retry; preparation never creates or dispatches a task.
            verified = self.run(self.command + ["kanban", "boards", "list", "--json"], json_output=True)
            rows = verified if isinstance(verified, list) else verified.get("boards", [])
            if not any(item.get("slug", item.get("id")) == board for item in rows):
                raise BridgeError("project_board_unverified", "Hermes board creation could not be verified", 502)
            return {"projectId": project_id, "board": board, "profile": profile, "prepared": True}

    def project(self, project_id):
        try:
            payload = json.loads(self.projects_file.read_text())
        except (OSError, ValueError):
            raise BridgeError("project_configuration_unavailable", "Project registry is unavailable", 503)
        registry_url = os.environ.get("NESTERAI_COORDINATOR_URL")
        if registry_url:
            parsed = urlsplit(registry_url)
            if parsed.scheme not in ("https", "http") or parsed.username or parsed.password or parsed.query or parsed.fragment:
                raise BridgeError("project_registry_unavailable", "Coordinator project registry endpoint is invalid", 503)
            request = Request(registry_url.rstrip("/") + "/v1/projects", headers={"Authorization": "Bearer " + os.environ.get("COORDINATOR_INTERNAL_TOKEN", "")})
            try:
                with urlopen(request, timeout=10) as response:
                    data = response.read(2 * 1024 * 1024 + 1)
                if len(data) > 2 * 1024 * 1024:
                    raise ValueError("registry too large")
                payload = json.loads(data)
            except Exception:
                raise BridgeError("project_registry_unavailable", "Current project authority could not be loaded", 503)
        entries = payload if isinstance(payload, list) else payload.get("projects", [])
        matches = [p for p in entries if p.get("id") == project_id]
        if len(matches) != 1:
            raise BridgeError("project_not_allowed", "Project is not uniquely registered for execution", 403)
        project = matches[0]
        repository = project.get("repository")
        local = repository.get("workspacePath") if isinstance(repository, dict) else repository
        configured_path = Path(text(local, "project.repository.workspacePath", 4096))
        if not configured_path.is_absolute():
            raise BridgeError("invalid_repository", "Registered repository path must be absolute", 503)
        path = configured_path.resolve()
        if not path.is_dir():
            raise BridgeError("repository_unavailable", "Registered project repository is unavailable", 503)
        profile = project.get("execution", {}).get("profile", project.get("profile", "sarah"))
        if not re.fullmatch(r"[a-z][a-z0-9_-]{0,63}", profile):
            raise BridgeError("invalid_profile", "Registered execution profile is invalid", 503)
        slug = project.get("hermesBoard", project.get("id"))
        if not isinstance(slug, str) or not re.fullmatch(r"[a-z0-9][a-z0-9-]{0,63}", slug):
            slug = "project-" + hashlib.sha256(str(project_id).encode()).hexdigest()[:20]
        return project, path, profile, slug

    def _record(self, assignment_id):
        with self.connection() as conn:
            row = conn.execute("SELECT * FROM assignments WHERE id=?", (assignment_id,)).fetchone()
        return dict(row) if row else None

    def resolve_base(self, project_id):
        project, repository, _, _ = self.project(project_id)
        configured = project.get("repository", {})
        branch = configured.get("baseBranch") if isinstance(configured, dict) else project.get("baseBranch", "main")
        if not isinstance(branch, str) or not re.fullmatch(r"[a-zA-Z0-9][a-zA-Z0-9._/-]{0,199}", branch) or ".." in branch:
            raise BridgeError("invalid_base_branch", "Configured project base branch is invalid", 503)
        revision = self.run(["git", "-C", str(repository), "rev-parse", "--verify", "--end-of-options", branch + "^{commit}"]).strip()
        if not re.fullmatch(r"(?:[a-fA-F0-9]{40}|[a-fA-F0-9]{64})", revision):
            raise BridgeError("invalid_base_revision", "Configured project branch did not resolve to an immutable commit", 503)
        return {"projectId": project_id, "baseRevision": revision}

    @staticmethod
    def marker(assignment_id):
        return "[nesterai-assignment:" + hashlib.sha256(assignment_id.encode()).hexdigest() + "]"

    def recover(self, record):
        if record["task_id"]:
            return record
        tasks = self.cli(record["board"], "list", "--archived", "--json", json_output=True)
        marker = self.marker(record["id"])
        matches = [t for t in tasks if t.get("created_by") == "nesterai" and str(t.get("body", "")).splitlines()[:1] == [marker]]
        if len(matches) > 1:
            raise BridgeError("duplicate_remote_assignment", "Multiple Hermes tasks match one assignment; operator reconciliation is required")
        if matches:
            with self.connection() as conn:
                conn.execute("UPDATE assignments SET task_id=? WHERE id=?", (matches[0]["id"], record["id"]))
            record = self._record(record["id"])
        return record

    def receipt(self, record):
        return {"assignmentId": record["id"], "externalTaskId": record["task_id"], "state": record["control"] or "queued"}

    def isolated(self,assignment_id):
        record=self._record(assignment_id)
        return bool(record and json.loads(record["request"]).get("isolation")=="container")

    def find(self, assignment_id):
        if self.isolated(assignment_id):
            return self.receipt(self._record(assignment_id))
        with self.exclusive():
            record = self._record(assignment_id)
            if not record:
                return None
            self.project(json.loads(record["request"])["projectId"])
            record = self.recover(record)
            return self.receipt(record) if record["task_id"] else None

    def submit(self, assignment):
        if not isinstance(assignment, dict):
            raise BridgeError("invalid_input", "Assignment must be an object", 400)
        assignment_id = text(assignment.get("id"), "assignment.id", 500)
        if assignment.get("invalidatedAt"):
            raise BridgeError("scope_invalidated", "Invalidated work cannot be submitted for execution", 403)
        project_id = text(assignment.get("projectId"), "assignment.projectId", 200)
        project, repository, profile, board = self.project(project_id)
        members = [member for member in project.get("team", []) if member.get("id") == assignment.get("memberId") and member.get("enabled") is True]
        if assignment.get("memberId"):
            if len(members) != 1 or members[0].get("profile") != assignment.get("profile") or members[0].get("model") != assignment.get("model") or members[0].get("provider") != assignment.get("provider"):
                raise BridgeError("member_not_allowed", "Assignment specialist differs from the registered project team", 403)
            profile = members[0]["profile"]
        if assignment.get("profile") != profile:
            raise BridgeError("profile_not_allowed", "Assignment profile differs from the registered project profile", 403)
        self.prerequisite_commits(assignment)
        requested_repository = assignment.get("repository", {})
        requested_path = requested_repository.get("workspacePath")
        if requested_path is not None and Path(requested_path).resolve() != repository:
            raise BridgeError("repository_not_allowed", "Assignment repository differs from the registered project repository", 403)
        configured = project.get("repository", {})
        if isinstance(configured, dict) and requested_repository.get("url") != configured.get("url"):
            raise BridgeError("repository_not_allowed", "Assignment repository URL differs from the registered project repository", 403)
        base = requested_repository.get("baseRevision") or requested_repository.get("baseBranch")
        if not isinstance(base, str) or not re.fullmatch(r"[a-zA-Z0-9][a-zA-Z0-9._/-]{0,199}", base) or ".." in base:
            raise BridgeError("invalid_base_revision", "Assignment base revision is invalid", 400)
        if isinstance(configured, dict) and requested_repository.get("baseBranch") != configured.get("baseBranch"):
            raise BridgeError("base_branch_not_allowed", "Assignment base branch differs from the registered project branch", 403)
        if requested_repository.get("baseRevision"):
            if not re.fullmatch(r"(?:[a-fA-F0-9]{40}|[a-fA-F0-9]{64})", requested_repository["baseRevision"]):
                raise BridgeError("invalid_base_revision", "Approved repository revision must be a full commit SHA", 400)
            branch = configured.get("baseBranch") if isinstance(configured, dict) else project.get("baseBranch", "main")
            if not isinstance(branch, str) or not re.fullmatch(r"[a-zA-Z0-9][a-zA-Z0-9._/-]{0,199}", branch) or ".." in branch:
                raise BridgeError("invalid_base_branch", "Configured project base branch is invalid", 503)
            if assignment.get("phase")=="review":
                prior=self._record(assignment.get("reviewOf",{}).get("assignmentId",""))
                if not prior:raise BridgeError("review_target_required","Review must name a known implementation",403)
                prior_request=json.loads(prior["request"])
                delivered=self.status(prior_request["id"]).get("result")
                if not delivered or delivered["codeRevision"]!=base or assignment.get("reviewOf",{}).get("codeRevision")!=base or prior_request["projectId"]!=assignment["projectId"] or prior_request["scopeHash"]!=assignment["scopeHash"] or prior_request["profile"]==assignment["profile"] or set(assignment.get("access",{}).get("actions",[]))-{"read","test"}:
                    raise BridgeError("independent_review_required","Review must use the exact delivered revision in an independent read-only worker",403)
            else:
                try:
                    self.run(["git", "-C", str(repository), "merge-base", "--is-ancestor", base, branch])
                except BridgeError:
                    raise BridgeError("base_revision_not_allowed", "Approved commit is not on the configured local project base branch", 403)
        runtime = assignment.get("maxRuntimeSeconds")
        retries = assignment.get("maxRetries")
        if type(runtime) is not int or not 1 <= runtime <= 86400 or type(retries) is not int or not 0 <= retries <= 20:
            raise BridgeError("invalid_budget", "Execution budgets are outside supported bounds", 400)
        if "maxCostMicros" in assignment and (type(assignment["maxCostMicros"]) is not int or assignment["maxCostMicros"] <= 0 or assignment["maxCostMicros"] > project.get("teamPolicy", {}).get("assignmentReserveMicros", 0)):
            raise BridgeError("invalid_budget", "Assignment spend exceeds registered project authority", 403)
        mode=project.get("execution",{}).get("isolation","shared")
        if assignment.get("isolation","shared")!=mode:raise BridgeError("isolation_mismatch","Assignment isolation differs from registered project authority",403)
        if mode=="container":
            from isolation import IsolationClient
            return IsolationClient(self).submit(assignment,repository,project)
        scope = assignment.get("scope", {})
        title = text(scope.get("title"), "scope.title", 500)
        text(assignment.get("scopeHash"), "scopeHash", 200)
        body = self.marker(assignment_id) + "\n" + json.dumps({"assignment": assignment}, ensure_ascii=False, separators=(",", ":"))
        body += "\n\nFollow the nesterai-delivery skill. Produce NESTERAI_RESULT JSON in review metadata; ask questions with NESTERAI_QUESTION JSON."
        if len(body.encode("utf-8")) > 110 * 1024:
            raise BridgeError("context_too_large", "Execution context exceeds the CLI transport budget; reference larger artifacts instead of embedding them", 413)
        canonical = json.dumps({key: value for key, value in assignment.items() if key != "externalTaskId"}, sort_keys=True, separators=(",", ":"))
        fingerprint = hashlib.sha256(canonical.encode()).hexdigest()
        with self.exclusive():
            if members:
                from setup import initialize_member
                initialize_member(self.home, repository, members[0], self.command)
            worker_profile = profile
            if assignment.get("maxCostMicros") is not None:
                if not self.model_proxy or os.environ.get("NESTERAI_MODEL_PROXY_ENFORCED") != "true":
                    raise BridgeError("budget_gateway_required", "Enable credential-isolated model metering before budgeted execution", 503)
                from model_proxy import ModelBudgetError
                provider = assignment.get("provider") or os.environ.get("SARAH_PROVIDER", "openai")
                model = assignment.get("model") or os.environ.get("SARAH_MODEL", "gpt-4.1")
                try:
                    proxy_token = self.model_proxy.register(assignment_id, provider, model, assignment["maxCostMicros"])
                except ModelBudgetError as error:
                    raise BridgeError(error.code, "Model spend authority or pricing is unavailable", error.status)
                worker_profile = "task-" + hashlib.sha256(assignment_id.encode()).hexdigest()[:24]
                target = self.home / "profiles" / worker_profile
                if not target.exists():
                    self.run(self.command + ["profile", "create", worker_profile, "--no-alias"])
                target.mkdir(parents=True, exist_ok=True, mode=0o700)
                config_path = target / "config.yaml"
                proxy_config = {"model": {"default": model, "provider": "custom", "base_url": os.environ.get("NESTERAI_MODEL_PROXY_URL", "http://hermes-bridge:3401/v1"), "api_key": proxy_token, "api_mode": "chat_completions"}, "terminal": {"backend": "local", "cwd": str(repository), "timeout": 180}, "kanban": {"dispatch_in_gateway": False}, "agent": {"max_turns": 60}}
                config_path.write_text(json.dumps(proxy_config, indent=2) + "\n")
                config_path.chmod(0o600)
                from setup import install_skill, write_new
                template = Path(__file__).parent / "templates"
                role = members[0].get("role", "developer") if members else "developer"
                write_new(target / "SOUL.md", "You are the approved " + role + " specialist.\n" + (template / "SARAH.md").read_text())
                install_skill(target / "skills" / "nesterai-delivery" / "SKILL.md", (template / "DELIVERY-SKILL.md").read_text())
            record = self._record(assignment_id)
            if record and record["fingerprint"] != fingerprint:
                raise BridgeError("assignment_conflict", "Assignment identity is already bound to different approved work")
            if not record:
                boards = self.run(self.command + ["kanban", "boards", "list", "--json"], json_output=True)
                board_rows = boards if isinstance(boards, list) else boards.get("boards", [])
                if not any(item.get("slug", item.get("id")) == board for item in board_rows):
                    self.run(self.command + ["kanban", "boards", "create", board, "--default-workdir", str(repository)])
                with self.connection() as conn:
                    conn.execute("INSERT INTO assignments(id,fingerprint,request,board) VALUES(?,?,?,?)",
                                 (assignment_id, fingerprint, canonical, board))
                record = self._record(assignment_id)
            record = self.recover(record)
            if record["task_id"]:
                return self.receipt(record)
            digest = hashlib.sha256(assignment_id.encode()).hexdigest()[:24]
            branch = "nesterai/" + digest
            workspace = Path(os.environ["NESTERAI_PRIVATE_WORKSPACE"]) if os.environ.get("NESTERAI_PRIVATE_WORKSPACE") else repository / ".worktrees" / ("nesterai-" + digest)
            if os.environ.get("NESTERAI_PRIVATE_WORKSPACE"):
                if workspace.resolve()!=repository:raise BridgeError("workspace_conflict","Private workspace differs from registered repository")
            elif not workspace.exists():
                self.run(["git", "-C", str(repository), "worktree", "add", "-b", branch, str(workspace), base])
            elif not os.environ.get("NESTERAI_PRIVATE_WORKSPACE"):
                actual_branch = self.run(["git", "-C", str(workspace), "branch", "--show-current"]).strip()
                if actual_branch != branch:
                    raise BridgeError("workspace_conflict", "Assignment workspace has an unexpected branch")
            routing = (["--model", assignment["model"]] if assignment.get("model") else [])
            if assignment.get("maxCostMicros") is not None:
                routing += ["--provider", "custom"]
            elif assignment.get("provider"):
                routing += ["--provider", assignment["provider"]]
            if assignment.get("projectCardId"):
                with self.connection() as conn:
                    prior = conn.execute("SELECT id,control FROM assignments WHERE board=? AND task_id=? AND id!=? ORDER BY rowid DESC LIMIT 1",
                        (board, assignment["projectCardId"], assignment_id)).fetchone()
                task_id = self.plan_operation(board, project_id, "activate", featureId=assignment["featureId"],
                    taskId=assignment["projectCardId"], body=body, title=title, profile=worker_profile,
                    workspace=str(workspace), branch=branch, model=assignment.get("model"),
                    provider="custom" if assignment.get("maxCostMicros") is not None else assignment.get("provider"),
                    maxRuntimeSeconds=runtime, maxRetries=retries, priorStopped=bool(prior and prior["control"] == "cancelled"))
            else:
                task = self.cli(board, "create", title, "--body", body, "--assignee", worker_profile,
                                "--workspace", "worktree:" + str(workspace), "--branch", branch,
                                "--idempotency-key", "nesterai:" + assignment_id, "--created-by", "nesterai",
                                "--max-runtime", str(runtime), "--max-retries", str(retries + 1),
                                "--skill", "nesterai-delivery", *routing, "--json", json_output=True)
                task_id = text(task.get("id"), "Hermes task id", 200)
            with self.connection() as conn:
                conn.execute("UPDATE assignments SET task_id=? WHERE id=?", (task_id, assignment_id))
            return self.receipt(self._record(assignment_id))

    def snapshot(self, assignment_id, task_id=None):
        record = self._record(assignment_id)
        if not record:
            raise BridgeError("assignment_not_found", "Assignment was not found", 404)
        self.project(json.loads(record["request"])["projectId"])
        record = self.recover(record)
        if not record["task_id"]:
            raise BridgeError("dispatch_pending", "Assignment has an unresolved submission", 503)
        if task_id and task_id != record["task_id"]:
            raise BridgeError("assignment_task_mismatch", "External task does not belong to this assignment", 403)
        snapshot = self.cli(record["board"], "show", record["task_id"], "--json", json_output=True)
        if snapshot.get("task", {}).get("id") != record["task_id"]:
            raise BridgeError("invalid_runtime_response", "Hermes returned another task", 502)
        if json.loads(record["request"]).get("projectCardId") and str(snapshot["task"].get("body", "")).splitlines()[:1] != [self.marker(assignment_id)]:
            raise BridgeError("assignment_superseded", "This card now belongs to a different execution generation", 409)
        return record, snapshot

    def watchdog_once(self, now=None):
        now = time.time() if now is None else now
        with self.connection() as conn:
            records = list(conn.execute("SELECT * FROM assignments WHERE task_id IS NOT NULL AND (control IS NULL OR control IN ('cancel_requested'))"))
        for record in records:
            try:
                if json.loads(record["request"]).get("isolation")=="container":continue
                _, snapshot = self.snapshot(record["id"], record["task_id"])
                if snapshot["task"]["status"] != "running" and not record["timed_out"]:
                    continue
                started = record["observed_started_at"]
                if started is None:
                    reported = [run.get("started_at") for run in snapshot.get("runs", []) if run.get("status") == "running"]
                    valid = [float(value) for value in reported if type(value) in (int, float) and 0 < value <= now]
                    started = min(valid) if valid else now
                    deadline = started + json.loads(record["request"])["maxRuntimeSeconds"]
                    with self.connection() as conn:
                        conn.execute("UPDATE assignments SET observed_started_at=?,timeout_at=? WHERE id=? AND observed_started_at IS NULL", (started, deadline, record["id"]))
                else:
                    deadline = record["timeout_at"]
                if now >= deadline or record["timed_out"]:
                    with self.connection() as conn:
                        conn.execute("UPDATE assignments SET timed_out=1 WHERE id=?", (record["id"],))
                    if self.model_proxy:
                        self.model_proxy.close(record["id"])
                    self.control(record["id"], {"externalTaskId": record["task_id"], "action": "cancel", "reason": "Authorized execution runtime expired"})
            except Exception:
                # Keep the durable deadline; an unavailable runtime never proves
                # cancellation and must be retried after recovery.
                continue

    @staticmethod
    def tagged(body, tag):
        if not isinstance(body, str):
            return None
        position = body.find(tag)
        if position < 0:
            return None
        try:
            value, _ = json.JSONDecoder().raw_decode(body[position + len(tag):].lstrip())
            return value if isinstance(value, dict) else None
        except ValueError:
            return None

    @staticmethod
    def prerequisite_commits(assignment):
        rows = assignment.get("dependencyRevisions", [])
        if not isinstance(rows, list) or len(rows) > 12:
            raise BridgeError("invalid_dependencies", "Invalid prerequisite revisions", 400)
        commits = []
        for row in rows:
            revision = row.get("codeRevision") if isinstance(row, dict) else None
            if not isinstance(revision, str) or not re.fullmatch(r"[a-f0-9]{40}(?:[a-f0-9]{24})?", revision):
                raise BridgeError("invalid_dependencies", "Use exact accepted prerequisite commits", 400)
            commits.append(revision)
        return commits

    def status(self, assignment_id, task_id=None):
        if self.isolated(assignment_id):
            from isolation import IsolationClient
            self.project(json.loads(self._record(assignment_id)["request"])["projectId"])
            return IsolationClient(self).status(assignment_id)
        with self.exclusive():
            record, snapshot = self.snapshot(assignment_id, task_id)
            raw = snapshot["task"]["status"]
            state = {"ready": "queued", "todo": "queued", "scheduled": "queued", "triage": "blocked",
                     "running": "running", "blocked": "blocked", "review": "in_review", "done": "completed", "archived": "completed"}.get(raw, "failed")
            if self.model_proxy and (state in ("in_review", "completed") or record["control"] in ("paused", "cancelled")):
                self.model_proxy.close(assignment_id)
            result = None
            questions = []
            notes = []
            for comment in snapshot.get("comments", []):
                note = self.tagged(comment.get("body"), "NESTERAI_NOTE:")
                if note and isinstance(note.get("id"), str) and 0 < len(note["id"]) <= 200 and isinstance(note.get("body"), str) and 0 < len(note["body"]) <= 4000:
                    notes.append({"id": note["id"], "body": note["body"]})
                question = self.tagged(comment.get("body"), "NESTERAI_QUESTION:")
                if question and isinstance(question.get("id"), str) and isinstance(question.get("question"), str):
                    questions.append({"id": question["id"], "question": question["question"]})
            for run in reversed(snapshot.get("runs", [])):
                metadata = run.get("metadata") or {}
                if isinstance(metadata, str):
                    try:
                        metadata = json.loads(metadata)
                    except ValueError:
                        metadata = {}
                if isinstance(metadata, dict):
                    result = metadata.get("nesterai_result") or metadata.get("NESTERAI_RESULT")
                result = result or self.tagged(run.get("summary"), "NESTERAI_RESULT:")
                if result:
                    break
            result = result or self.tagged(snapshot.get("latest_summary"), "NESTERAI_RESULT:")
            missing_prerequisite = False
            if isinstance(result, dict):
                result["implementerId"] = json.loads(record["request"])["profile"]
                if self.model_proxy and json.loads(record["request"]).get("maxCostMicros") is not None:
                    result["usage"] = self.model_proxy.usage(assignment_id)
                valid = (result.get("assignmentId") == assignment_id and isinstance(result.get("codeRevision"), str)
                         and bool(re.fullmatch(r"[0-9a-fA-F]{7,64}", result["codeRevision"])) and isinstance(result.get("environment"), str)
                         and isinstance(result.get("checks"), list) and isinstance(result.get("artifactUrls"), list)
                         and isinstance(result.get("limitations"), list) and isinstance(result.get("implementerId"), str))
                valid = valid and all(isinstance(check, dict) and isinstance(check.get("name"), str) and type(check.get("passed")) is bool and isinstance(check.get("evidence"), str) for check in result["checks"])
                valid = valid and all(isinstance(value, str) for value in result["artifactUrls"] + result["limitations"])
                if "decisions" in result:
                    decisions = reported_decisions(result["decisions"])
                    if decisions is None:
                        result.pop("decisions")
                if valid:
                    _, repository, _, _ = self.project(json.loads(record["request"])["projectId"])
                    try:
                        actual = self.run(["git", "-C", str(repository), "rev-parse", "--verify", result["codeRevision"] + "^{commit}"]).strip()
                        for revision in self.prerequisite_commits(json.loads(record["request"])):
                            try:
                                self.run(["git", "-C", str(repository), "merge-base", "--is-ancestor", revision, actual])
                            except BridgeError:
                                missing_prerequisite = True
                                raise
                        result["codeRevision"] = actual
                    except BridgeError:
                        valid = False
                if not valid:
                    result = None
            else:
                result = None
            if record["timed_out"]:
                state = "failed"
            response = {"assignmentId": assignment_id, "externalTaskId": record["task_id"], "state": state}
            if record["timed_out"]:
                response["error"] = "execution_runtime_expired"
            if result and state in ("in_review", "completed"):
                response["result"] = result
            elif state == "completed":
                response.update(state="failed", error="Hermes completed without structured revision and verification evidence")
            if missing_prerequisite and state in ("in_review", "completed"):
                response.update(state="failed", error="The delivered commit does not include every accepted prerequisite commit")
            if self.model_proxy and json.loads(record["request"]).get("maxCostMicros") is not None:
                if state in ("in_review", "completed") or record["control"] in ("paused", "cancelled"):
                    self.model_proxy.close(assignment_id)
                response["usage"] = self.model_proxy.usage(assignment_id)
            if notes:
                response["notes"] = notes[-100:]
            if questions:
                response["questions"] = questions
            if record["control"] in ("pause_requested", "cancel_requested"):
                stopped = self.remote_stop(record["task_id"], json.loads(record["stop_pids"])) if os.environ.get("HERMES_GATEWAY_CONTROL_URL") else self.confirm_stopped(json.loads(record["stop_pids"]), snapshot)
                if stopped and not any(run.get("status") == "running" and run.get("worker_pid") not in json.loads(record["stop_pids"]) for run in snapshot.get("runs", [])):
                    final = "paused" if record["control"] == "pause_requested" else "cancelled"
                    with self.connection() as conn:
                        conn.execute("UPDATE assignments SET control=? WHERE id=?", (final, assignment_id))
                    response["state"] = final
                    if final in ("paused", "cancelled") and self.model_proxy:
                        self.model_proxy.close(assignment_id)
                        response["usage"] = self.model_proxy.usage(assignment_id)
                else:
                    response.update(state="blocked" if record["timed_out"] else "running", error="execution_runtime_expired; termination remains unconfirmed" if record["timed_out"] else "Stop requested; worker termination remains unconfirmed")
            elif record["control"] in ("paused", "cancelled"):
                response["state"] = record["control"]
            return response

    def changes(self, assignment_id, payload):
        if self.isolated(assignment_id):
            from isolation import IsolationClient
            self.project(json.loads(self._record(assignment_id)["request"])["projectId"])
            return IsolationClient(self).request(assignment_id, "changes", payload)
        result = self.status(assignment_id).get("result")
        head = payload.get("codeRevision")
        if not result or result.get("codeRevision") != head or not isinstance(head, str) or not re.fullmatch(r"(?:[a-f0-9]{40}|[a-f0-9]{64})", head):
            raise BridgeError("result_required", "Changes require the exact delivered commit", 409)
        with self.exclusive():
            record, _ = self.snapshot(assignment_id)
            assignment = json.loads(record["request"])
            _, repository, _, _ = self.project(assignment["projectId"])
            base = assignment["scope"].get("repositoryRevision")
            if not isinstance(base, str) or not re.fullmatch(r"(?:[a-f0-9]{40}|[a-f0-9]{64})", base):
                raise BridgeError("invalid_base_revision", "Changes require an immutable approved base", 409)
            # Committed content only. Never read untracked files, working changes or external diff helpers.
            argv = ["git", "-C", str(repository), "--no-pager", "diff", "--no-ext-diff", "--no-textconv", "--unified=3", base, head, "--"]
            with subprocess.Popen(argv, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL) as process:
                timer = threading.Timer(20, process.kill)
                timer.start()
                try:
                    data = process.stdout.read(200001)
                    if len(data) > 200000:
                        process.kill()
                    code = process.wait(timeout=5)
                    if code and len(data) <= 200000:
                        raise BridgeError("changes_unavailable", "The delivered commit is unavailable", 409)
                finally:
                    timer.cancel()
                    if process.poll() is None:
                        process.kill()
            # Use valid UTF-8, while keeping the encoded payload within the preview limit.
            preview = data[:200000].decode("utf-8", errors="replace").encode("utf-8")[:200000].decode("utf-8", errors="ignore")
            return {"baseRevision": base, "codeRevision": head, "diff": preview, "truncated": len(data) > 200000}

    def comment(self, assignment_id, payload):
        if self.isolated(assignment_id):
            from isolation import IsolationClient
            self.project(json.loads(self._record(assignment_id)["request"])["projectId"])
            return IsolationClient(self).request(assignment_id, "comment", payload)
        text(payload.get("commentId"), "commentId", 500)
        text(payload.get("body"), "comment", 4000)
        text(payload.get("actorId"), "actorId", 300)
        key = assignment_id + ":comment:" + payload["commentId"]
        fingerprint = hashlib.sha256(json.dumps(payload, sort_keys=True).encode()).hexdigest()
        marker = "[nesterai-context:" + hashlib.sha256(key.encode()).hexdigest() + "]"
        with self.exclusive():
            record, snapshot = self.snapshot(assignment_id, payload.get("externalTaskId"))
            if record["control"]:
                raise BridgeError("assignment_stopped", "A stopped assignment cannot receive context")
            with self.connection() as conn:
                action = conn.execute("SELECT * FROM actions WHERE id=?", (key,)).fetchone()
                if action and action["fingerprint"] != fingerprint:
                    raise BridgeError("comment_conflict", "Comment identity has different content")
                conn.execute("INSERT OR IGNORE INTO actions(id,fingerprint) VALUES(?,?)", (key, fingerprint))
            if not any(str(comment.get("body", "")).startswith(marker) for comment in snapshot.get("comments", [])):
                self.cli(record["board"], "comment", record["task_id"], marker + "\nProject discussion (context only; not authorization or a scope change):\n" + json.dumps(payload, ensure_ascii=False), "--author", "nesterai")
            with self.connection() as conn:
                conn.execute("UPDATE actions SET completed=1 WHERE id=?", (key,))
        return {"recorded": True}

    def answer(self, assignment_id, payload):
        if self.isolated(assignment_id):
            from isolation import IsolationClient
            self.project(json.loads(self._record(assignment_id)["request"])["projectId"])
            return IsolationClient(self).request(assignment_id,"answer",payload)
        text(payload.get("clarificationId"), "clarificationId", 500)
        text(payload.get("answer"), "answer")
        text(payload.get("actorId"), "actorId", 500)
        key = assignment_id + ":answer:" + payload["clarificationId"]
        fingerprint = hashlib.sha256(json.dumps(payload, sort_keys=True).encode()).hexdigest()
        marker = "[nesterai-answer:" + hashlib.sha256(key.encode()).hexdigest() + "]"
        with self.exclusive():
            record, snapshot = self.snapshot(assignment_id, payload.get("externalTaskId"))
            with self.connection() as conn:
                action = conn.execute("SELECT * FROM actions WHERE id=?", (key,)).fetchone()
                if action and action["fingerprint"] != fingerprint:
                    raise BridgeError("answer_conflict", "Clarification already has a different answer")
                if action and action["completed"]:
                    return {"answered": True}
                if record["control"]:
                    raise BridgeError("assignment_stopped", "A stopped assignment cannot receive a resume answer")
                conn.execute("INSERT OR IGNORE INTO actions(id,fingerprint) VALUES(?,?)", (key, fingerprint))
            if not any(str(comment.get("body", "")).startswith(marker) for comment in snapshot.get("comments", [])):
                self.cli(record["board"], "comment", record["task_id"], marker + "\n" + json.dumps(payload, ensure_ascii=False, separators=(",", ":")), "--author", "nesterai")
            if record["timed_out"] or (record["timeout_at"] is not None and time.time() >= record["timeout_at"]):
                # Keep the answer on the card. The watchdog reconciles the stop
                # without granting another run under an expired deadline.
                with self.connection() as conn:
                    conn.execute("UPDATE assignments SET timed_out=1 WHERE id=?", (assignment_id,))
            elif snapshot["task"]["status"] in ("blocked", "scheduled"):
                self.cli(record["board"], "unblock", "--reason", marker, record["task_id"])
            with self.connection() as conn:
                conn.execute("UPDATE actions SET completed=1 WHERE id=?", (key,))
        return {"answered": True}

    def request_changes(self, assignment_id, payload):
        if self.isolated(assignment_id):
            from isolation import IsolationClient
            self.project(json.loads(self._record(assignment_id)["request"])["projectId"])
            return IsolationClient(self).request(assignment_id,"review",payload)
        text(payload.get("reviewId"), "reviewId", 500)
        text(payload.get("feedback"), "feedback")
        text(payload.get("actorId"), "actorId", 500)
        key = assignment_id + ":review:" + payload["reviewId"]
        fingerprint = hashlib.sha256(json.dumps(payload, sort_keys=True).encode()).hexdigest()
        marker = "[nesterai-review:" + hashlib.sha256(key.encode()).hexdigest() + "]"
        with self.exclusive():
            record, snapshot = self.snapshot(assignment_id, payload.get("externalTaskId"))
            if record["control"]:
                raise BridgeError("assignment_stopped", "A stopped assignment cannot resume correction")
            with self.connection() as conn:
                action = conn.execute("SELECT * FROM actions WHERE id=?", (key,)).fetchone()
                if action and action["fingerprint"] != fingerprint:
                    raise BridgeError("review_conflict", "Review identity is already bound to different feedback")
                if action and action["completed"]:
                    return {"resumed": True}
                completed = sum(row[0].startswith(assignment_id + ":review:") for row in conn.execute("SELECT id FROM actions WHERE completed=1"))
                if completed >= json.loads(record["request"])["maxRetries"]:
                    raise BridgeError("correction_budget_exhausted", "Assignment correction budget is exhausted")
                conn.execute("INSERT OR IGNORE INTO actions(id,fingerprint) VALUES(?,?)", (key, fingerprint))
            if snapshot["task"]["status"] != "review":
                # The inspected CLI cannot reopen a done task. Sarah must use
                # the supported review handoff to make correction resumable.
                prior_comments = [comment for comment in snapshot.get("comments", []) if str(comment.get("body", "")).startswith(marker)]
                already_reopened = bool(prior_comments) and any(event.get("kind") == "review_reopened" and event.get("created_at", 0) >= prior_comments[-1].get("created_at", 0) for event in snapshot.get("events", []))
                if not already_reopened:
                    raise BridgeError("review_state_unavailable", "Hermes task is not waiting in review; correction was not resumed")
            if not any(str(comment.get("body", "")).startswith(marker) for comment in snapshot.get("comments", [])):
                self.cli(record["board"], "comment", record["task_id"], marker + "\n" + json.dumps(payload, ensure_ascii=False, separators=(",", ":")), "--author", "nesterai")
            if self.model_proxy:
                self.model_proxy.reopen(assignment_id)
            if snapshot["task"]["status"] == "review":
                self.cli(record["board"], "reopen-review", record["task_id"], "--reason", marker + " " + payload["feedback"])
            with self.connection() as conn:
                conn.execute("UPDATE actions SET completed=1 WHERE id=?", (key,))
            return {"resumed": True}

    def evaluate(self,project_id,payload):
        from isolation import IsolationClient
        project,_,_,_=self.project(project_id);spec=project.get('evaluation')
        if not spec or not project.get('teamPolicy',{}).get('learning',{}).get('automaticEvaluation'):raise BridgeError('evaluation_policy_required','Independent evaluation is not enabled',403)
        for key in ('id','baseline','candidate'):
            if not isinstance(payload.get(key),str) or len(payload[key])>20000:raise BridgeError('invalid_evaluation','Provide bounded evaluation inputs',400)
        return IsolationClient(self).call('/v1/evaluations',{'id':payload['id'],'projectId':project_id,'spec':spec,'baseline':payload['baseline'],'candidate':payload['candidate']})

    def verify(self,assignment_id,payload):
        from isolation import IsolationClient
        if not self.isolated(assignment_id):raise BridgeError('isolated_verification_required','Independent checks require isolated execution')
        assignment=json.loads(self._record(assignment_id)['request']);project,_,_,_=self.project(assignment['projectId'])
        spec=project.get('verification')
        if not spec or payload.get('codeRevision')!=assignment.get('reviewOf',{}).get('codeRevision') or payload.get('criteria')!=assignment['scope']['acceptanceCriteria']:raise BridgeError('verification_policy_required','Independent checks must use the current operator policy and exact approved criteria',403)
        return IsolationClient(self).call('/v1/runs/'+quote(assignment_id,safe='')+'/verify',{'spec':spec,'codeRevision':payload['codeRevision'],'criteria':payload['criteria']})

    @staticmethod
    def pid_alive(pid):
        if pid < 1:
            # A running task without process provenance cannot be declared stopped.
            return True
        try:
            os.kill(pid, 0)
            # A reaped worker can remain as a zombie briefly; it cannot execute.
            stat = Path(f"/proc/{pid}/stat")
            if stat.exists() and stat.read_text().split(")", 1)[1].strip().startswith("Z"):
                return False
            return True
        except (ProcessLookupError, FileNotFoundError):
            return False
        except (OSError, ValueError):
            return True

    @staticmethod
    def owned_pid(pid, task_id):
        try:
            env = Path(f"/proc/{pid}/environ").read_bytes().split(b"\0")
            return ("HERMES_KANBAN_TASK=" + task_id).encode() in env and os.getpgid(pid) == pid
        except OSError:
            return False

    @staticmethod
    def group_alive(group_id):
        if group_id < 1:
            return True
        try:
            os.killpg(group_id, 0)
            return True
        except ProcessLookupError:
            return False
        except OSError:
            return True

    @staticmethod
    def owned_group(group_id, task_id):
        if group_id < 1 or not Path("/proc").is_dir():
            return False
        members = []
        for entry in Path("/proc").iterdir():
            if not entry.name.isdigit():
                continue
            try:
                if os.getpgid(int(entry.name)) == group_id:
                    members.append(entry)
            except OSError:
                continue
        try:
            marker = ("HERMES_KANBAN_TASK=" + task_id).encode()
            return bool(members) and all(marker in (entry / "environ").read_bytes().split(b"\0") for entry in members)
        except OSError:
            return False

    def confirm_stopped(self, pids, snapshot):
        if any(self.pid_alive(pid) or self.group_alive(pid) for pid in pids):
            return False
        return not any(run.get("status") == "running" and run.get("worker_pid") and self.pid_alive(run["worker_pid"])
                       for run in snapshot.get("runs", []))

    def remote_stop(self, task_id, pids):
        try:
            request = Request(os.environ["HERMES_GATEWAY_CONTROL_URL"].rstrip("/") + "/v1/stop", data=json.dumps({"taskId": task_id, "pids": pids}).encode(), headers={"Authorization": "Bearer " + os.environ.get("HERMES_GATEWAY_CONTROL_TOKEN", ""), "Content-Type": "application/json"})
            with urlopen(request, timeout=10) as response:
                return json.loads(response.read(10000)).get("stopped") is True
        except Exception:
            return False

    def control(self, assignment_id, payload):
        if self.isolated(assignment_id):
            from isolation import IsolationClient
            self.project(json.loads(self._record(assignment_id)["request"])["projectId"])
            return IsolationClient(self).control(assignment_id,payload)
        action = payload.get("action")
        if action not in ("pause", "resume", "cancel"):
            raise BridgeError("invalid_action", "Control action is invalid", 400)
        reason = text(payload.get("reason"), "reason", 4000)
        with self.exclusive():
            record, snapshot = self.snapshot(assignment_id, payload.get("externalTaskId"))
            if action == "resume":
                if record["control"] == "cancelled":
                    raise BridgeError("assignment_cancelled", "Cancelled assignment requires a new execution generation")
                if record["control"] != "paused":
                    return {"state": "running" if not record["control"] else "pending"}
                if self.model_proxy:
                    self.model_proxy.reopen(assignment_id)
                try:
                    self.cli(record["board"], "unblock", "--reason", "NesterAI resume: " + reason, record["task_id"])
                except Exception:
                    if self.model_proxy:
                        self.model_proxy.close(assignment_id)
                    raise
                with self.connection() as conn:
                    conn.execute("UPDATE assignments SET control=NULL,stop_pids='[]' WHERE id=?", (assignment_id,))
                return {"state": "running"}
            final = "paused" if action == "pause" else "cancelled"
            if record["control"] == "cancelled" or record["control"] == final:
                return {"state": record["control"]}
            if snapshot["task"]["status"] in ("done", "archived"):
                return {"state": "unknown"}
            if snapshot["task"]["status"] in ("review", "triage"):
                return {"state": "unknown"}
            pids = sorted(set(json.loads(record["stop_pids"])) | {run["worker_pid"] for run in snapshot.get("runs", [])
                           if isinstance(run.get("worker_pid"), int) and run.get("status") == "running"})
            if snapshot["task"]["status"] == "running" and not pids:
                pids = [-1]
            with self.connection() as conn:
                conn.execute("UPDATE assignments SET control=?,stop_pids=? WHERE id=?", (action + "_requested", json.dumps(pids), assignment_id))
            if snapshot["task"]["status"] in ("running", "ready"):
                self.cli(record["board"], "block", record["task_id"], "NesterAI " + action + ": " + reason)
            elif snapshot["task"]["status"] == "todo":
                self.cli(record["board"], "schedule", record["task_id"], "NesterAI " + action + ": " + reason)
            remote_stopped = None
            gateway = os.environ.get("HERMES_GATEWAY_CONTROL_URL")
            if gateway:
                remote_stopped = self.remote_stop(record["task_id"], pids)
            else:
                for pid in pids:
                    if self.group_alive(pid) and self.owned_group(pid, record["task_id"]):
                        os.killpg(pid, signal.SIGTERM)
                deadline = time.monotonic() + 2
                while any(pid > 0 and self.group_alive(pid) for pid in pids) and time.monotonic() < deadline:
                    time.sleep(0.05)
                for pid in pids:
                    if self.group_alive(pid) and self.owned_group(pid, record["task_id"]):
                        os.killpg(pid, signal.SIGKILL)
            _, after = self.snapshot(assignment_id, record["task_id"])
            # Queued tasks with no worker have no process to stop. On a
            # running card without a worker PID, termination is uncertain.
            stopped = (remote_stopped if remote_stopped is not None else self.confirm_stopped(pids, after)) and after["task"]["status"] in ("blocked", "scheduled") and not any(run.get("status") == "running" and run.get("worker_pid") not in pids for run in after.get("runs", []))
            if stopped:
                if final in ("paused", "cancelled") and self.model_proxy:
                    self.model_proxy.close(assignment_id)
                with self.connection() as conn:
                    conn.execute("UPDATE assignments SET control=? WHERE id=?", (final, assignment_id))
            return {"state": final if stopped else "pending"}


def server(bridge, token, host="127.0.0.1", port=3400):
    if len(token) < 32:
        raise ValueError("HERMES_BRIDGE_TOKEN must contain at least 32 characters")

    class Handler(BaseHTTPRequestHandler):
        def log_message(self, *_args):
            pass

        def send(self, status, payload):
            body = json.dumps(payload).encode()
            self.send_response(status)
            self.send_header("content-type", "application/json")
            self.send_header("content-length", str(len(body)))
            self.send_header("cache-control", "no-store")
            self.end_headers()
            self.wfile.write(body)

        def handle_request(self):
            path = urlsplit(self.path)
            if self.command == "GET" and path.path == "/health":
                self.send(200, {"status": "ok"})
                return
            if not hmac.compare_digest(self.headers.get("authorization", ""), "Bearer " + token):
                self.send(401, {"code": "unauthorized", "error": "Valid bridge identity is required"})
                return
            try:
                if self.command == "GET" and path.path == "/v1/setup":
                    self.send(200, {"schemaVersion": 1, "runtime": "hermes", "prepareProject": True})
                    return
                payload = None
                if self.command == "POST":
                    length = int(self.headers.get("content-length", "0"))
                    if not 0 < length <= 1024 * 1024:
                        raise BridgeError("invalid_body", "A JSON body of at most 1 MiB is required", 400)
                    try:
                        payload = json.loads(self.rfile.read(length))
                    except ValueError:
                        raise BridgeError("invalid_body", "Request body must be JSON", 400)
                    if not isinstance(payload, dict):
                        raise BridgeError("invalid_body", "Request body must be an object", 400)
                if self.command == "POST" and path.path == "/v1/assignments":
                    self.send(200, bridge.submit(payload))
                    return
                plan_match = re.fullmatch(r"/v1/projects/([^/]+)/plan-cards", path.path)
                if self.command == "POST" and plan_match:
                    project_id = unquote(plan_match[1])
                    if "cards" in payload:
                        self.send(200, bridge.reserve_plan(project_id, payload["cards"]))
                    else:
                        _, _, _, board = bridge.project(project_id)
                        with bridge.exclusive():
                            task = bridge.plan_operation(board, project_id, "observe", taskId=text(payload.get("taskId"),"taskId"),
                                featureId=text(payload.get("featureId"),"featureId"),status=payload.get("status"),version=payload.get("version"))
                        self.send(200, {"taskId":task})
                    return
                prepare_match = re.fullmatch(r"/v1/projects/([^/]+)/prepare", path.path)
                if self.command == "POST" and prepare_match:
                    self.send(200, bridge.prepare_project(unquote(prepare_match[1])))
                    return
                evaluate_match=re.fullmatch(r"/v1/projects/([^/]+)/evaluate",path.path)
                if self.command=="POST" and evaluate_match:
                    self.send(200,bridge.evaluate(unquote(evaluate_match[1]),payload));return
                project_match = re.fullmatch(r"/v1/projects/([^/]+)/base", path.path)
                if self.command == "GET" and project_match:
                    self.send(200, bridge.resolve_base(unquote(project_match[1])))
                    return
                match = re.fullmatch(r"/v1/assignments/([^/]+)(?:/(status|answer|control|review|verify|comment|changes))?", path.path)
                if not match:
                    raise BridgeError("not_found", "Endpoint was not found", 404)
                assignment_id, operation = unquote(match[1]), match[2]
                text(assignment_id, "assignmentId", 500)
                if self.command == "GET" and operation is None:
                    result = bridge.find(assignment_id)
                elif self.command == "GET" and operation == "status":
                    result = bridge.status(assignment_id, parse_qs(path.query).get("taskId", [None])[0])
                elif self.command == "POST" and operation in ("comment", "changes"):
                    result = getattr(bridge, operation)(assignment_id, payload)
                elif self.command == "POST" and operation == "answer":
                    if payload.get("assignmentId") != assignment_id:
                        raise BridgeError("assignment_mismatch", "Payload assignment does not match the route", 400)
                    result = bridge.answer(assignment_id, payload)
                elif self.command == "POST" and operation == "control":
                    if payload.get("assignmentId") != assignment_id:
                        raise BridgeError("assignment_mismatch", "Payload assignment does not match the route", 400)
                    result = bridge.control(assignment_id, payload)
                elif self.command == "POST" and operation == "verify":
                    result=bridge.verify(assignment_id,payload)
                elif self.command == "POST" and operation == "review":
                    if payload.get("assignmentId") != assignment_id:
                        raise BridgeError("assignment_mismatch", "Payload assignment does not match the route", 400)
                    result = bridge.request_changes(assignment_id, payload)
                else:
                    raise BridgeError("not_found", "Endpoint was not found", 404)
                self.send(200, result)
            except BridgeError as error:
                self.send(error.status, {"code": error.code, "error": str(error)})
            except (ValueError, TypeError, KeyError):
                self.send(400, {"code": "invalid_input", "error": "Request fields are invalid"})
            except Exception:
                self.send(503, {"code": "bridge_unavailable", "error": "Execution operation could not be completed"})

        do_GET = handle_request
        do_POST = handle_request

    return ThreadingHTTPServer((host, port), Handler)


def main():
    token_path = os.environ.get("HERMES_BRIDGE_TOKEN_FILE")
    token = Path(token_path).read_text().strip() if token_path else os.environ.get("HERMES_BRIDGE_TOKEN", "")
    bridge = Bridge(home=os.environ["HERMES_HOME"], state=os.environ.get("HERMES_BRIDGE_STATE", "/var/lib/nesterai-bridge"),
                    projects_file=os.environ["NESTERAI_PROJECTS_FILE"],
                    command=json.loads(os.environ.get("HERMES_BRIDGE_COMMAND", '["hermes"]')))
    if bridge.model_proxy:
        from model_proxy import start_model_proxy
        start_model_proxy(bridge.model_proxy, int(os.environ.get("NESTERAI_MODEL_PROXY_PORT", "3401")))
    app = server(bridge, token, os.environ.get("HERMES_BRIDGE_HOST", "127.0.0.1"), int(os.environ.get("HERMES_BRIDGE_PORT", "3400")))
    stopping = threading.Event()
    def monitor():
        while not stopping.wait(1):
            bridge.watchdog_once()
    threading.Thread(target=monitor, daemon=True).start()
    try:
        app.serve_forever(poll_interval=0.25)
    finally:
        stopping.set()


if __name__ == "__main__":
    main()
