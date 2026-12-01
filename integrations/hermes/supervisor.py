"""Trusted container supervisor. Docker authority is never mounted into workers."""
import hashlib
import hmac
import json
import os
from pathlib import Path
import threading
import time
from http.server import BaseHTTPRequestHandler,ThreadingHTTPServer
from urllib.parse import quote,unquote
from engine import Engine,EngineError

class Supervisor:
    def __init__(self,engine,root,state,image,control_network,systems=None,host_root=None,host_runtime=None):
        self.engine=engine;self.root=Path(root).resolve();self.state=Path(state);self.state.mkdir(parents=True,exist_ok=True,mode=0o700)
        self.host_runtime=Path(host_runtime) if host_runtime else None
        self.image=image;self.control_network=control_network;self.systems=systems or {};self.lock=threading.RLock()
        if host_root:self.host_root=Path(host_root)
        else:
            own=engine.inspect(os.environ['HOSTNAME']);matches=[mount for mount in own['Mounts'] if mount['Destination']==str(self.root) and mount['Type']=='bind']
            if len(matches)!=1:raise ValueError('supervisor requires one explicit repository bind')
            self.host_root=Path(matches[0]['Source'])
            runtime=[mount for mount in own['Mounts'] if mount['Destination']=='/etc/nesterai' and mount['Type']=='bind']
            if runtime:self.host_runtime=Path(runtime[0]['Source'])
    def names(self,id):
        key=hashlib.sha256((self.control_network+':'+id).encode()).hexdigest()[:32]
        return key,'nesterai-run-'+key,'nesterai-egress-'+key,'nesterai-net-'+key
    def path(self,id):return self.state/(self.names(id)[0]+'.json')
    def save(self,record):
        path=self.path(record['id']);temporary=path.with_suffix('.tmp');temporary.write_text(json.dumps(record));temporary.chmod(0o600);temporary.replace(path)
    def read(self,id):return json.loads(self.path(id).read_text())
    def host_path(self,value):
        path=Path(value).resolve();relative=path.relative_to(self.root)
        if path.is_symlink() or any((self.root.joinpath(*relative.parts[:i])).is_symlink() for i in range(1,len(relative.parts)+1)):raise ValueError('symlink mount is not permitted')
        return str(self.host_root/relative)
    def create(self,input):
        assignment=input['assignment'];id=assignment['id'];key,worker,broker,network=self.names(id);access=assignment.get('access')
        if not access or access['repositories']!=[assignment['repository']['url']] or 'read' not in access['actions'] or set(access['actions'])-{'read','write','test','commit'}:raise ValueError('explicit scoped repository authority is required')
        if type(assignment['maxRuntimeSeconds']) is not int or not 1<=assignment['maxRuntimeSeconds']<=86400:raise ValueError('runtime is required')
        import re
        if not re.fullmatch(r'[1-9][0-9]{0,9}:[1-9][0-9]{0,9}',input.get('user','10001:10001')):raise ValueError('nonroot worker identity required')
        if 'commit' in access['actions'] and 'write' not in access['actions']:raise ValueError('commit requires repository write authority')
        private=Path(input['home']).resolve();workspace=Path(input['workspace']).resolve()
        host_home=self.host_path(private);host_workspace=self.host_path(workspace)
        if private==workspace or private in workspace.parents or workspace in private.parents:raise ValueError('state and checkout must be disjoint')
        if not private.is_dir() or not (workspace/'.git').is_dir():raise ValueError('provide a private checkout and state directory')
        systems={}
        for name in access.get('systems',[]):
            system=self.systems.get(name)
            if not system or assignment['projectId'] not in system['projectIds']:raise ValueError('system is outside project authority')
            systems[name]={key:system[key] for key in ('baseUrl','methods','paths','headers') if key in system}
            from urllib.parse import urlsplit
            url=urlsplit(system['baseUrl'])
            if url.scheme!='https' or not url.hostname or url.username or url.password or url.query or url.fragment:raise ValueError('system endpoint must be fixed HTTPS')
        fingerprint=hashlib.sha256(json.dumps(input,sort_keys=True).encode()).hexdigest()
        with self.lock:
            if self.path(id).exists():
                record=self.read(id)
                if record['fingerprint']!=fingerprint:raise ValueError('run identity changed')
                self.recover(record,input,systems);return {'assignmentId':id,'externalTaskId':worker,'state':'queued'}
            record={'id':id,'fingerprint':fingerprint,'worker':worker,'broker':broker,'network':network,'startedAt':time.time(),'maxRuntime':assignment['maxRuntimeSeconds'],'state':'preparing','projectId':assignment['projectId'],'workspace':str(workspace),'codeRevision':assignment['repository'].get('baseRevision'),'user':input.get('user','10001:10001')}
            self.save(record);self.recover(record,input,systems)
            return {'assignmentId':id,'externalTaskId':worker,'state':'queued'}
    def recover(self,record,input,systems):
        if record['state']!='preparing':return
        worker,broker,network=record['worker'],record['broker'],record['network'];assignment=input['assignment'];access=assignment['access']
        def ensure_container(name,body):
            try:existing=self.engine.inspect(name)
            except EngineError:
                self.engine.call('POST','/containers/create?name='+quote(name),body);existing=self.engine.inspect(name)
            if any(existing['Config'].get('Labels',{}).get(key)!=value for key,value in body['Labels'].items()):raise ValueError('container identity conflict')
            if not existing['State']['Running']:self.engine.call('POST','/containers/'+name+'/start')
        try:network_config=self.engine.call('GET','/networks/'+network)
        except EngineError:
            self.engine.call('POST','/networks/create',{'Name':network,'Internal':True,'CheckDuplicate':True,'Labels':{'nesterai.assignment':record['id'],'nesterai.owner':self.control_network}});network_config=self.engine.call('GET','/networks/'+network)
        if not network_config.get('Internal') or network_config.get('Labels',{}).get('nesterai.owner')!=self.control_network or network_config.get('Labels',{}).get('nesterai.assignment')!=record['id']:raise ValueError('private network identity conflict')
        security={'ReadonlyRootfs':True,'CapDrop':['ALL'],'SecurityOpt':['no-new-privileges:true'],'PidsLimit':128,'Memory':2*1024**3,'NanoCpus':2_000_000_000,'Tmpfs':{'/tmp':'rw,nosuid,nodev,size=256m,mode=1777'}}
        labels={'nesterai.assignment':record['id'],'nesterai.owner':self.control_network,'nesterai.fingerprint':record['fingerprint']}
        broker_config={'workerToken':input['model']['token'],'modelToken':input['model']['upstreamToken'],'modelUrl':input['model']['upstreamUrl'],'actions':access['actions'],'systems':systems}
        ensure_container(broker,{'Image':self.image,'User':input.get('user','10001:10001'),'Entrypoint':['python3','/opt/nesterai-hermes/egress_broker.py'],'Env':['NESTERAI_EGRESS_CONFIG='+json.dumps(broker_config)],'Labels':labels,'HostConfig':{**security,'NetworkMode':self.control_network},'NetworkingConfig':{'EndpointsConfig':{self.control_network:{}}}})
        networks=self.engine.inspect(broker)['NetworkSettings']['Networks']
        if 'bridge' not in networks:self.engine.call('POST','/networks/bridge/connect',{'Container':broker})
        if network not in networks:self.engine.call('POST','/networks/'+network+'/connect',{'Container':broker,'EndpointConfig':{'Aliases':['egress']}})
        mounts=[{'Type':'bind','Source':self.host_path(input['workspace']),'Target':'/workspace','ReadOnly':'write' not in access['actions']},{'Type':'bind','Source':self.host_path(input['home']),'Target':'/state','ReadOnly':False}]
        if 'write' in access['actions'] and 'commit' not in access['actions']:mounts.append({'Type':'bind','Source':self.host_path(str(Path(input['workspace'])/'.git')),'Target':'/workspace/.git','ReadOnly':True})
        ensure_container(worker,{'Image':self.image,'User':input.get('user','10001:10001'),'Entrypoint':['python3','/opt/nesterai-hermes/isolated_worker.py'],'Env':['HERMES_HOME=/state/hermes','NESTERAI_MANAGED_HERMES=1','PYTHONDONTWRITEBYTECODE=1'],'WorkingDir':'/workspace','Labels':labels,'HostConfig':{**security,'NetworkMode':network,'Mounts':mounts},'NetworkingConfig':{'EndpointsConfig':{network:{}}}})
        record['state']='running';self.save(record)
    def request(self,id,path,body=None):
        record=self.read(id)
        prefix='/v1/assignments/'+quote(id,safe='')
        if path not in (prefix+'/status',prefix+'/answer',prefix+'/review',prefix+'/comment',prefix+'/changes'):raise ValueError('worker operation is not scoped')
        if body:body={key:value for key,value in body.items() if key!='externalTaskId'}
        code="import json,sys,urllib.request;from pathlib import Path;r=json.loads(sys.argv[1]);t=json.loads(Path('/state/worker-request.json').read_text())['bridgeToken'];q=urllib.request.Request('http://127.0.0.1:3400'+r['path'],headers={'Authorization':'Bearer '+t,'Content-Type':'application/json'},data=None if r['body'] is None else json.dumps(r['body']).encode());print(urllib.request.urlopen(q,timeout=10).read().decode())"
        return self.engine.exec(record['worker'],['python3','-c',code,json.dumps({'path':path,'body':body})])
    def status(self,id):
        with self.lock:
            record=self.read(id);status=self.engine.inspect(record['worker'])['State']
            if record['state']=='timed_out':return {'assignmentId':id,'externalTaskId':record['worker'],'state':'failed','error':'execution_runtime_expired'}
            if status.get('Paused'):return {'assignmentId':id,'externalTaskId':record['worker'],'state':'paused'}
            if not status['Running']:return {'assignmentId':id,'externalTaskId':record['worker'],'state':'cancelled' if record['state']=='cancelled' else 'failed'}
            response=self.request(id,'/v1/assignments/'+quote(id,safe='')+'/status')
            if response.get('assignmentId') != id:
                raise ValueError('worker reported a different assignment')
            response['hermesTaskId'] = response['externalTaskId']
            response['externalTaskId'] = record['worker']
            return response
    def control(self,id,action):
        with self.lock:
            record=self.read(id)
            if record['state'] in ('cancelled','timed_out') and action!='cancel':raise ValueError('stopped run cannot resume')
            for name in (record['worker'],record['broker']):
                status=self.engine.inspect(name)['State']
                if action=='cancel' and status['Running']:
                    if status.get('Paused'):self.engine.call('POST','/containers/'+name+'/unpause')
                    self.engine.call('POST','/containers/'+name+'/stop?t=5')
                elif action=='pause' and status['Running'] and not status.get('Paused'):self.engine.call('POST','/containers/'+name+'/pause')
                elif action=='resume' and status.get('Paused'):self.engine.call('POST','/containers/'+name+'/unpause')
            states=[self.engine.inspect(name)['State'] for name in (record['worker'],record['broker'])]
            confirmed=all(not item['Running'] for item in states) if action=='cancel' else all(item['Running'] and bool(item.get('Paused'))==(action=='pause') for item in states)
            if not confirmed:return {'state':'unknown'}
            record['state']={'cancel':'cancelled','pause':'paused','resume':'running'}[action];self.save(record);return {'state':record['state']}
    def export_revision(self,id,input):
        import re
        record=self.read(id);revision=input['codeRevision'];base=record['codeRevision']
        if not all(isinstance(value,str) and re.fullmatch(r'(?:[a-f0-9]{40}|[a-f0-9]{64})',value) for value in (revision,base)):raise ValueError('exact commit identities required')
        # Git configuration in this checkout is worker-controlled. Every Git
        # operation that reads it must stay in the worker's namespace.
        code="import hashlib,json,os,subprocess,tempfile;from pathlib import Path;revision,base=__import__('sys').argv[1:];tmp=Path(tempfile.mkdtemp(dir='/state'))/'result.bundle';assert subprocess.check_output(['git','-C','/workspace','rev-parse','HEAD'],text=True).strip()==revision;subprocess.run(['git','-C','/workspace','bundle','create',str(tmp),'HEAD','^'+base],check=True,capture_output=True);size=tmp.stat().st_size;assert 0<size<=128*1024*1024;digest=hashlib.sha256(tmp.read_bytes()).hexdigest();os.replace(tmp,'/state/nesterai-delivery.bundle');tmp.parent.rmdir();print(json.dumps({'sha256':digest,'bytes':size}))"
        return self.engine.exec(record['worker'],['python3','-c',code,revision,base])
    def runner_deadline(self,name,timeout):
        journal=self.state/('runner-'+name+'.json')
        if not journal.exists():
            temporary=journal.with_suffix('.tmp');temporary.write_text(json.dumps({'kind':'runner','name':name,'deadline':time.time()+timeout}));temporary.chmod(0o600);temporary.replace(journal)
        return json.loads(journal.read_text())['deadline']
    def await_runner(self,name,deadline):
        poll_until=time.monotonic()+2
        while self.engine.inspect(name)['State']['Running']:
            if time.time()>=deadline:
                self.engine.call('POST','/containers/'+name+'/stop?t=2');raise ValueError('independent runner timed out')
            if time.monotonic()>=poll_until:return False
            time.sleep(.1)
        from datetime import datetime
        finished=self.engine.inspect(name)['State'].get('FinishedAt')
        if finished and datetime.fromisoformat(finished.replace('Z','+00:00')).timestamp()>deadline:raise ValueError('independent runner exceeded its approved deadline')
        return True
    def verify(self,id,input):
        record=self.read(id);spec=input['spec'];criteria=input['criteria']
        if input['codeRevision']!=record['codeRevision'] or not self.host_runtime:raise ValueError('verification revision differs from the isolated checkout')
        if not isinstance(criteria,list) or not 1<=len(criteria)<=100 or len(set(criteria))!=len(criteria) or any(not isinstance(item,str) or len(item)>4000 for item in criteria):raise ValueError('exact bounded acceptance criteria required')
        actual=self.engine.exec(record['worker'],['python3','-c',"import json,subprocess;print(json.dumps({'revision':subprocess.check_output(['git','-C','/workspace','rev-parse','HEAD'],text=True).strip(),'dirty':subprocess.check_output(['git','-C','/workspace','status','--porcelain'],text=True).strip()}))"])
        if actual['revision']!=input['codeRevision'] or actual['dirty']:raise ValueError('verification checkout differs from the delivered commit')
        path=Path(spec['checksPath']);relative=path.relative_to('/etc/nesterai/checks')
        if len(relative.parts)!=1 or relative.parts[0]!=record['projectId']:raise ValueError('independent checks belong to another project')
        checks=Path('/etc/nesterai/checks')/relative
        if checks.is_symlink():raise ValueError('checks cannot be a symlink')
        if not checks.is_dir():raise ValueError('operator-supplied checks are unavailable')
        files=[]
        for file in sorted(checks.rglob('*')):
            if file.is_symlink():raise ValueError('checks cannot contain symlinks')
            if file.is_file():files.append([str(file.relative_to(checks)),hashlib.sha256(file.read_bytes()).hexdigest()])
        revision=hashlib.sha256(json.dumps(files,separators=(',',':')).encode()).hexdigest()
        if spec['revision']!=revision or not files:raise ValueError('independent checks changed since policy approval')
        command=spec['command'];timeout=spec['timeoutSeconds']
        if not isinstance(command,list) or not command or len(command)>40 or any(not isinstance(arg,str) or not arg or len(arg)>4000 for arg in command) or type(timeout) is not int or not 1<=timeout<=3600:raise ValueError('bounded verification command required')
        name='nesterai-check-'+hashlib.sha256((self.control_network+':'+id+json.dumps(input,sort_keys=True)).encode()).hexdigest()[:32]
        key='verification:'+hashlib.sha256(json.dumps(input,sort_keys=True).encode()).hexdigest()
        with self.lock:
            existing=record.get('verifications',{}).get(key)
            if existing:return existing
            deadline=self.runner_deadline(name,timeout)
            mounts=[{'Type':'bind','Source':self.host_path(record['workspace']),'Target':'/workspace','ReadOnly':True},{'Type':'bind','Source':str(self.host_runtime/'checks'/relative),'Target':'/checks','ReadOnly':True}]
            try:container=self.engine.inspect(name)
            except EngineError:
                self.engine.call('POST','/containers/create?name='+name,{'Image':self.image,'User':record['user'],'Entrypoint':command,'WorkingDir':'/workspace','Env':['NESTERAI_ACCEPTANCE_CRITERIA='+json.dumps(criteria),'PYTHONDONTWRITEBYTECODE=1'],'Labels':{'nesterai.assignment':id,'nesterai.checks':revision},'HostConfig':{'NetworkMode':'none','ReadonlyRootfs':True,'CapDrop':['ALL'],'SecurityOpt':['no-new-privileges:true'],'PidsLimit':128,'Memory':1024**3,'NanoCpus':1_000_000_000,'Mounts':mounts,'Tmpfs':{'/tmp':'rw,nosuid,nodev,size=256m,mode=1777'}}})
                self.engine.call('POST','/containers/'+name+'/start');container=self.engine.inspect(name)
            if container['Config'].get('Labels',{}).get('nesterai.assignment')!=id:raise ValueError('verification identity conflict')
        if not self.await_runner(name,deadline):return {'pending':True}
        if self.engine.inspect(name)['State'].get('ExitCode')!=0:raise ValueError('independent verification failed')
        output=self.engine.logs(name);report=json.loads(output)
        checks=report.get('criteria')
        if not isinstance(checks,list) or len(checks)!=len(criteria) or len({check.get('criterion') for check in checks})!=len(criteria) or any(check.get('criterion') not in criteria or check.get('passed') is not True or not isinstance(check.get('evidence'),str) or not 1<=len(check['evidence'])<=10000 for check in checks):raise ValueError('independent verification did not establish every criterion')
        result={'codeRevision':input['codeRevision'],'environment':spec['environment'],'criteria':checks,'summary':'Independent checks '+revision+' passed in network-isolated read-only verification; output SHA-256 '+hashlib.sha256(output).hexdigest()}
        with self.lock:
            record=self.read(id);record.setdefault('verifications',{})[key]=result;self.save(record)
        return result

    def evaluate(self,input):
        spec=input['spec'];project=input['projectId'];id=input['id']
        if not self.host_runtime or not isinstance(project,str) or not project or '/' in project or not isinstance(id,str) or len(id)>2000:raise ValueError('scoped evaluation configuration required')
        checks=Path('/etc/nesterai/checks')/project
        if checks.is_symlink():raise ValueError('checks cannot be a symlink')
        if spec['checksPath']!=str(checks):raise ValueError('evaluation checks belong to another project')
        files=[]
        for file in sorted(checks.rglob('*')):
            if file.is_symlink():raise ValueError('checks cannot contain symlinks')
            if file.is_file():files.append([str(file.relative_to(checks)),hashlib.sha256(file.read_bytes()).hexdigest()])
        revision=hashlib.sha256(json.dumps(files,separators=(',',':')).encode()).hexdigest()
        if not files or spec['revision']!=revision:raise ValueError('evaluation checks changed since policy approval')
        if not isinstance(spec['command'],list) or not spec['command'] or len(spec['command'])>40 or any(not isinstance(value,str) or not value or len(value)>4000 for value in spec['command']) or type(spec['timeoutSeconds']) is not int or not 1<=spec['timeoutSeconds']<=3600:raise ValueError('bounded evaluation command required')
        if any(not isinstance(input.get(key),str) or len(input[key])>20000 for key in ('baseline','candidate')):raise ValueError('bounded candidate data required')
        fingerprint=hashlib.sha256(json.dumps(input,sort_keys=True).encode()).hexdigest()
        name='nesterai-eval-'+hashlib.sha256((self.control_network+':'+id+revision).encode()).hexdigest()[:32];journal=self.state/(name+'.json')
        with self.lock:
            if journal.exists():
                cached=json.loads(journal.read_text())
                if cached['fingerprint']!=fingerprint:raise ValueError('evaluation identity changed')
                return cached['result']
            deadline=self.runner_deadline(name,spec['timeoutSeconds'])
            try:container=self.engine.inspect(name)
            except EngineError:
                self.engine.call('POST','/containers/create?name='+name,{'Image':self.image,'User':'10001:10001','Entrypoint':spec['command'],'WorkingDir':'/tmp','Env':['NESTERAI_EVALUATION_INPUT='+json.dumps({'baseline':input['baseline'],'candidate':input['candidate']}),'PYTHONDONTWRITEBYTECODE=1'],'Labels':{'nesterai.evaluation':id,'nesterai.fingerprint':fingerprint},'HostConfig':{'NetworkMode':'none','ReadonlyRootfs':True,'CapDrop':['ALL'],'SecurityOpt':['no-new-privileges:true'],'PidsLimit':128,'Memory':1024**3,'NanoCpus':1_000_000_000,'Mounts':[{'Type':'bind','Source':str(self.host_runtime/'checks'/project),'Target':'/checks','ReadOnly':True}],'Tmpfs':{'/tmp':'rw,nosuid,nodev,size=256m,mode=1777'}}})
                self.engine.call('POST','/containers/'+name+'/start');container=self.engine.inspect(name)
            if container['Config'].get('Labels',{}).get('nesterai.evaluation')!=id or container['Config'].get('Labels',{}).get('nesterai.fingerprint')!=fingerprint:raise ValueError('evaluation identity conflict')
        if not self.await_runner(name,deadline):return {'pending':True}
        if self.engine.inspect(name)['State'].get('ExitCode')!=0:raise ValueError('evaluation command failed')
        output=self.engine.logs(name);report=json.loads(output)
        import math
        if report.get('metric')!=spec['metric'] or any(type(report.get(key)) not in (int,float) or not math.isfinite(report[key]) for key in ('baseline','candidate')) or type(report.get('samples')) is not int or report['samples']<spec['minimumSamples']:raise ValueError('evaluation did not establish its configured metric and sample size')
        passed=report['candidate']>=report['baseline'] if spec['direction']=='increase' else report['candidate']<=report['baseline']
        result={'baseline':report['baseline'],'candidate':report['candidate'],'metric':spec['metric'],'environment':spec['environment'],'passed':passed,'evidence':[{'id':name,'source':'isolated_evaluation_runner','revision':revision,'quote':'Independent operator-supplied checks exited successfully. Samples: '+str(report['samples'])+'; output SHA-256 '+hashlib.sha256(output).hexdigest()}]}
        temporary=journal.with_suffix('.tmp');temporary.write_text(json.dumps({'fingerprint':fingerprint,'result':result}));temporary.chmod(0o600);temporary.replace(journal);return result

    def watchdog_once(self,now=None):
        now=time.time() if now is None else now
        for file in self.state.glob('*.json'):
            try:
                record=json.loads(file.read_text())
                if record.get('kind')=='runner':
                    if now>=record['deadline'] and self.engine.inspect(record['name'])['State']['Running']:self.engine.call('POST','/containers/'+record['name']+'/stop?t=2')
                    continue
                if record['state'] in ('preparing','running') and now>=record['startedAt']+record['maxRuntime']:
                    if self.control(record['id'],'cancel')['state']=='cancelled':record['state']='timed_out';self.save(record)
            except Exception:continue

def server(supervisor,token,port=3410):
    if len(token)<32:raise ValueError('dedicated supervisor credential required')
    class Handler(BaseHTTPRequestHandler):
        def log_message(self,*_args):pass
        def handle_request(self):
            try:
                if self.path=='/health':value={'status':'ok'}
                else:
                    if not hmac.compare_digest(self.headers.get('Authorization',''),'Bearer '+token):self.send_error(403);return
                    size=int(self.headers.get('Content-Length','0'))
                    if not 0<=size<=512000:raise ValueError('bounded body required')
                    body=json.loads(self.rfile.read(size)) if size else {}
                    if self.path=='/v1/runs' and self.command=='POST':value=supervisor.create(body)
                    elif self.path=='/v1/evaluations' and self.command=='POST':value=supervisor.evaluate(body)
                    else:
                        parts=self.path.split('/');id=unquote(parts[3])
                        if len(parts)==5 and parts[4]=='status':value=supervisor.status(id)
                        elif len(parts)==5 and parts[4]=='control':value=supervisor.control(id,body['action'])
                        elif len(parts)==5 and parts[4]=='export':value=supervisor.export_revision(id,body)
                        elif len(parts)==5 and parts[4]=='verify':value=supervisor.verify(id,body)
                        elif len(parts)==5 and parts[4]=='request':value=supervisor.request(id,body['path'],body.get('body'))
                        else:raise ValueError('unsupported route')
                data=json.dumps(value).encode();self.send_response(200);self.send_header('Content-Type','application/json');self.send_header('Content-Length',str(len(data)));self.end_headers();self.wfile.write(data)
            except Exception:self.send_response(503);self.end_headers();self.wfile.write(b'{"code":"isolated_execution_unavailable"}')
        do_GET=handle_request;do_POST=handle_request
    return ThreadingHTTPServer(('0.0.0.0',port),Handler)

if __name__=='__main__':
    systems=json.loads(Path(os.environ['NESTERAI_SYSTEMS_CONFIG_FILE']).read_text()) if os.environ.get('NESTERAI_SYSTEMS_CONFIG_FILE') else {}
    instance=Supervisor(Engine(),'/workspaces',os.environ.get('NESTERAI_SUPERVISOR_STATE','/var/lib/executor'),os.environ['NESTERAI_EXECUTION_IMAGE'],os.environ['NESTERAI_CONTROL_NETWORK'],systems)
    def monitor():
        while True:instance.watchdog_once();time.sleep(1)
    threading.Thread(target=monitor,daemon=True).start();server(instance,os.environ['NESTERAI_SUPERVISOR_TOKEN']).serve_forever()
