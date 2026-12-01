import {mkdir,chown} from 'node:fs/promises'

for(const path of ['/repo/.data','/repo/knowledge-base']){
  await mkdir(path,{recursive:true})
  await chown(path,10001,10001)
}
