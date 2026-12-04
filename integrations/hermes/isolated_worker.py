"""Private Hermes home and kanban board inside one assignment container."""
import json
import os
from pathlib import Path
import subprocess
import sys
import time
from bridge import Bridge,server
from setup import initialize

request=json.loads(Path('/state/worker-request.json').read_text())
assignment=request['assignment'];token=request['bridgeToken'];model=request['model'];profile=assignment['profile']
home=Path('/state/hermes');initialize(home,Path('/workspace'),model['model'],'custom')
subprocess.run(['hermes','profile','create',profile,'--no-alias'],capture_output=True,check=True) if profile not in ('sarah','default') else None
profile_home=home if profile=='default' else home/'profiles'/profile;profile_home.mkdir(parents=True,exist_ok=True)
(profile_home/'config.yaml').write_text(json.dumps({'model':{'default':model['model'],'provider':'custom','base_url':'http://egress:8080/v1','api_key':model['token'],'api_mode':'chat_completions'},'terminal':{'backend':'local','cwd':'/workspace','timeout':180},'kanban':{'dispatch_in_gateway':profile=='default'},'gateway':{'multiplex_profiles':True},'agent':{'max_turns':60}}))
from setup import install_skill, write_new
template=Path(__file__).parent/'templates'
write_new(profile_home/'SOUL.md',('You are an independent '+assignment.get('role','reviewer')+' reviewer. Inspect and test the exact delivered commit against the separately approved criteria. Do not change repository files. Return a structured review report in nesterai_result.review.\n' if assignment.get('phase')=='review' else '')+(template/'SARAH.md').read_text())
install_skill(profile_home/'skills/nesterai-delivery/SKILL.md',(template/'DELIVERY-SKILL.md').read_text())
inner={**assignment,'repository':{**assignment['repository'],'workspacePath':'/workspace'}}
inner['repository']['baseBranch']=subprocess.check_output(['git','-C','/workspace','branch','--show-current'],text=True).strip()
inner['taskKind']=assignment.get('phase','implementation');inner['reviewTarget']=assignment.get('reviewOf')
inner['provider']='custom'
inner.pop('projectCardId',None);inner.pop('phase',None);inner.pop('reviewOf',None);inner.pop('maxCostMicros',None);inner.pop('memberId',None);inner.pop('access',None);inner.pop('isolation',None)
project={'id':assignment['projectId'],'repository':inner['repository'],'execution':{'profile':profile}}
projects=Path('/state/projects.json');projects.write_text(json.dumps({'projects':[project]}))
os.environ['HERMES_HOME']=str(home)
bridge=Bridge(home=home,state='/state/bridge',projects_file=projects)
# The supervisor mounted an already isolated checkout. Avoid a linked worktree
# referring back to a host checkout outside this worker namespace.
os.environ['NESTERAI_PRIVATE_WORKSPACE']='/workspace'
bridge.submit(inner)
app=server(bridge,token,'127.0.0.1',3400)
import threading
threading.Thread(target=app.serve_forever,daemon=True).start()
child=subprocess.Popen(['hermes','gateway'],start_new_session=True)
try:
    while child.poll() is None:
        bridge.watchdog_once();time.sleep(1)
finally:
    app.shutdown()
    if child.poll() is None:child.terminate();child.wait(10)
sys.exit(child.returncode or 0)
