"""Bridge-side lifecycle for isolated workers; no container engine credential here."""
import hashlib
import json
import os
from pathlib import Path
import secrets
import re
import stat
import tempfile
from urllib.parse import quote
from urllib.request import Request,build_opener,HTTPRedirectHandler

class NoRedirect(HTTPRedirectHandler):
    def redirect_request(self,*_args):return None

class IsolationClient:
    def __init__(self,bridge):self.bridge=bridge
    def call(self,path,body=None):
        endpoint=os.environ.get('NESTERAI_SUPERVISOR_URL','')
        if not endpoint:raise ValueError('configure the isolated supervisor')
        request=Request(endpoint.rstrip('/')+path,headers={'Authorization':'Bearer '+os.environ['NESTERAI_SUPERVISOR_TOKEN'],'Content-Type':'application/json'},data=None if body is None else json.dumps(body).encode())
        with build_opener(NoRedirect).open(request,timeout=30) as response:
            raw=response.read(2*1024*1024+1)
            if len(raw)>2*1024*1024:raise ValueError('supervisor response exceeded its bound')
            result=json.loads(raw)
            if result.get('pending'):
                from bridge import BridgeError
                raise BridgeError('execution_pending','Independent checks are still running',503)
            return result
    def submit(self,assignment,repository,project):
        from bridge import BridgeError
        bridge=self.bridge
        if not bridge.model_proxy or os.environ.get('NESTERAI_MODEL_PROXY_ENFORCED')!='true':raise BridgeError('isolated_model_meter_required','Isolated execution requires the model budget gateway',503)
        if not assignment.get('access') or assignment.get('maxCostMicros')!=assignment['access'].get('maxCostMicros'):raise BridgeError('access_grant_required','Bind the reviewed access grant to isolated execution',403)
        canonical=json.dumps({key:value for key,value in assignment.items() if key!='externalTaskId'},sort_keys=True,separators=(',',':'));fingerprint=hashlib.sha256(canonical.encode()).hexdigest()
        with bridge.exclusive():
            record=bridge._record(assignment['id'])
            if record and record['fingerprint']!=fingerprint:raise BridgeError('assignment_conflict','Assignment identity changed')
            key=hashlib.sha256(assignment['id'].encode()).hexdigest()[:32];directory=repository/'.isolated'/key;workspace=directory/'workspace';home=directory/'state';home.mkdir(parents=True,exist_ok=True,mode=0o700)
            if not workspace.exists():
                bridge.run(['git','clone','--no-local','--no-hardlinks','--',str(repository),str(workspace)])
                bridge.run(['git','-C',str(workspace),'checkout','-B','nesterai/'+hashlib.sha256(assignment['id'].encode()).hexdigest()[:24],assignment['repository'].get('baseRevision') or assignment['repository']['baseBranch']])
                bridge.run(['git','-C',str(workspace),'config','core.hooksPath','/dev/null'])
            if not record:
                for revision in bridge.prerequisite_commits(assignment):
                    bridge.run(['git','-C',str(workspace),'fetch','--no-tags','--no-write-fetch-head',str(repository),revision])
            request_path=directory/'request.json'
            upstream=bridge.model_proxy.register(assignment['id'],assignment.get('provider') or os.environ.get('SARAH_PROVIDER','openai'),assignment.get('model') or os.environ['SARAH_MODEL'],assignment['maxCostMicros'])
            if request_path.exists():data=json.loads(request_path.read_text())
            else:
                data={'assignment':assignment,'bridgeToken':secrets.token_urlsafe(32),'model':{'model':assignment.get('model') or os.environ['SARAH_MODEL'],'token':secrets.token_urlsafe(32),'upstreamToken':upstream,'upstreamUrl':os.environ.get('NESTERAI_MODEL_PROXY_URL','http://hermes-bridge:3401/v1')}}
                request_path.write_text(json.dumps(data));request_path.chmod(0o600)
            uid=os.environ.get('NESTERAI_UID','10001');gid=os.environ.get('NESTERAI_GID','10001')
            if not uid.isdigit() or not gid.isdigit() or int(uid)<1 or int(gid)<1:raise ValueError('nonroot execution identity required')
            payload={**data,'workspace':str(workspace),'home':str(home),'user':uid+':'+gid}
            # Master proxy authority remains only in the broker. The worker sees
            # a separate scoped credential and cannot read the sibling container.
            worker_data={**data,'model':{key:value for key,value in data['model'].items() if key not in ('upstreamToken','upstreamUrl')}}
            (home/'worker-request.json').write_text(json.dumps(worker_data));(home/'worker-request.json').chmod(0o600)
            result=self.call('/v1/runs',payload)
            if not record:
                with bridge.connection() as conn:conn.execute('INSERT INTO assignments(id,fingerprint,request,board,task_id) VALUES(?,?,?,?,?)',(assignment['id'],fingerprint,canonical,assignment['projectId'],result['externalTaskId']))
            return result
    def status(self,assignment_id):
        bridge=self.bridge;record=bridge._record(assignment_id);assignment=json.loads(record['request']);result=self.call('/v1/runs/'+quote(assignment_id,safe='')+'/status')
        if result['state'] in ('in_review','completed','cancelled','failed'):bridge.model_proxy.close(assignment_id)
        usage=bridge.model_proxy.usage(assignment_id);result['usage']=usage
        if result.get('result'):
            from bridge import BridgeError
            delivered=result['result'];revision=delivered.get('codeRevision');base=assignment['repository'].get('baseRevision')
            if not isinstance(revision,str) or not re.fullmatch(r'(?:[a-f0-9]{40}|[a-f0-9]{64})',revision):raise BridgeError('invalid_revision','Deliver a full commit identity',502)
            if revision!=base and 'commit' not in assignment.get('access',{}).get('actions',[]):raise BridgeError('commit_authority_required','Changed committed code requires reviewed commit authority',403)
            _,repository,_,_=bridge.project(assignment['projectId'])
            try:bridge.run(['git','-C',str(repository),'cat-file','-e',revision+'^{commit}']);known=True
            except BridgeError:known=False
            if not known:
                info=self.call('/v1/runs/'+quote(assignment_id,safe='')+'/export',{'codeRevision':revision})
                bundle=repository/'.isolated'/hashlib.sha256(assignment_id.encode()).hexdigest()[:32]/'state/nesterai-delivery.bundle'
                descriptor=os.open(bundle,os.O_RDONLY|os.O_NOFOLLOW)
                with os.fdopen(descriptor,'rb') as stream:
                    metadata=os.fstat(stream.fileno())
                    if not stat.S_ISREG(metadata.st_mode) or not 0<metadata.st_size<=128*1024*1024:raise BridgeError('invalid_delivery_bundle','Deliver a bounded ordinary Git bundle',502)
                    data=stream.read(128*1024*1024+1)
                if len(data)!=info.get('bytes') or len(data)>128*1024*1024 or hashlib.sha256(data).hexdigest()!=info.get('sha256'):raise BridgeError('delivery_bundle_changed','Delivery bundle changed during handoff',502)
                with tempfile.TemporaryDirectory(prefix='delivery-',dir=bridge.state) as directory:
                    safe=Path(directory)/'delivery.bundle';safe.write_bytes(data);safe.chmod(0o600)
                    bridge.run(['git','-C',str(repository),'bundle','verify',str(safe)])
                    bridge.run(['git','-C',str(repository),'fetch','--no-tags','--no-write-fetch-head',str(safe),revision])
                bridge.run(['git','-C',str(repository),'cat-file','-e',revision+'^{commit}'])
            if base:bridge.run(['git','-C',str(repository),'merge-base','--is-ancestor',base,revision])
            for prerequisite in bridge.prerequisite_commits(assignment):
                bridge.run(['git','-C',str(repository),'merge-base','--is-ancestor',prerequisite,revision])
            delivered.update(codeRevision=revision,implementerId=assignment['profile'],usage=usage)
        return result
    def control(self,id,payload):
        if payload['action'] in ('pause','cancel'):self.bridge.model_proxy.close(id)
        if payload['action']=='resume':self.bridge.model_proxy.reopen(id)
        try:result=self.call('/v1/runs/'+quote(id,safe='')+'/control',{'action':payload['action']})
        except Exception:
            if payload['action']=='resume':self.bridge.model_proxy.close(id)
            raise
        return result
    def request(self,id,operation,payload):
        if operation=='review':self.bridge.model_proxy.reopen(id)
        try:result=self.call('/v1/runs/'+quote(id,safe='')+'/request',{'path':'/v1/assignments/'+quote(id,safe='')+'/'+operation,'body':payload})
        except Exception:
            if operation=='review':self.bridge.model_proxy.close(id)
            raise
        if operation=='review':self.bridge.model_proxy.reopen(id)
        return result
