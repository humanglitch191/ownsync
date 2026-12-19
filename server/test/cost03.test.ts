import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { build } from "esbuild";
import { benchHarness } from "./itemsHarness.ts";

// Real workerd SQLite counters; opaque deterministic bytes, not owner data.
const wrapper = `
import { DurableObject } from 'cloudflare:workers';
import { ItemStore } from '../src/items';
import { encodeItemClient, encodeItemServer } from '../src/itemsCodec';
export class Bench extends DurableObject {
 async fetch(req) {
  const n=Number(new URL(req.url).searchParams.get('n'));
  const sql=this.ctx.storage.sql;
  sql.exec('CREATE TABLE settings(key TEXT PRIMARY KEY,value)');
  let now=100, reads=0,writes=0,queries=0,bytes=0,operations=0;
  const store=new ItemStore(this.ctx.storage,()=>now,(r,w)=>{reads+=r;writes+=w;queries++});
  store.init();
  const id=(n,width=32)=>n.toString(16).padStart(width,'0');
  const chunk=id(1,64), head=new Uint8Array(128);
  store.chunkPut(chunk,new Uint8Array(256));
  for(let i=1;i<=n;i++) {
   const p={item:id(i),inc:id(i),op:id(i),path:id(i,64),expect:0,epoch:1,deleted:false,hold:false,head,chunks:[chunk],keep:[],release:[]};
   if(store.put(p,1,false).answer.t!=='ok') throw Error('seed');
  }
  const reset=()=>{reads=writes=queries=bytes=operations=0};
  const stats=()=>({reads,writes,queries,bytes,operations});
  const edit=(keep)=>{
   const current=store.current(id(1));
   const p={t:'put',item:id(1),inc:id(1),op:id(current.rev+1),path:id(1,64),expect:current.rev,epoch:1,deleted:false,hold:false,head,chunks:[chunk],keep,release:[]};
   bytes+=encodeItemClient(p).length; operations++;
   const result=store.put(p,1,false);
   if(result.answer.t!=='ok') throw Error(JSON.stringify(result.answer));
   bytes+=encodeItemServer(result.answer).length; operations++;
   return result;
  };
  reset(); for(let i=0;i<20;i++) edit([]); const repeated=stats();
  reset(); edit(Array.from({length:4},()=>({head,chunks:[chunk]}))); const conflict=stats();
  reset(); for(const h of store.since(0)) {bytes+=encodeItemServer({t:'item',...h}).length;operations++} const catchup=stats();
  now+=9*86400000;
  reset(); edit([]); store.afterSave(false); const daily=stats();
  const cursor=store.cursor(), versions=store.versions(id(1),false);
  const current=store.current(id(1));
  const p={item:id(1),inc:id(1),op:id(9999),path:id(1,64),expect:current.rev,epoch:1,deleted:false,hold:false,head,chunks:[chunk],keep:[{head,chunks:[id(9999,64)]}],release:[]};
  const missing=store.put(p,1,false);
  if(missing.answer.reason!=='chunk' || store.cursor()!==cursor) throw Error('missing shared chunk accepted or changed state');
  const stale=store.put({...p,expect:0},1,false);
  if(stale.answer.reason!=='rev' || store.cursor()!==cursor) throw Error('revision check bypassed');
  // A third traversal would gather all the copies before validating the head.
  let walks=0;
  const copies={length:500,*[Symbol.iterator](){
   walks++;
   for(let i=0;i<this.length;i++) yield {head,chunks:[]};
  }};
  if(store.put({...p,keep:copies},1,false).answer.t!=='ok' || walks!==2)
   throw Error('large conflict list was materialized early');
  return Response.json({repeated,conflict,catchup,daily,cursor,versions});
 }
}
export default {fetch(req,env){return env.BENCH.getByName('vault').fetch(req)}};
`;

async function measure(n: number, baseline: boolean) {
 const script=(await build({stdin:{contents:wrapper,resolveDir:new URL('./',import.meta.url).pathname},bundle:true,format:'esm',write:false,external:['cloudflare:workers'],plugins:[{name:'baseline',setup(b){
  b.onLoad({filter:/\/src\/items\.ts$/},args=>{
   let contents=readFileSync(args.path,'utf8');
   if(baseline) {
    const pattern=/const sharedSizes = [^;]+;/;
    assert.match(contents,pattern);
    contents=contents.replace(pattern,'const sharedSizes = undefined;');
   }
   return {contents,loader:'ts'};
  });
 }}]})).outputFiles[0]!.text;
 const {mf}=await benchHarness({script},{durableObjects:{BENCH:{className:'Bench',useSQLite:true}}});
 try {const r=await mf.dispatchFetch('https://bench.invalid/?n='+n);assert.equal(r.status,200,await r.clone().text());return await r.json() as any;} finally {await mf.dispose();}
}
for(const n of [100,1000]) test('cost03 identical populated vault load, heads='+n,async t=>{
 const before=await measure(n,true), after=await measure(n,false);
 t.diagnostic(JSON.stringify({n,before:{...before,versions:undefined},after:{...after,versions:undefined}}));
 assert.deepEqual(after.repeated,before.repeated);
 assert.deepEqual(after.catchup,before.catchup);
 assert.deepEqual(after.daily,before.daily);
 assert.equal(after.conflict.queries,before.conflict.queries-4);
 assert.equal(after.conflict.reads,before.conflict.reads-4);
 assert.equal(after.conflict.writes,before.conflict.writes);
 assert.equal(after.conflict.bytes,before.conflict.bytes);
 assert.equal(after.conflict.operations,before.conflict.operations);
 assert.deepEqual(after.versions,before.versions);
 assert.equal(after.cursor,before.cursor);
});
