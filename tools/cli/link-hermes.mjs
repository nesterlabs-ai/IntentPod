#!/usr/bin/env node
import {spawn} from 'node:child_process'
import {access,mkdir,readFile} from 'node:fs/promises'
import {join,resolve,isAbsolute} from 'node:path'
import {parseEnv} from '../../apps/setup/lib/config.mjs'

// This is an explicit operator action on an existing Hermes host. It never
// discovers arbitrary directories, evaluates .env as shell, or installs a CLI.
const args=process.argv.slice(2),values={}
for(let i=0;i<args.length;i+=2){if(!['--source','--config','--home'].includes(args[i])||!args[i+1]||!isAbsolute(args[i+1]))throw new Error('Use --source, --config and --home with explicit absolute directories.');values[args[i]]=resolve(args[i+1])}
for(const key of ['--source','--config','--home'])if(!values[key])throw new Error(`${key} is required.`)
const source=values['--source'],directory=values['--config'],home=values['--home']
await access(home);await access(join(source,'integrations/hermes/bridge.py'))
const config=parseEnv(await readFile(join(directory,'.env'),'utf8'))
if(config.SARAH_AUTH_MODE==='chatgpt_subscription')throw new Error('This local bridge helper needs an API-backed Sarah model. Use Pod-managed Hermes for the Pod subscription gateway, or configure an independently reachable external model gateway first.')
if(!(config.SARAH_MODEL||config.COORDINATOR_LLM_MODEL))throw new Error('Choose and save Sarah’s AI model in Pod before linking an existing Hermes home.')
const state=join(directory,'existing-hermes');await mkdir(state,{recursive:true,mode:0o700})
const env=Object.fromEntries(['PATH','HOME','TMPDIR','SSH_AUTH_SOCK'].filter(key=>process.env[key]).map(key=>[key,process.env[key]]))
for(const key of ['SARAH_MODEL','SARAH_PROVIDER','SARAH_BASE_URL','OPENAI_BASE_URL','OPENAI_API_KEY','ANTHROPIC_API_KEY','OPENROUTER_API_KEY','DEEPSEEK_API_KEY'])if(config[key])env[key]=config[key]
Object.assign(env,{HERMES_HOME:home,HERMES_BRIDGE_STATE:state,NESTERAI_PROJECTS_FILE:join(directory,'projects.json'),NESTERAI_REPOSITORIES_PATH:join(directory,'repositories'),HERMES_BRIDGE_HOST:'127.0.0.1',HERMES_BRIDGE_PORT:'3400',HERMES_BRIDGE_TOKEN:config.HERMES_EXTERNAL_BRIDGE_TOKEN||config.HERMES_BRIDGE_TOKEN})
if(!env.HERMES_BRIDGE_TOKEN||env.HERMES_BRIDGE_TOKEN.length<32)throw new Error('The selected bridge key needs at least 32 characters.')
let child
async function run(file,argv){return new Promise((resolve,reject)=>{child=spawn(file,argv,{env,stdio:'inherit',shell:false});child.once('error',reject);child.once('exit',code=>code===0?resolve():reject(new Error('Hermes setup or bridge process stopped unsuccessfully.')))})}
for(const signal of ['SIGINT','SIGTERM'])process.on(signal,()=>child?.kill(signal))
await run('hermes',['--version'])
await run('python3',[join(source,'integrations/hermes/setup.py'),'--home',home,'--repositories',env.NESTERAI_REPOSITORIES_PATH,'--model',config.SARAH_MODEL||config.COORDINATOR_LLM_MODEL,'--provider',config.SARAH_PROVIDER||'openai'])
console.log('Starting the authenticated Pod bridge on loopback port 3400. Keep this terminal running, or supervise it on the Hermes host. Publish a private HTTPS route reachable by Pod before linking it in Coding agents. No credentials are printed.')
await run('python3',[join(source,'integrations/hermes/bridge.py')])
