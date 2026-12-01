import json
from pathlib import Path
import tempfile
import unittest
from supervisor import Supervisor
from engine import EngineError
from egress_broker import resolve_route

class FakeEngine:
    def __init__(self):self.containers={};self.networks={};self.calls=[]
    def inspect(self,name):
        if name not in self.containers:raise EngineError('missing')
        return self.containers[name]
    def call(self,method,path,body=None,**_kwargs):
        self.calls.append((method,path,body))
        if path.startswith('/networks/create'):self.networks[body['Name']]=body;return {'Id':body['Name']}
        if path.startswith('/networks/'):
            name=path.split('/')[2]
            if path.endswith('/connect'):self.containers[body['Container']]['NetworkSettings']['Networks'][name]={};return
            if name not in self.networks:raise EngineError('missing')
            return self.networks[name]
        if path.startswith('/containers/create'):
            name=path.split('name=')[1];self.containers[name]={'Config':body,'State':{'Running':False,'Paused':False},'NetworkSettings':{'Networks':{body['HostConfig']['NetworkMode']:{}}}};return {'Id':name}
        _,_,name,operation=path.split('/')
        state=self.containers[name]['State']
        if operation=='start':state['Running']=True
        if operation.startswith('stop'):state['Running']=False
        if operation=='pause':state['Paused']=True
        if operation=='unpause':state['Paused']=False

class IsolationTests(unittest.TestCase):
    def test_workers_only_mount_their_checkout_and_private_state_and_stop_after_restart_deadline(self):
        with tempfile.TemporaryDirectory() as directory:
            root=Path(directory);workspace=root/'one/workspace';home=root/'one/state';(workspace/'.git').mkdir(parents=True);home.mkdir()
            engine=FakeEngine();supervisor=Supervisor(engine,root,root/'supervisor','pinned-worker','control',host_root=root)
            assignment={'id':'one','projectId':'project','maxRuntimeSeconds':10,'repository':{'url':'repo'},'access':{'repositories':['repo'],'systems':[],'actions':['read','write','test'],'maxCostMicros':100}}
            result=supervisor.create({'assignment':assignment,'workspace':str(workspace),'home':str(home),'model':{'token':'worker-only','upstreamToken':'scoped-model','upstreamUrl':'http://model/v1'}})
            from unittest.mock import patch
            with patch.object(supervisor, 'request', return_value={'assignmentId':'one','externalTaskId':'native-card','state':'running'}):
                observed = supervisor.status('one')
            self.assertEqual(observed['hermesTaskId'], 'native-card')
            self.assertEqual(observed['externalTaskId'], result['externalTaskId'])
            worker=engine.containers[result['externalTaskId']]['Config'];mounts=worker['HostConfig']['Mounts']
            self.assertTrue(worker['HostConfig']['ReadonlyRootfs']);self.assertEqual(worker['HostConfig']['CapDrop'],['ALL'])
            self.assertEqual({item['Target'] for item in mounts},{'/workspace','/state','/workspace/.git'});self.assertTrue(mounts[-1]['ReadOnly']);self.assertNotIn('scoped-model',json.dumps(worker))
            self.assertTrue(engine.networks[worker['HostConfig']['NetworkMode']] is not None)
            restarted=Supervisor(engine,root,root/'supervisor','pinned-worker','control',host_root=root)
            restarted.watchdog_once(supervisor.read('one')['startedAt']+11)
            self.assertEqual(restarted.read('one')['state'],'timed_out');self.assertFalse(engine.inspect(result['externalTaskId'])['State']['Running'])
    def test_broker_refuses_unapproved_systems_methods_paths_and_origin_escapes(self):
        config={'modelUrl':'http://model/v1','modelToken':'private-meter-token','actions':['read'],'systems':{'tickets':{'baseUrl':'https://tickets.example.test/api','methods':['GET','POST'],'paths':['/issues'],'headers':{'Authorization':'private-system-token'}}}}
        url,headers=resolve_route(config,'GET','/systems/tickets/issues/1');self.assertEqual(url,'https://tickets.example.test/api/issues/1');self.assertEqual(headers['Authorization'],'private-system-token')
        for method,path in [('POST','/systems/tickets/issues'),('GET','/systems/tickets/users'),('GET','/systems/tickets/%2e%2e/secret'),('GET','https://evil.test/issues'),('GET','/systems/unknown/issues')]:
            with self.assertRaises(ValueError):resolve_route(config,method,path)

    def test_independent_runners_yield_without_extending_the_deadline_and_watchdog_enforces_it_after_restart(self):
        from unittest.mock import patch
        with tempfile.TemporaryDirectory() as directory:
            root=Path(directory);engine=FakeEngine();engine.containers['checks']={'State':{'Running':True,'Paused':False}}
            supervisor=Supervisor(engine,root,root/'state','worker','control',host_root=root)
            deadline=supervisor.runner_deadline('checks',10)
            with patch('supervisor.time.monotonic',side_effect=[0,3]):self.assertFalse(supervisor.await_runner('checks',deadline))
            restarted=Supervisor(engine,root,root/'state','worker','control',host_root=root)
            self.assertEqual(restarted.runner_deadline('checks',1000),deadline)
            restarted.watchdog_once(deadline+1);self.assertFalse(engine.containers['checks']['State']['Running'])
    def test_failed_review_reopen_seals_the_model_token(self):
        from isolation import IsolationClient
        from unittest.mock import Mock
        bridge=Mock();client=IsolationClient(bridge);client.call=Mock(side_effect=RuntimeError('unavailable'))
        with self.assertRaises(RuntimeError):client.request('assignment','review',{})
        bridge.model_proxy.reopen.assert_called_once_with('assignment');bridge.model_proxy.close.assert_called_once_with('assignment')

    def test_installations_do_not_share_run_identity_for_the_same_assignment(self):
        with tempfile.TemporaryDirectory() as directory:
            root=Path(directory);one=Supervisor(FakeEngine(),root,root/'one','worker','one',host_root=root);two=Supervisor(FakeEngine(),root,root/'two','worker','two',host_root=root)
            self.assertNotEqual(one.names('assignment'),two.names('assignment'))
