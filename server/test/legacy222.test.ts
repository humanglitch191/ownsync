import assert from 'node:assert/strict';
import test from 'node:test';
import {readFileSync} from 'node:fs';
import {runInNewContext} from 'node:vm';
import {build} from 'esbuild';

// Bundle only the production retention module; no Worker or listening socket.
const built=await build({entryPoints:[new URL('../src/snapshots.ts',import.meta.url).pathname],bundle:true,write:false,format:'esm'});
const {snapshotsToPrune,SNAPSHOT_BUDGET}=await import('data:text/javascript;base64,'+Buffer.from(built.outputFiles[0]!.contents).toString('base64')) as typeof import('../src/snapshots.ts');
const source=readFileSync(new URL('../public/app.js',import.meta.url),'utf8');
const card=source.slice(source.indexOf('function moveCard('),source.indexOf('function migrationCard('));
type Element={children:unknown[];props:{onclick?:()=>Promise<void>}};
function nodes(value:unknown):Element[]{
    if(!value||typeof value!=='object'||!('children' in value))return [];
    const node=value as Element;return [node,...node.children.flatMap(nodes)];
}
for(const day of [1,30,365,20000])for(const offset of [-1,0,1])
test('cleanup eligibility follows its timestamp '+JSON.stringify({day,offset}),async()=>{
    const now=day*86400000,calls:string[]=[];
    const v={id:'vault'+day,devices:[],move:{phase:'waiting',generation:day,waiting:[],reclaimAt:now+offset}};
    const shown=runInNewContext(card+'\nmoveCard(v)',{v,Date:class extends Date{static now(){return now}},
        h:(_tag:string,props:object,...children:unknown[])=>({props,children}),FAILED:'failed',
        api:async(path:string,body:{op:string;generation:number})=>{
            assert.equal(path,'/api/vaults/'+v.id+'/move');assert.equal(body.generation,day);calls.push(body.op);return {more:false};
        },dashboard:async()=>{calls.push('dashboard')}});
    const buttons=nodes(shown).filter(n=>n.children[0]==='Finish cleanup');
    assert.equal(buttons.length,offset<=0?1:0);
    if(offset<=0){await buttons[0]!.props.onclick!();assert.deepEqual(calls,['reclaim','dashboard']);}
    else assert.deepEqual(calls,[]);
});
for(const count of [2,3,7,31])test('snapshot pruning protects newest complete versions '+count,()=>{
    const rows=Array.from({length:count},(_,i)=>({day:100-i,size:Math.floor(SNAPSHOT_BUDGET/2),complete:true}));
    const before=structuredClone(rows);
    const removed=snapshotsToPrune(rows,100);
    assert.ok(!removed.includes(rows[0]!));assert.ok(!removed.includes(rows[1]!));
    assert.equal(removed.length,count-2);
    assert.deepEqual(rows,before);
    assert.deepEqual(snapshotsToPrune([...rows].reverse(),100).map(r=>r.day).sort(),removed.map(r=>r.day).sort());
});

// Load the real Worker class with only the Cloudflare base class replaced.
const worker=await build({entryPoints:[new URL('../src/index.ts',import.meta.url).pathname],bundle:true,write:false,format:'esm',platform:'node',plugins:[{
    name:'durable-object-port',setup(builder){
        builder.onResolve({filter:/^cloudflare:workers$/},()=>({path:'workers',namespace:'test-port'}));
        builder.onLoad({filter:/.*/,namespace:'test-port'},()=>({contents:'export class DurableObject {constructor(ctx){this.ctx=ctx}}',loader:'js'}));
    }
}]});
const {Vault}=await import('data:text/javascript;base64,'+Buffer.from(worker.outputFiles[0]!.contents).toString('base64'));
interface WorkerPort {
    uploadSnapshot(body:Uint8Array,now:number):Response;
    count(requests:number,rows?:number,flush?:boolean):void;
    flushedAt:number;
    usage:{day:number;requests:number;rows:number;lastActivity:null};
}
for(const bytes of [1,17,1024])for(const offset of [-1,0,1])
test('snapshot upload enforces per snapshot cap before aggregate allowance '+JSON.stringify({bytes,offset}),async()=>{
    const writes:string[]=[],size=50*1024*1024-bytes+offset;
    const port:WorkerPort=Object.assign(Object.create(Vault.prototype),{
        storedSnapshot:()=>({id:1,day:10,parts:2,received:1,size}),
        sql:{exec:()=>({toArray:()=>[]})},ctx:{storage:{transactionSync:(run:()=>void)=>run()}},
        write:(sql:string)=>writes.push(sql),dropSnapshots:()=>assert.fail('unexpected prune')
    });
    const body=new Uint8Array(20+bytes);new DataView(body.buffer).setUint16(18,2);
    const response=port.uploadSnapshot(body,10*86400000);
    assert.equal(response.status,offset>0?413:200);
    if(offset>0){assert.deepEqual(await response.json(),{error:'snapshot too large'});assert.deepEqual(writes,[]);}
    else assert.equal(writes.length,2);
});
for(const offset of [0,1,59999,60000,60001])test('usage counting honors restored flush deadline '+offset,t=>{
    const last=10*86400000;
    t.mock.timers.enable({apis:['Date'],now:last+offset});
    let flushes=0;
    const port:WorkerPort=Object.assign(Object.create(Vault.prototype),{
        deleted:false,flushedAt:last,usage:{day:10,requests:3,rows:7,lastActivity:null},
        flush:()=>{flushes++}
    });
    port.count(1,2);
    assert.equal(flushes,offset>=60000?1:0);
    assert.equal(port.usage.requests,4);assert.equal(port.usage.rows,9);
});
