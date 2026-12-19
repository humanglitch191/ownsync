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
