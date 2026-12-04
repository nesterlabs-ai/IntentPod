import concurrent.futures
import importlib.util
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import threading
import time
import unittest
from urllib.error import HTTPError
from urllib.request import Request, urlopen

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))
from bridge import Bridge, BridgeError, reported_decisions, server
from setup import initialize, configured_base_url


class BridgeTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.root = Path(self.temp.name)
        self.repo = self.root / "repo"
        self.repo.mkdir()
        for argv in (["git", "init", "-b", "main"], ["git", "config", "user.name", "Fixture"],
                     ["git", "config", "user.email", "fixture@example.test"], ["git", "commit", "--allow-empty", "-m", "fixture"]):
            subprocess.run(argv, cwd=self.repo, check=True, capture_output=True)
        self.projects = self.root / "projects.json"
        self.projects.write_text(json.dumps({"projects": [{"id": "demo", "repository": {"url": "https://example.test/repo.git", "baseBranch": "main", "workspacePath": str(self.repo)}, "execution": {"profile": "sarah"}}]}))
        self.command = [sys.executable, str(ROOT / "tests" / "fake_hermes.py")]
        self.bridge = Bridge(home=self.root / "home", state=self.root / "state", projects_file=self.projects, command=self.command)
        self.assignment = {"id": "a/1", "projectId": "demo", "featureId": "f1", "boardTaskId": "issue1", "scopeHash": "scope1", "scope": {"title": "Fix a feature", "description": "Expected behavior", "acceptanceCriteria": ["works"], "sources": [{"id": "s", "source": "meeting"}]}, "repository": {"url": "https://example.test/repo.git", "baseBranch": "main", "workspacePath": str(self.repo)}, "profile": "sarah", "maxRuntimeSeconds": 300, "maxRetries": 2, "generation": 1, "createdAt": "2026-10-31T00:00:00Z"}

    def tearDown(self):
        self.temp.cleanup()

    def test_project_preparation_is_repeatable_and_never_dispatches_work(self):
        first = self.bridge.prepare_project('demo')
        self.assertEqual(first, self.bridge.prepare_project('demo'))
        self.assertEqual(first['projectId'], 'demo')
        data = json.loads((self.root / 'home' / 'fake-tasks.json').read_text())
        self.assertEqual(len(data['boards']), 1)
        self.assertEqual(data['tasks'], [])
        with self.assertRaises(BridgeError) as error:
            self.bridge.prepare_project('unregistered')
        self.assertEqual(error.exception.status, 403)

    def test_local_project_without_remote_prepares_and_dispatches_an_isolated_worktree(self):
        project = json.loads(self.projects.read_text())["projects"][0]
        project["repository"].update(url=str(self.repo), localPath=str(self.repo))
        project["repository"]["baseRevision"] = self.bridge.resolve_base("demo")["baseRevision"]
        self.projects.write_text(json.dumps({"projects": [project]}))
        self.assignment["repository"] = project["repository"]
        self.assertTrue(self.bridge.prepare_project("demo")["prepared"])
        receipt = self.bridge.submit(self.assignment)
        _, snapshot = self.bridge.snapshot(self.assignment["id"], receipt["externalTaskId"])
        workspace = Path(snapshot["task"]["workspace_path"])
        self.assertNotEqual(workspace, self.repo)
        self.assertEqual(subprocess.check_output(["git", "-C", str(workspace), "rev-parse", "HEAD"], text=True).strip(), project["repository"]["baseRevision"])
        self.assertEqual(subprocess.check_output(["git", "-C", str(self.repo), "remote"], text=True).strip(), "")

    def test_concurrent_submission_creates_one_remote_task_and_one_isolated_worktree(self):
        with concurrent.futures.ThreadPoolExecutor(max_workers=4) as pool:
            results = list(pool.map(lambda _: self.bridge.submit(self.assignment), range(4)))
        self.assertEqual(len({item["externalTaskId"] for item in results}), 1)
        data = json.loads((self.root / "home" / "fake-tasks.json").read_text())
        self.assertEqual(data["counter"], 1)
        workspace = Path(data["tasks"][0]["task"]["workspace_path"])
        self.assertNotEqual(workspace, self.repo)
        self.assertTrue((workspace / ".git").is_file())

    def test_recovery_finds_archived_task_after_lost_local_receipt(self):
        receipt = self.bridge.submit(self.assignment)
        self.bridge.cli("demo", "archive", receipt["externalTaskId"])
        with self.bridge.connection() as conn:
            conn.execute("UPDATE assignments SET task_id=NULL")
        restarted = Bridge(home=self.root / "home", state=self.root / "state", projects_file=self.projects, command=self.command)
        self.assertEqual(restarted.submit(self.assignment)["externalTaskId"], receipt["externalTaskId"])
        self.assertEqual(json.loads((self.root / "home" / "fake-tasks.json").read_text())["counter"], 1)

    def test_late_answer_is_recorded_without_restarting_an_expired_run(self):
        receipt = self.bridge.submit(self.assignment)
        task = receipt["externalTaskId"]
        self.bridge.cli("demo", "block", task, "Waiting for clarification")
        with self.bridge.connection() as conn:
            conn.execute("UPDATE assignments SET observed_started_at=1, timeout_at=301 WHERE id=?", (self.assignment["id"],))
        payload = {"externalTaskId": task, "clarificationId": "q", "actorId": "owner", "answer": "Use fictional data"}
        self.bridge.answer(self.assignment["id"], payload)
        self.bridge.watchdog_once()
        self.bridge.answer(self.assignment["id"], payload)
        record, snapshot = self.bridge.snapshot(self.assignment["id"], task)
        self.assertEqual(snapshot["task"]["status"], "blocked")
        self.assertEqual(len([c for c in snapshot["comments"] if "[nesterai-answer:" in c["body"]]), 1)
        self.assertEqual(record["timed_out"], 1)
        self.assertEqual(self.bridge.status(self.assignment["id"])["error"], "execution_runtime_expired")

    def test_shared_context_comment_recovers_after_restart_and_never_unblocks_work(self):
        receipt = self.bridge.submit(self.assignment)
        payload = {"externalTaskId": receipt["externalTaskId"], "commentId": "comment1", "actorId": "member:owner@example.test", "body": "Consider the existing formatter."}
        self.bridge.comment(self.assignment["id"], payload)
        restarted = Bridge(home=self.root / "home", state=self.root / "state", projects_file=self.projects, command=self.command)
        restarted.comment(self.assignment["id"], payload)
        snapshot = self.bridge.cli("demo", "show", receipt["externalTaskId"], "--json", json_output=True)
        self.assertEqual(len(snapshot["comments"]), 1)
        self.assertEqual(snapshot["task"]["status"], "ready")
        with self.assertRaises(BridgeError):
            restarted.comment(self.assignment["id"], {**payload, "body": "Changed content"})
        self.bridge.cli("demo", "comment", receipt["externalTaskId"], 'NESTERAI_NOTE: {"id":"note1","body":"Read the formatter tests."}', "--author", "sarah")
        self.assertEqual(self.bridge.status(self.assignment["id"])["notes"], [{"id":"note1","body":"Read the formatter tests."}])

    def test_code_preview_only_reads_the_exact_delivered_committed_revision(self):
        base = subprocess.check_output(["git", "-C", str(self.repo), "rev-parse", "HEAD"], text=True).strip()
        self.assignment["scope"]["repositoryRevision"] = base
        receipt = self.bridge.submit(self.assignment)
        snapshot = self.bridge.cli("demo", "show", receipt["externalTaskId"], "--json", json_output=True)
        workspace = Path(snapshot["task"]["workspace_path"])
        (workspace / "export.txt").write_text("implemented output\n")
        subprocess.run(["git", "-C", str(workspace), "add", "export.txt"], check=True, capture_output=True)
        subprocess.run(["git", "-C", str(workspace), "commit", "-m", "synthetic implementation"], check=True, capture_output=True)
        head = subprocess.check_output(["git", "-C", str(workspace), "rev-parse", "HEAD"], text=True).strip()
        result = {"assignmentId": self.assignment["id"], "codeRevision": head, "environment": "fixture", "checks": [], "artifactUrls": [], "limitations": [], "implementerId": "sarah"}
        self.bridge.cli("demo", "complete", receipt["externalTaskId"], "--metadata", json.dumps({"nesterai_result": result}))
        (workspace / "private.env").write_text("SYNTHETIC_UNTRACKED_VALUE")
        (workspace / "export.txt").write_text("SYNTHETIC_UNCOMMITTED_VALUE")
        preview = self.bridge.changes(self.assignment["id"], {"codeRevision": head})
        self.assertEqual(preview["baseRevision"], base)
        self.assertIn("implemented output", preview["diff"])
        self.assertNotIn("SYNTHETIC_", preview["diff"])
        with self.assertRaises(BridgeError):
            self.bridge.changes(self.assignment["id"], {"codeRevision": base})

    def test_changed_payload_cannot_reuse_assignment_identity(self):
        self.bridge.submit(self.assignment)
        changed = {**self.assignment, "scopeHash": "different"}
        with self.assertRaises(BridgeError) as error:
            self.bridge.submit(changed)
        self.assertEqual(error.exception.code, "assignment_conflict")

    def test_receipt_metadata_does_not_change_the_approved_assignment_identity(self):
        receipt = self.bridge.submit(self.assignment)
        repeated = self.bridge.submit({**self.assignment, 'externalTaskId': receipt['externalTaskId']})
        self.assertEqual(repeated['externalTaskId'], receipt['externalTaskId'])
        with self.assertRaises(BridgeError) as error:
            self.bridge.submit({**self.assignment, 'invalidatedAt': '2026-10-31T01:00:00Z'})
        self.assertEqual(error.exception.code, 'scope_invalidated')

    def test_unregistered_repository_and_profile_are_rejected(self):
        for changed in ({**self.assignment, "profile": "admin"}, {**self.assignment, "repository": {**self.assignment["repository"], "workspacePath": "/tmp"}}):
            with self.assertRaises(BridgeError) as error:
                self.bridge.submit(changed)
            self.assertEqual(error.exception.status, 403)

    def test_base_resolution_tracks_configured_branch_and_approved_commit_is_pinned(self):
        original = self.bridge.resolve_base('demo')['baseRevision']
        subprocess.run(['git', '-C', str(self.repo), 'commit', '--allow-empty', '-m', 'next'], check=True, capture_output=True)
        self.assertNotEqual(self.bridge.resolve_base('demo')['baseRevision'], original)
        approved = {**self.assignment, 'repository': {**self.assignment['repository'], 'baseRevision': original}}
        receipt = self.bridge.submit(approved)
        _, snapshot = self.bridge.snapshot(approved['id'], receipt['externalTaskId'])
        workspace = snapshot['task']['workspace_path']
        actual = subprocess.check_output(['git', '-C', workspace, 'rev-parse', 'HEAD'], text=True).strip()
        self.assertEqual(actual, original)

    def test_unrelated_commit_cannot_be_injected_as_the_approved_project_base(self):
        subprocess.run(['git', '-C', str(self.repo), 'checkout', '--orphan', 'unrelated'], check=True, capture_output=True)
        subprocess.run(['git', '-C', str(self.repo), 'commit', '--allow-empty', '-m', 'unrelated'], check=True, capture_output=True)
        unrelated = subprocess.check_output(['git', '-C', str(self.repo), 'rev-parse', 'HEAD'], text=True).strip()
        subprocess.run(['git', '-C', str(self.repo), 'checkout', 'main'], check=True, capture_output=True)
        with self.assertRaises(BridgeError) as error:
            self.bridge.submit({**self.assignment, 'repository': {**self.assignment['repository'], 'baseRevision': unrelated}})
        self.assertEqual(error.exception.code, 'base_revision_not_allowed')

    def test_bilingual_context_survives_cli_transport_and_large_context_is_rejected_before_dispatch(self):
        bilingual = {**self.assignment, 'scope': {**self.assignment['scope'], 'description': 'काम की स्पष्ट आवश्यकता। ' * 300}}
        receipt = self.bridge.submit(bilingual)
        _, snapshot = self.bridge.snapshot(bilingual['id'], receipt['externalTaskId'])
        self.assertIn('काम की स्पष्ट आवश्यकता', snapshot['task']['body'])
        too_large = {**self.assignment, 'id': 'oversized', 'scope': {**self.assignment['scope'], 'description': '🙂' * 30_000}}
        with self.assertRaises(BridgeError) as error:
            self.bridge.submit(too_large)
        self.assertEqual(error.exception.code, 'context_too_large')
        self.assertIsNone(self.bridge.find('oversized'))

    def test_completion_without_evidence_is_a_failure_and_result_metadata_is_returned(self):
        receipt = self.bridge.submit(self.assignment)
        self.bridge.cli("demo", "complete", receipt["externalTaskId"])
        self.assertEqual(self.bridge.status(self.assignment["id"])["state"], "failed")
        revision = subprocess.check_output(["git", "-C", str(self.repo), "rev-parse", "HEAD"], text=True).strip()
        result = {"assignmentId": self.assignment["id"], "codeRevision": revision, "environment": "fixture", "checks": [{"name": "check", "passed": True, "evidence": "output"}], "artifactUrls": [], "limitations": [], "implementerId": "sarah"}
        self.bridge.cli("demo", "complete", receipt["externalTaskId"], "--metadata", json.dumps({"nesterai_result": result}))
        self.assertEqual(self.bridge.status(self.assignment["id"])["result"], result)

    def test_reported_decisions_pass_through_and_malformed_ones_are_dropped(self):
        receipt = self.bridge.submit(self.assignment)
        revision = subprocess.check_output(["git", "-C", str(self.repo), "rev-parse", "HEAD"], text=True).strip()
        decisions = [{"topic": "Reading tables from PDF", "tried": ["Tesseract OCR"], "chosen": "pdfplumber", "reason": "OCR misread table rows"}]
        result = {"assignmentId": self.assignment["id"], "codeRevision": revision, "environment": "fixture", "checks": [{"name": "check", "passed": True, "evidence": "output"}], "artifactUrls": [], "limitations": [], "implementerId": "sarah", "decisions": decisions}
        self.bridge.cli("demo", "complete", receipt["externalTaskId"], "--metadata", json.dumps({"nesterai_result": result}))
        self.assertEqual(self.bridge.status(self.assignment["id"])["result"]["decisions"], decisions)
        # A malformed list never fails the delivery; it is simply not evidence.
        self.assertIsNone(reported_decisions([{"topic": "x", "tried": "Tesseract", "chosen": "y", "reason": "z"}]))
        self.assertIsNone(reported_decisions([{**decisions[0], "approved": True}]))
        self.assertIsNone(reported_decisions(decisions * 11))

    def test_delivery_must_include_the_exact_accepted_prerequisite(self):
        base = self.bridge.resolve_base("demo")["baseRevision"]
        subprocess.run(["git", "commit", "--allow-empty", "-m", "accepted prerequisite"], cwd=self.repo, check=True, capture_output=True)
        accepted = self.bridge.resolve_base("demo")["baseRevision"]
        self.assignment["dependencyRevisions"] = [{"featureId": "prerequisite", "codeRevision": accepted}]
        receipt = self.bridge.submit(self.assignment)
        for revision, expected in [(base, "failed"), (accepted, "completed")]:
            result = {"assignmentId": self.assignment["id"], "codeRevision": revision, "environment": "fixture", "checks": [], "artifactUrls": [], "limitations": []}
            self.bridge.cli("demo", "complete", receipt["externalTaskId"], "--metadata", json.dumps({"nesterai_result": result}))
            status = self.bridge.status(self.assignment["id"])
            self.assertEqual(status["state"], expected)
            self.assertEqual("result" in status, revision == accepted)
        with self.assertRaises(BridgeError):
            self.bridge.prerequisite_commits({"dependencyRevisions": [{"codeRevision": "HEAD"}]})

    def test_runtime_profile_overrides_the_model_reported_implementer_identity(self):
        receipt = self.bridge.submit(self.assignment)
        revision = subprocess.check_output(['git', '-C', str(self.repo), 'rev-parse', 'HEAD'], text=True).strip()
        reported = {'assignmentId': self.assignment['id'], 'codeRevision': revision, 'environment': 'fixture', 'checks': [], 'artifactUrls': [], 'limitations': [], 'implementerId': 'human-reviewer'}
        self.bridge.cli('demo', 'complete', receipt['externalTaskId'], '--metadata', json.dumps({'nesterai_result': reported}))
        self.assertEqual(self.bridge.status(self.assignment['id'])['result']['implementerId'], 'sarah')

    def test_review_feedback_resumes_once_and_old_result_is_not_reported_for_new_work(self):
        receipt = self.bridge.submit(self.assignment)
        revision = subprocess.check_output(["git", "-C", str(self.repo), "rev-parse", "HEAD"], text=True).strip()
        result = {"assignmentId": self.assignment["id"], "codeRevision": revision, "environment": "fixture", "checks": [], "artifactUrls": [], "limitations": [], "implementerId": "sarah"}
        self.bridge.cli("demo", "request-review", receipt["externalTaskId"], "--summary", "Implemented", "--metadata", json.dumps({"nesterai_result": result}))
        self.assertEqual(self.bridge.status(self.assignment["id"])["state"], "in_review")
        payload = {"externalTaskId": receipt["externalTaskId"], "reviewId": "review1", "feedback": "Handle the missing edge case", "actorId": "reviewer"}
        self.assertTrue(self.bridge.request_changes(self.assignment["id"], payload)["resumed"])
        self.assertTrue(self.bridge.request_changes(self.assignment["id"], payload)["resumed"])
        status = self.bridge.status(self.assignment["id"])
        self.assertEqual(status["state"], "queued")
        self.assertNotIn("result", status)

    def test_running_task_without_process_provenance_stays_pending_after_stop_and_poll(self):
        receipt = self.bridge.submit(self.assignment)
        path = self.root / "home" / "fake-tasks.json"
        data = json.loads(path.read_text())
        data["tasks"][0]["task"]["status"] = "running"
        path.write_text(json.dumps(data))
        response = self.bridge.control(self.assignment["id"], {"externalTaskId": receipt["externalTaskId"], "action": "cancel", "reason": "scope changed"})
        self.assertEqual(response["state"], "pending")
        self.assertEqual(self.bridge.status(self.assignment["id"])["state"], "running")

    @unittest.skipUnless(Path('/proc').is_dir(), 'Linux process provenance is required for confirmed worker termination')
    def test_cancel_terminates_only_the_verified_worker_process_group(self):
        receipt = self.bridge.submit(self.assignment)
        worker = subprocess.Popen([sys.executable, '-c', 'import time; time.sleep(60)'], env={**os.environ, 'HERMES_KANBAN_TASK': receipt['externalTaskId']}, start_new_session=True)
        try:
            path = self.root / 'home' / 'fake-tasks.json'
            data = json.loads(path.read_text())
            data['tasks'][0]['task']['status'] = 'running'
            data['tasks'][0]['runs'] = [{'status': 'running', 'worker_pid': worker.pid}]
            path.write_text(json.dumps(data))
            self.bridge.control(self.assignment['id'], {'externalTaskId': receipt['externalTaskId'], 'action': 'cancel', 'reason': 'scope changed'})
            worker.wait(timeout=5)
            self.assertEqual(self.bridge.status(self.assignment['id'])['state'], 'cancelled')
        finally:
            if worker.poll() is None:
                worker.terminate()
                worker.wait(timeout=5)

    def test_pause_and_resume_are_idempotent_and_cancelled_work_stays_cancelled(self):
        receipt = self.bridge.submit(self.assignment)
        payload = {"externalTaskId": receipt["externalTaskId"], "action": "pause", "reason": "review"}
        self.assertEqual(self.bridge.control(self.assignment["id"], payload), {"state": "paused"})
        self.assertEqual(self.bridge.control(self.assignment["id"], payload), {"state": "paused"})
        self.assertEqual(self.bridge.control(self.assignment["id"], {**payload, "action": "resume"}), {"state": "running"})
        self.assertEqual(self.bridge.control(self.assignment["id"], {**payload, "action": "cancel"}), {"state": "cancelled"})
        with self.assertRaises(BridgeError):
            self.bridge.control(self.assignment["id"], {**payload, "action": "resume"})

    def test_http_boundary_requires_identity_and_validates_task_mapping(self):
        app = server(self.bridge, "t" * 32, port=0)
        thread = threading.Thread(target=app.serve_forever, daemon=True)
        thread.start()
        base = f"http://127.0.0.1:{app.server_port}"
        try:
            with self.assertRaises(HTTPError) as error:
                urlopen(base + "/v1/assignments/none")
            self.assertEqual(error.exception.code, 401)
            with self.assertRaises(HTTPError) as setup_error:
                urlopen(base + "/v1/setup")
            self.assertEqual(setup_error.exception.code, 401)
            with urlopen(Request(base + "/v1/setup", headers={"authorization": "Bearer " + "t" * 32})) as response:
                self.assertEqual(json.load(response), {"schemaVersion": 1, "runtime": "hermes", "prepareProject": True})
            self.assertFalse((self.root / "home" / "fake-tasks.json").exists())
            request = Request(base + "/v1/assignments", data=json.dumps(self.assignment).encode(), headers={"authorization": "Bearer " + "t" * 32, "content-type": "application/json"})
            with urlopen(request) as response:
                self.assertEqual(json.load(response)["assignmentId"], self.assignment["id"])
            with self.assertRaises(HTTPError) as error:
                urlopen(Request(base + "/v1/assignments/a%2F1/status?taskId=another", headers={"authorization": "Bearer " + "t" * 32}))
            self.assertEqual(error.exception.code, 403)
        finally:
            app.shutdown()
            app.server_close()
            thread.join()

    def test_setup_rerun_preserves_operator_profile_configuration_and_state(self):
        result = initialize(self.root / "home", self.root / "repos", "fixture-model", "openai", command=self.command)
        config = Path(result["profile"]) / "config.yaml"
        self.assertEqual(json.loads(config.read_text())["model"]["default"], "fixture-model")
        config.write_text('{"operator":"custom"}')
        marker = Path(result["profile"]) / "auth.json"
        marker.write_text("preserve-me")
        initialize(self.root / "home", self.root / "repos", "another-model", "openai", command=self.command)
        self.assertEqual(config.read_text(), '{"operator":"custom"}')
        self.assertEqual(marker.read_text(), "preserve-me")

    def test_custom_provider_endpoint_is_saved_without_copying_credentials_and_preserved_on_rerun(self):
        result = initialize(self.root / 'home', self.root / 'repos', 'deepseek-chat', 'custom', command=self.command, base_url='https://api.deepseek.com/v1')
        home_config = json.loads((self.root / 'home' / 'config.yaml').read_text())
        profile_config = Path(result['profile']) / 'config.yaml'
        config = json.loads(profile_config.read_text())
        self.assertEqual(home_config['model']['base_url'], 'https://api.deepseek.com/v1')
        self.assertEqual(config['model']['base_url'], 'https://api.deepseek.com/v1')
        self.assertNotIn('api_key', config['model'])
        initialize(self.root / 'home', self.root / 'repos', 'another-model', 'custom', command=self.command, base_url='https://api.example.test/v1')
        self.assertEqual(json.loads(profile_config.read_text())['model']['base_url'], 'https://api.deepseek.com/v1')

    def test_compatibility_endpoint_fallback_only_applies_to_custom_or_auto_provider(self):
        env = {'OPENAI_BASE_URL': 'https://api.deepseek.com/v1'}
        self.assertEqual(configured_base_url('custom', env=env), env['OPENAI_BASE_URL'])
        self.assertEqual(configured_base_url('auto', env=env), env['OPENAI_BASE_URL'])
        self.assertIsNone(configured_base_url('openai', env=env))
        self.assertIsNone(configured_base_url('anthropic', env=env))
        with self.assertRaises(ValueError):
            configured_base_url('custom', explicit='https://credential@api.example.test/v1', env={})
        with self.assertRaises(ValueError):
            configured_base_url('custom', explicit='http://api.example.test/v1', env={})


@unittest.skipUnless(os.environ.get("HERMES_TEST_COMMAND"), "Set HERMES_TEST_COMMAND to exercise an installed Hermes CLI")
class RealHermesSmoke(unittest.TestCase):
    def setUp(self):
        BridgeTests.setUp(self)
        self.command = json.loads(os.environ["HERMES_TEST_COMMAND"])
        initialize(self.root / "home", self.root / "repos", "fixture-model", "openai", command=self.command)
        self.bridge = Bridge(home=self.root / "home", state=self.root / "state", projects_file=self.projects, command=self.command, timeout=120)

    tearDown = BridgeTests.tearDown

    def test_actual_cli_project_preparation_creates_one_empty_board(self):
        prepared = self.bridge.prepare_project('demo')
        self.assertEqual(self.bridge.prepare_project('demo'), prepared)
        self.assertEqual(prepared['board'], 'demo')
        tasks = self.bridge.cli('demo', 'list', '--json', json_output=True)
        self.assertEqual(tasks if isinstance(tasks, list) else tasks.get('tasks', []), [])

    def test_confirmed_plan_holds_each_card_and_activates_the_original_id_after_restart(self):
        cards = [{"featureId": key, "title": key, "description": "Fixture deliverable",
                  "dependencies": ["layout"] if key == "integration" else []}
                 for key in ("layout", "form", "integration")]
        ids = self.bridge.reserve_plan("demo", cards)
        self.assertEqual(len(set(ids.values())), 3)
        listing = lambda: self.bridge.cli("demo", "list", "--archived", "--json", json_output=True)
        self.assertTrue(all(card["status"] == "blocked" and not card["assignee"] for card in listing()))
        self.bridge = Bridge(home=self.root / "home", state=self.root / "state",
                             projects_file=self.projects, command=self.command)
        self.assertEqual(self.bridge.reserve_plan("demo", cards), ids)
        assignment = dict(self.assignment, featureId="layout", projectCardId=ids["layout"])
        receipt = self.bridge.submit(assignment)
        self.assertEqual(receipt["externalTaskId"], ids["layout"])
        self.assertEqual(self.bridge.submit(assignment)["externalTaskId"], ids["layout"])
        rows = {item["id"]: item for item in listing()}
        self.assertEqual(set(rows), set(ids.values()))
        self.assertEqual(rows[ids["layout"]]["assignee"], "sarah")
        self.assertEqual(rows[ids["integration"]]["status"], "blocked")

    def test_actual_cli_submission_restart_and_archived_recovery(self):
        receipt = self.bridge.submit(self.assignment)
        self.assertTrue(receipt["externalTaskId"].startswith("t_"))
        self.assertEqual(self.bridge.status(self.assignment["id"])["state"], "queued")
        self.bridge.cli("demo", "archive", receipt["externalTaskId"])
        with self.bridge.connection() as conn:
            conn.execute("UPDATE assignments SET task_id=NULL")
        self.assertEqual(self.bridge.submit(self.assignment)["externalTaskId"], receipt["externalTaskId"])

    def test_actual_cli_review_handoff_and_correction(self):
        receipt = self.bridge.submit(self.assignment)
        revision = subprocess.check_output(['git', '-C', str(self.repo), 'rev-parse', 'HEAD'], text=True).strip()
        result = {'assignmentId': self.assignment['id'], 'codeRevision': revision, 'environment': 'isolated-real-cli', 'checks': [], 'artifactUrls': [], 'limitations': [], 'implementerId': 'sarah'}
        self.bridge.cli('demo', 'request-review', receipt['externalTaskId'], '--summary', 'Implemented', '--metadata', json.dumps({'nesterai_result': result}))
        self.assertEqual(self.bridge.status(self.assignment['id'])['state'], 'in_review')
        payload = {'externalTaskId': receipt['externalTaskId'], 'reviewId': 'review1', 'feedback': 'Handle edge case', 'actorId': 'reviewer'}
        self.assertTrue(self.bridge.request_changes(self.assignment['id'], payload)['resumed'])
        self.assertEqual(self.bridge.status(self.assignment['id'])['state'], 'queued')

if __name__ == "__main__":
    unittest.main()
