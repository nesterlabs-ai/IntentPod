import assert from 'node:assert/strict'
import { after, before, test } from 'node:test'
import { createServer, request } from 'node:http'
import { resolve } from 'node:path'
import { serveBrandAsset } from '../assets.mjs'

const sourceRoot=resolve(import.meta.dirname,'../../..')
let server,port
before(async()=>{
  server=createServer(async(req,res)=>{
    try{
      const served=await serveBrandAsset(req,res,{sourceRoot,pathname:req.url.split('?')[0]})
      if(!served){res.writeHead(404,{'content-type':'text/plain'});res.end('Not found')}
    }catch{res.writeHead(500,{'content-type':'text/plain'});res.end('Asset unavailable')}
  })
  await new Promise((resolve,reject)=>{server.once('error',reject);server.listen(0,'127.0.0.1',resolve)})
  port=server.address().port
})
after(async()=>{if(server)await new Promise(resolve=>server.close(resolve))})
const call=(path,method='GET')=>new Promise((resolve,reject)=>{
  const req=request({host:'127.0.0.1',port,path,method,headers:{connection:'close'}},res=>{
    const parts=[];res.on('data',part=>parts.push(part));res.on('end',()=>resolve({status:res.statusCode,headers:res.headers,body:Buffer.concat(parts)}));res.on('error',reject)
  });req.on('error',reject);req.end()
})
const assets=[['theme.css',/^text\/css(?:;|$)/],['wordmark.svg',/^image\/svg\+xml(?:;|$)/],['trace.svg',/^image\/svg\+xml(?:;|$)/],['favicon.svg',/^image\/svg\+xml(?:;|$)/],['instrument-sans.woff2',/^font\/woff2(?:;|$)/],['instrument-sans-ext.woff2',/^font\/woff2(?:;|$)/],['Instrument-Sans-OFL.txt',/^text\/plain(?:;|$)/],['ibm-plex-mono-400.woff2',/^font\/woff2(?:;|$)/],['ibm-plex-mono-500.woff2',/^font\/woff2(?:;|$)/],['IBM-Plex-Mono-OFL.txt',/^text\/plain(?:;|$)/],['dm-sans.ttf',/^font\/ttf(?:;|$)/],['DM-Sans-OFL.txt',/^text\/plain(?:;|$)/],['inter.woff2',/^font\/woff2(?:;|$)/],['Inter-OFL.txt',/^text\/plain(?:;|$)/],['jakarta.woff2',/^font\/woff2(?:;|$)/],['OFL.txt',/^text\/plain(?:;|$)/]]

test('each public brand asset is served with its correct MIME type and a nonempty response',async()=>{
  for(const [name,mime]of assets){const response=await call(`/brand/${name}`);assert.equal(response.status,200,name);assert.match(response.headers['content-type'],mime,name);assert.ok(response.body.length>0,name)}
})
test('HEAD requests preserve the asset response type and send no response body',async()=>{
  for(const [name,mime]of assets){const response=await call(`/brand/${name}`,'HEAD');assert.equal(response.status,200,name);assert.match(response.headers['content-type'],mime,name);assert.equal(response.body.length,0,name)}
})
test('unknown, encoded and traversal paths cannot expose files outside the exact asset allowlist',async()=>{
  for(const path of ['/brand','/brand/','/brand/unknown.svg','/brand/assets.mjs','/brand/public/theme.css','/brand/.env','/brand/../assets.mjs','/brand/../../package.json','/brand/%2e%2e/assets.mjs','/brand/%2E%2E%2Fassets.mjs','/brand/theme.css/extra','/brand/theme.css%00','/brand/%74heme.css','/brand//theme.css','/brand/THEME.CSS']){const response=await call(path);assert.equal(response.status,404,path);assert.equal(response.body.toString(),'Not found',path)}
})
test('asset paths refuse every method other than GET and HEAD',async()=>{
  for(const method of ['POST','PUT','PATCH','DELETE','OPTIONS']){const response=await call('/brand/theme.css',method);assert.equal(response.status,404,method);assert.equal(response.body.toString(),'Not found',method)}
})
