import { readFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { recompileShadow,promoteShadow,recoverShadowPromotion } from '../packages/wiki/dist/src/index.js'
import { compileModelFromEnv } from '../services/meeting-ingest/dist/src/wiki-publish.js'

const [action,...args]=process.argv.slice(2),flags=Object.fromEntries(args.reduce((pairs,value,index)=>{if(index%2===0)pairs.push([value.replace(/^--/,''),args[index+1]]);return pairs},[]))
if(action==='--help'||action==='help'){console.log('build --root ROOT --shadow SHADOW --meetings INPUT.json\npromote --root ROOT --shadow SHADOW --sha256 REVIEWED_DIGEST\nrecover --root ROOT --sha256 REVIEWED_DIGEST');process.exit(0)}
if(!flags.root||action!=='recover'&&!flags.shadow)throw new Error('Use build|promote --root ABSOLUTE_ROOT --shadow ABSOLUTE_SHADOW, with --meetings INPUT.json for build or --sha256 REVIEWED_DIGEST for promotion')
if(action==='build'){
  const meetings=JSON.parse(await readFile(resolve(flags.meetings),'utf8')),model=compileModelFromEnv(process.env)
  if(!Array.isArray(meetings)||!meetings.length||!model)throw new Error('Provide meeting inputs and a configured compilation model')
  const result=await recompileShadow({sourceRoot:flags.root,shadowRoot:flags.shadow,meetings,model})
  console.log(JSON.stringify({...result,next:'Review the complete shadow snapshot and its source spans before explicit promotion.'}))
}else if(action==='promote')console.log(JSON.stringify(await promoteShadow({root:flags.root,shadowRoot:flags.shadow,expectedSha256:flags.sha256})))
else if(action==='recover')console.log(JSON.stringify(await recoverShadowPromotion(flags.root,flags.sha256)))
else throw new Error('Select build, promote or recover')
