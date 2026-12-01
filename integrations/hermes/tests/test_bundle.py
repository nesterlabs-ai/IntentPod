import hashlib
import json
from pathlib import Path
import subprocess
import unittest
from unittest.mock import Mock
import test_bridge
from isolation import IsolationClient

class BundleBoundaryTests(unittest.TestCase):
    setUp=test_bridge.BridgeTests.setUp
    tearDown=test_bridge.BridgeTests.tearDown
    def fixture(self):
        base=subprocess.check_output(['git','-C',str(self.repo),'rev-parse','HEAD'],text=True).strip()
        self.assignment['repository']['baseRevision']=base
        self.assignment['access']={'actions':['read','write','test','commit']}
        self.bridge.submit(self.assignment)
        directory=self.repo/'.isolated'/hashlib.sha256(self.assignment['id'].encode()).hexdigest()[:32]
        workspace=directory/'workspace';home=directory/'state';home.mkdir(parents=True)
        subprocess.run(['git','clone','--no-hardlinks',str(self.repo),str(workspace)],check=True,capture_output=True)
        for args in [['config','user.name','Fixture'],['config','user.email','fixture@example.test']]:subprocess.run(['git','-C',str(workspace),*args],check=True,capture_output=True)
        (workspace/'result.txt').write_text('actual delivery')
        subprocess.run(['git','-C',str(workspace),'add','result.txt'],check=True,capture_output=True)
        subprocess.run(['git','-C',str(workspace),'commit','-m','delivery'],check=True,capture_output=True)
        revision=subprocess.check_output(['git','-C',str(workspace),'rev-parse','HEAD'],text=True).strip()
        bundle=home/'nesterai-delivery.bundle';subprocess.run(['git','-C',str(workspace),'bundle','create',str(bundle),'HEAD','^'+base],check=True,capture_output=True)
        data=bundle.read_bytes();self.bridge.model_proxy=Mock();self.bridge.model_proxy.usage.return_value={'costMicros':1}
        client=IsolationClient(self.bridge)
        def call(path,body=None):
            if path.endswith('/export'):return {'bytes':len(data),'sha256':hashlib.sha256(data).hexdigest()}
            return {'assignmentId':self.assignment['id'],'externalTaskId':'worker','state':'in_review','result':{'codeRevision':revision}}
        client.call=call
        return client,workspace,bundle,revision
    def test_master_imports_commit_from_verified_bundle_without_reading_worker_git_configuration(self):
        client,workspace,bundle,revision=self.fixture()
        # Even invalid worker Git configuration must never enter a trusted Git process.
        (workspace/'.git/config').write_text('[invalid Git configuration')
        original=self.bridge.run;calls=[]
        def run(argv,**kwargs):calls.append(argv);return original(argv,**kwargs)
        self.bridge.run=run
        result=client.status(self.assignment['id'])
        self.assertEqual(result['result']['codeRevision'],revision)
        self.assertEqual(subprocess.check_output(['git','-C',str(self.repo),'show',revision+':result.txt'],text=True),'actual delivery')
        self.assertTrue(all(str(workspace) not in argv for argv in calls))
        self.assertTrue(all(str(bundle) not in argv for argv in calls))
    def test_symlink_or_changed_bundle_is_refused_before_git_import(self):
        client,workspace,bundle,revision=self.fixture();bundle.write_bytes(b'tampered')
        from bridge import BridgeError
        with self.assertRaises(BridgeError) as failure:client.status(self.assignment['id'])
        self.assertEqual(failure.exception.code,'delivery_bundle_changed')
        bundle.unlink();bundle.symlink_to(self.projects)
        with self.assertRaises(OSError):client.status(self.assignment['id'])
    def test_new_committed_code_requires_the_reviewed_commit_action(self):
        client,workspace,bundle,revision=self.fixture()
        record=json.loads(self.bridge._record(self.assignment['id'])['request']);record['access']['actions'].remove('commit')
        with self.bridge.connection() as connection:connection.execute('UPDATE assignments SET request=? WHERE id=?',(json.dumps(record),self.assignment['id']))
        from bridge import BridgeError
        with self.assertRaises(BridgeError) as failure:client.status(self.assignment['id'])
        self.assertEqual(failure.exception.code,'commit_authority_required')
