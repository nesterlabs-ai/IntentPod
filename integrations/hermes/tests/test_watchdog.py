import json
import unittest
import test_bridge
from bridge import Bridge

class WatchdogTests(unittest.TestCase):
    setUp=test_bridge.BridgeTests.setUp
    tearDown=test_bridge.BridgeTests.tearDown
    def test_expired_runtime_survives_restart_and_does_not_claim_an_unknown_stop(self):
        receipt=self.bridge.submit(self.assignment)
        path=self.root/'home/fake-tasks.json';data=json.loads(path.read_text());data['tasks'][0]['task']['status']='running';path.write_text(json.dumps(data))
        self.bridge.watchdog_once(1000)
        restarted=Bridge(home=self.root/'home',state=self.root/'state',projects_file=self.projects,command=self.command)
        restarted.watchdog_once(1301)
        record=restarted._record(self.assignment['id'])
        self.assertTrue(record['timed_out'])
        self.assertEqual(record['control'],'cancel_requested')
        self.assertEqual(restarted.status(self.assignment['id'])['state'],'blocked')

class PinnedHermesTimeoutTests(unittest.TestCase):
    @unittest.skipUnless(__import__('sys').platform=='linux' and __import__('pathlib').Path('/opt/hermes/hermes_cli/kanban_db.py').exists(),'requires the pinned Linux Hermes image')
    def test_real_runtime_limit_terminates_the_owned_process_and_records_timeout(self):
        import sys,subprocess,tempfile,time,threading
        from pathlib import Path
        sys.path.insert(0,'/opt/hermes')
        from hermes_cli import kanban_db
        with tempfile.TemporaryDirectory() as directory:
            connection=kanban_db.connect(Path(directory)/'tasks.db')
            child=subprocess.Popen([sys.executable,'-c','import time;time.sleep(60)'],start_new_session=True)
            reaper=threading.Thread(target=child.wait,daemon=True);reaper.start()
            try:
                task=kanban_db.create_task(connection,title='Isolated runtime-limit fixture',max_runtime_seconds=1,max_retries=0)
                connection.execute('UPDATE tasks SET status=?,worker_pid=?,started_at=?,claim_lock=? WHERE id=?',('running',child.pid,int(time.time())-5,kanban_db._claimer_id(),task));connection.commit()
                self.assertEqual(kanban_db.enforce_max_runtime(connection),[task]);reaper.join(3);self.assertIsNotNone(child.returncode)
                row=connection.execute('SELECT status,worker_pid FROM tasks WHERE id=?',(task,)).fetchone();self.assertNotEqual(row['status'],'running');self.assertIsNone(row['worker_pid'])
                self.assertTrue(connection.execute("SELECT 1 FROM task_events WHERE task_id=? AND kind='timed_out'",(task,)).fetchone())
            finally:
                if child.poll() is None:child.kill();child.wait()
                connection.close()
