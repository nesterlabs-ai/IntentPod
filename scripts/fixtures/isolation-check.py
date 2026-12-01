import hashlib
import json
import os
from pathlib import Path
import subprocess
import time
import uuid
import shutil
import sys
sys.path.insert(0,'/source/integrations/hermes')
from engine import Engine
from supervisor import Supervisor

nonce=uuid.uuid4().hex;root=Path('/workspaces');directory=root/nonce;workspace=directory/'workspace';home=directory/'home';workspace.mkdir(parents=True);home.mkdir()
def git(*args):return subprocess.check_output(['git','-C',str(workspace),*args],text=True).strip()
git('init','-b','main');git('config','user.name','Isolated fixture');git('config','user.email','fixture@example.test');(workspace/'rule.txt').write_text('approved\n');git('add','.');git('commit','-m','fixture');revision=git('rev-parse','HEAD')
project='fixture-'+nonce[:12];checks=Path('/etc/nesterai/checks')/project;checks.mkdir(parents=True)
(checks/'verify.py').write_text("import json,os,time;from pathlib import Path;time.sleep(3);assert Path('/workspace/rule.txt').read_text()=='approved\\n';print(json.dumps({'criteria':[{'criterion':c,'passed':True,'evidence':'Read the actual isolated repository fixture.'} for c in json.loads(os.environ['NESTERAI_ACCEPTANCE_CRITERIA'])]}))")
(checks/'evaluate.py').write_text("import json,os,time;time.sleep(3);v=json.loads(os.environ['NESTERAI_EVALUATION_INPUT']);assert v['baseline']=='old' and v['candidate'] in ('new','worse');print(json.dumps({'baseline':3,'candidate':1 if v['candidate']=='new' else 5,'metric':'missed defects','samples':100}))")
files=[[str(file.relative_to(checks)),hashlib.sha256(file.read_bytes()).hexdigest()] for file in sorted(checks.rglob('*')) if file.is_file()];check_revision=hashlib.sha256(json.dumps(files,separators=(',',':')).encode()).hexdigest()
assignment={'id':'isolation-'+nonce,'projectId':project,'featureId':'feature','boardTaskId':'board','scopeHash':'scope','scope':{'title':'Inspect the invoice rule','description':'Inspect the approved invoice rule.','acceptanceCriteria':['The invoice rule is approved.'],'sources':[{'id':'fixture','source':'isolated fixture'}]},'repository':{'url':'fixture','workspacePath':'/workspace','baseBranch':'main','baseRevision':revision},'profile':'sarah','model':'fixture','provider':'custom','maxRuntimeSeconds':60,'maxRetries':0,'generation':1,'createdAt':'2026-11-12T00:00:00Z','access':{'repositories':['fixture'],'systems':[],'actions':['read','test'],'maxCostMicros':100}}
worker_data={'assignment':assignment,'bridgeToken':'fixture-control-'+nonce,'model':{'model':'fixture','token':'fixture-worker-'+nonce}}
(home/'worker-request.json').write_text(json.dumps(worker_data));(home/'worker-request.json').chmod(0o644)
for target in [workspace,home,*workspace.rglob('*'),*home.rglob('*')]:os.chown(target,10001,10001)
engine=Engine();supervisor=Supervisor(engine,root,directory/'supervisor',os.environ['NESTERAI_EXECUTION_IMAGE'],os.environ['NESTERAI_CONTROL_NETWORK']);created=[];verification_name=None;evaluation_name=None
try:
 result=supervisor.create({**worker_data,'model':{**worker_data['model'],'upstreamToken':'UPSTREAM-CREDENTIAL-MUST-NOT-ENTER-WORKER','upstreamUrl':'http://127.0.0.1:9/v1'},'workspace':str(workspace),'home':str(home)})
 record=supervisor.read(assignment['id']);created=[record['worker'],record['broker']]
 deadline=time.monotonic()+30
 while time.monotonic()<deadline:
  try:
   status=supervisor.request(assignment['id'],'/v1/assignments/'+assignment['id']+'/status');break
  except Exception:time.sleep(.25)
 else:raise AssertionError('private Hermes worker did not start')
 code="import json,socket;from pathlib import Path;assert not Path('/var/run/docker.sock').exists();assert not Path('/etc/nesterai').exists();assert not list(Path('/workspaces').iterdir());assert not any('UPSTREAM-CREDENTIAL-MUST-NOT-ENTER-WORKER' in p.read_text(errors='ignore') for p in Path('/state').rglob('*.json'));denied=False\ntry:Path('/workspace/rule.txt').write_text('unauthorized')\nexcept OSError as error:denied=error.errno in (13,30)\nassert denied\ns=socket.socket();s.settimeout(1)\ntry:s.connect(('1.1.1.1',443));raise AssertionError('worker reached public network')\nexcept (TimeoutError,OSError):pass\nprint(json.dumps({'filesystem':'isolated','network':'denied','upstreamCredential':'absent'}))"
 assert engine.exec(record['worker'],['python3','-c',code])['network']=='denied'
 spec={'revision':check_revision,'checksPath':str(checks),'command':['python3','/checks/verify.py'],'environment':'isolated-container-fixture','timeoutSeconds':15}
 verification_name='nesterai-check-'+hashlib.sha256((os.environ['NESTERAI_CONTROL_NETWORK']+':'+assignment['id']+json.dumps({'spec':spec,'codeRevision':revision,'criteria':assignment['scope']['acceptanceCriteria']},sort_keys=True)).encode()).hexdigest()[:32]
 verification_input={'spec':spec,'codeRevision':revision,'criteria':assignment['scope']['acceptanceCriteria']}
 verified=supervisor.verify(assignment['id'],verification_input);assert verified.get('pending')
 while verified.get('pending'):verified=supervisor.verify(assignment['id'],verification_input)
 assert all(item['passed'] for item in verified['criteria'])
 evaluation_id='evaluation-'+nonce;evaluation_name='nesterai-eval-'+hashlib.sha256((os.environ['NESTERAI_CONTROL_NETWORK']+':'+evaluation_id+check_revision).encode()).hexdigest()[:32]
 evaluation_input={'id':evaluation_id,'projectId':project,'spec':{**spec,'command':['python3','/checks/evaluate.py'],'metric':'missed defects','direction':'decrease','minimumSamples':100},'baseline':'old','candidate':'new'}
 evaluated=supervisor.evaluate(evaluation_input);assert evaluated.get('pending')
 while evaluated.get('pending'):evaluated=supervisor.evaluate(evaluation_input)
 assert evaluated['passed']
 try:supervisor.evaluate({**evaluation_input,'candidate':'worse'});raise AssertionError('changed evaluation identity was accepted')
 except ValueError:pass
 regression={**evaluation_input,'id':evaluation_id+'-regression','candidate':'worse'};created.append('nesterai-eval-'+hashlib.sha256((os.environ['NESTERAI_CONTROL_NETWORK']+':'+regression['id']+check_revision).encode()).hexdigest()[:32])
 evaluated=supervisor.evaluate(regression)
 while evaluated.get('pending'):evaluated=supervisor.evaluate(regression)
 assert not evaluated['passed']
 # A separate specialist can edit its approved checkout but cannot change Git metadata.
 workspace_two=directory/'write-workspace';home_two=directory/'write-home';home_two.mkdir()
 shutil.copytree(workspace,workspace_two)
 assignment_two={**assignment,'id':assignment['id']+'-write','profile':'developer','access':{**assignment['access'],'actions':['read','write','test']}}
 worker_two={**worker_data,'assignment':assignment_two};(home_two/'worker-request.json').write_text(json.dumps(worker_two));(home_two/'worker-request.json').chmod(0o644)
 for target in [workspace_two,home_two,*workspace_two.rglob('*'),*home_two.rglob('*')]:os.chown(target,10001,10001)
 supervisor.create({**worker_two,'model':{**worker_two['model'],'upstreamToken':'UPSTREAM-CREDENTIAL-MUST-NOT-ENTER-WORKER','upstreamUrl':'http://127.0.0.1:9/v1'},'workspace':str(workspace_two),'home':str(home_two)})
 record_two=supervisor.read(assignment_two['id']);created.extend([record_two['worker'],record_two['broker']])
 deadline=time.monotonic()+30
 while time.monotonic()<deadline:
  try:supervisor.request(assignment_two['id'],'/v1/assignments/'+assignment_two['id']+'/status');break
  except Exception:time.sleep(.25)
 else:raise AssertionError('private specialist did not start')
 assert engine.exec(record_two['worker'],['python3','-c',"import json,subprocess;from pathlib import Path;Path('/workspace/rule.txt').write_text('authorized edit');r=subprocess.run(['git','-C','/workspace','add','rule.txt'],capture_output=True);assert r.returncode!=0;assert not Path('/workspaces/"+nonce+"').exists();print(json.dumps({'write':True,'gitWriteDenied':True}))"])['gitWriteDenied']
 assert (workspace/'rule.txt').read_text()=='approved\n'
 # Commit permission is separate, and trusted Git receives only a checked bundle.
 workspace_three=directory/'commit-workspace';home_three=directory/'commit-home';home_three.mkdir();shutil.copytree(workspace,workspace_three)
 assignment_three={**assignment,'id':assignment['id']+'-commit','profile':'developer','access':{**assignment['access'],'actions':['read','write','test','commit']}}
 worker_three={**worker_data,'assignment':assignment_three};(home_three/'worker-request.json').write_text(json.dumps(worker_three));(home_three/'worker-request.json').chmod(0o644)
 for target in [workspace_three,home_three,*workspace_three.rglob('*'),*home_three.rglob('*')]:os.chown(target,10001,10001)
 supervisor.create({**worker_three,'model':{**worker_three['model'],'upstreamToken':'UPSTREAM-CREDENTIAL-MUST-NOT-ENTER-WORKER','upstreamUrl':'http://127.0.0.1:9/v1'},'workspace':str(workspace_three),'home':str(home_three)})
 record_three=supervisor.read(assignment_three['id']);created.extend([record_three['worker'],record_three['broker']])
 code="import json,subprocess;from pathlib import Path;Path('/workspace/delivered.txt').write_text('approved implementation');subprocess.run(['git','-C','/workspace','add','delivered.txt'],check=True,capture_output=True);subprocess.run(['git','-C','/workspace','-c','user.name=Fixture','-c','user.email=fixture@example.test','commit','-m','delivery'],check=True,capture_output=True);print(json.dumps({'codeRevision':subprocess.check_output(['git','-C','/workspace','rev-parse','HEAD'],text=True).strip()}))"
 deadline=time.monotonic()+30
 while time.monotonic()<deadline:
  try:supervisor.request(assignment_three['id'],'/v1/assignments/'+assignment_three['id']+'/status');break
  except Exception:time.sleep(.25)
 else:raise AssertionError('commit worker did not start')
 delivered=engine.exec(record_three['worker'],['python3','-c',code])['codeRevision'];exported=supervisor.export_revision(assignment_three['id'],{'codeRevision':delivered});bundle=home_three/'nesterai-delivery.bundle';assert hashlib.sha256(bundle.read_bytes()).hexdigest()==exported['sha256']
 approved=directory/'approved-repository';shutil.copytree(workspace,approved)
 subprocess.run(['git','-C',str(approved),'bundle','verify',str(bundle)],check=True,capture_output=True);subprocess.run(['git','-C',str(approved),'fetch','--no-tags',str(bundle),delivered],check=True,capture_output=True)
 assert subprocess.check_output(['git','-C',str(approved),'show',delivered+':delivered.txt'],text=True)=='approved implementation'
 assert supervisor.control(assignment['id'],'pause')['state']=='paused';assert engine.inspect(record['worker'])['State']['Paused'];assert supervisor.control(assignment['id'],'resume')['state']=='running'
 restarted=Supervisor(engine,root,directory/'supervisor',os.environ['NESTERAI_EXECUTION_IMAGE'],os.environ['NESTERAI_CONTROL_NETWORK']);restarted.watchdog_once(record['startedAt']+61);assert restarted.read(assignment['id'])['state']=='timed_out';assert not engine.inspect(record['worker'])['State']['Running']
 print(json.dumps({'passed':True,'privateHermesStartup':True,'filesystemIsolation':True,'networkDenied':True,'upstreamCredentialsAbsent':True,'independentVerification':True,'independentEvaluation':True,'regressionRejected':True,'asyncRunners':True,'writeWithoutCommit':True,'commitAllowed':True,'verifiedBundleImport':True,'separateSpecialistHome':True,'pauseResume':True,'restartTimeout':True}))
finally:
 for name in [*created,verification_name,evaluation_name]:
  if name:
   try:engine.call('DELETE','/containers/'+name+'?force=true&v=true',allowed=(204,404))
   except Exception:pass
 for identity in [assignment['id'],assignment['id']+'-write',assignment['id']+'-commit']:
  try:engine.call('DELETE','/networks/'+supervisor.names(identity)[3],allowed=(204,404))
  except Exception:pass
