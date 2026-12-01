#!/usr/bin/env python3
"""Optional real-model coding smoke in an installation-owned temporary workspace."""
import argparse
import json
import os
from pathlib import Path
import shlex
import subprocess
import sys
import tempfile
from urllib.parse import urlparse

parser=argparse.ArgumentParser()
parser.add_argument('--env-file',default='.env')
parser.add_argument('--hermes-command',default='["hermes"]')
parser.add_argument('--repository',help='Existing isolated temporary Git workspace supplied by the delivery harness')
args=parser.parse_args()
root=Path(__file__).resolve().parents[1]
sys.path.insert(0,str(root/'integrations/hermes'))
from setup import initialize

def run(command,**options):
    result=subprocess.run(command,capture_output=True,text=True,timeout=options.pop('timeout',120),**options)
    if result.returncode:
        raise RuntimeError(f'{command[0]} failed; inspect the private evaluation log')
    return result.stdout.strip()

values={}
for line in Path(args.env_file).read_text().splitlines():
    if not line.strip() or line.lstrip().startswith('#'):continue
    tokens=shlex.split(line,comments=True)
    if tokens and tokens[0]=='export':tokens=tokens[1:]
    if tokens and '=' in tokens[0]:key,value=tokens[0].split('=',1);values[key]=value

base=values.get('SARAH_BASE_URL') or values.get('OPENAI_BASE_URL')
model=values.get('SARAH_MODEL') or values.get('OPENAI_MODEL')
if not base or not model:raise SystemExit('Configure an explicit model and endpoint for the live evaluation')
host=urlparse(base).hostname or ''
credential='DEEPSEEK_API_KEY' if host=='api.deepseek.com' else 'OPENAI_API_KEY' if host=='api.openai.com' else None
if not credential or not values.get(credential):raise SystemExit('Live smoke requires an explicitly supported endpoint with its matching provider credential')
directory=Path(tempfile.mkdtemp(prefix='nesterai-sarah-live-'))
directory.chmod(0o700)
repo=Path(args.repository).resolve() if args.repository else directory/'repository'
if args.repository and not repo.is_relative_to(Path(tempfile.gettempdir()).resolve()):raise SystemExit('Live evaluation requires an isolated temporary repository')
repo.mkdir(exist_ok=True)
command=json.loads(args.hermes_command)
env=dict(os.environ,HERMES_HOME=str(directory/'hermes'),HERMES_PROFILE='default')
for key in ('OPENAI_API_KEY','OPENROUTER_API_KEY','ANTHROPIC_API_KEY','DEEPSEEK_API_KEY','OPENAI_BASE_URL','CUSTOM_BASE_URL'):env.pop(key,None)
env[credential]=values[credential]
env['GIT_AUTHOR_NAME']=env['GIT_COMMITTER_NAME']='Sarah evaluation'
env['GIT_AUTHOR_EMAIL']=env['GIT_COMMITTER_EMAIL']='fixture@example.test'
if not args.repository:
    run(['git','init','-b','main',str(repo)])
    (repo/'package.json').write_text('{"type":"module"}\n')
    (repo/'invoice.js').write_text('export const exportInvoices = rows => "total\\n" + rows.map(row=>row.total).join("\\n") + "\\n";\n')
    run(['git','-C',str(repo),'add','.']);run(['git','-C',str(repo),'commit','-m','fixture: baseline invoice export'],env=env)
base_revision=run(['git','-C',str(repo),'rev-parse','HEAD'])
initialize(directory/'hermes',directory,model,'custom',command=command)
profile=directory/'hermes/profiles/sarah/config.yaml'
config=json.loads(profile.read_text());config['model']={'default':model,'provider':'custom','base_url':base,'api_mode':'chat_completions'};config['terminal']['cwd']=str(repo)
profile.write_text(json.dumps(config,indent=2)+'\n');profile.chmod(0o600)
prompt=(f'Implement the approved change only in {repo}: invoice.js exports exportInvoices(rows). '
        'Change its CSV to have header total,currency and preserve each row total and ISO currency exactly. '
        'For [{total:12.5,currency:"INR"},{total:0,currency:"USD"}], output must be "total,currency\\n12.5,INR\\n0,USD\\n". '
        'Inspect the code, implement, run a meaningful Node assertion, and create a Git commit in this fixture repository. '
        'The fixture repository is the authorized execution workspace. Do not change any other repository, contact any channel or deploy anything. '
        'This isolated coding evaluation has no Hermes kanban assignment; report the commit hash and checks in your final response. '
        'Do not ask questions. Keep the change small.')
log=directory/'private-agent.log'
report={'kind':'live-model-coding-smoke','providerHost':host,'model':model,'directory':str(directory),'baseRevision':base_revision}
try:
    with log.open('w') as output:
        log.chmod(0o600)
        result=subprocess.run(command+['--profile','sarah','chat','-q',prompt,'--quiet','--max-turns','12','--in',str(repo)],env=env,cwd=repo,stdout=output,stderr=subprocess.STDOUT,text=True,timeout=420)
    if result.returncode:raise RuntimeError('Sarah execution did not complete; private log retained')
    test=directory/'independent-check.mjs'
    test.write_text('import assert from "node:assert/strict";import{exportInvoices}from'+json.dumps((repo/'invoice.js').as_uri())+';assert.equal(exportInvoices([{total:12.5,currency:"INR"},{total:0,currency:"USD"}]),"total,currency\\n12.5,INR\\n0,USD\\n");\n')
    run(['node',str(test)])
    revision=run(['git','-C',str(repo),'rev-parse','HEAD'])
    if revision==base_revision:raise RuntimeError('Implementation was not committed')
    if run(['git','-C',str(repo),'status','--porcelain']):raise RuntimeError('Implementation left uncommitted changes')
    report.update(passed=True,codeRevision=revision,checks=['independent CSV assertion','new Git commit','clean fixture working tree'])
except Exception as error:
    report.update(passed=False,error=str(error));sys.exitcode=1
finally:
    (directory/'report.json').write_text(json.dumps(report,indent=2)+'\n')
    print(json.dumps(report,indent=2))
if not report.get('passed'):raise SystemExit(1)
