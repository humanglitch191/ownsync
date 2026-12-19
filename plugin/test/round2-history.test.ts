import 'fake-indexeddb/auto';
import './sim.ts';
import assert from 'node:assert/strict';
import {test,type TestContext} from 'node:test';
import {fileURLToPath} from 'node:url';
import {createJiti} from 'jiti';
import {storedPath} from '../src/engine/item.ts';
import {fixture} from './engine/sameDeviceResume.fixture';
import {device} from './engine/interruptedDownload.fixture';
const stub=fileURLToPath(new URL('./leave-obsidian.cjs',import.meta.url));
const jiti=createJiti(import.meta.url,{alias:{obsidian:stub},tryNative:false,moduleCache:false});
Object.assign(jiti(stub),jiti('./adapter/obsidian-api.cjs'));
const {VaultSession}=jiti('../src/session.ts') as typeof import('../src/session');
const item='1'.repeat(32),initial='Trip',first='Trip north';

// Finite generated domains: payload, confirmation order and restart cut.
const payloads=['📝','e\u0301','東京','\t','[[Note]]','line\nnext'];
async function resumeTyping(t:TestContext,payload:string){
    const f=await fixture(t);
    await f.type(' north');
    await f.save();
    await f.ack(f.puts[0]!);
    await f.away(false);
    // Let the editor flush before the host reports the intermediate save.
    await f.type(' a'+payload);
    await f.advance(200);
    const snapshot=f.text(),intermediate=f.puts[1]!;
    assert.equal((await f.local.enqueue())?.head.content,snapshot);
    await f.type('gain');
    return {...f,snapshot,intermediate};
}

for(const payload of payloads)for(const order of ['refusal','restart then refusal','save then restart then pull'])
test('recover a delayed disk snapshot when the put loses: '+order+' payload '+JSON.stringify(payload),async t=>{
    const f=await resumeTyping(t,payload);
    await f.deleteSuffix();
    await f.save(f.snapshot);
    if(order==='save then restart then pull')await f.save();
    const current=order==='refusal'?f:await fixture(t,await f.close());
    const {client,local,puts,competing,text,save,ack,notices}=current;
    assert.equal(puts[puts.length-1]?.op,f.intermediate.op);
    assert.equal(text(),first);
    const head=await competing('Trip north remote');
    if(order==='save then restart then pull')await client['receive']({t:'item',...head});
    else await client['receive']({t:'refused',reason:'rev',op:f.intermediate.op,head});
    await client.settled();
    assert.equal(text(),'Trip north remote');
    await save();
    const pending=await local.enqueue();
    assert.deepEqual(pending?.keep.map(h=>h.content),[f.snapshot]);
    assert.equal(pending?.head.content,text());
    await ack(puts[puts.length-1]!);
    assert.deepEqual(notices,['clash']);
    assert.deepEqual((await local.state()).pins,[]);
});


for(const payload of payloads)test('quiet save exact text '+JSON.stringify(payload),async t=>{
 const f=await fixture(t);await f.type(payload);await f.advance(199);assert.equal(f.puts.length,0);
 await f.advance(1);assert.equal(f.puts.length,1);assert.equal((await f.local.enqueue())?.head.content,initial+payload);
 await f.ack(f.puts[0]!);assert.equal((await f.local.state()).base.content,initial+payload);
});
for(const payload of payloads)test('wrong note blocks pending wake '+JSON.stringify(payload),async t=>{
 const f=await fixture(t);await f.type(payload);await f.advance(199);f.file.path='Other.md';await f.advance(4000);
 assert.equal(f.puts.length,0);assert.equal(await f.local.enqueue(),undefined);assert.equal((await f.local.state()).base.content,initial);
});
const downloaded='First download',edited=downloaded+'\nEdited outside Obsidian\n';

for(const payload of payloads)for(const outside of [undefined,edited])test('interrupted startup keeps the unsent note bound, outside edit '+!!outside+' payload '+JSON.stringify(payload),async t=>{
    const phone=device();t.after(phone.close);
    await phone.unsent(('unsent'+payload));
    const first=await phone.boot(),row=await (await first.item(item)).state();
    assert.equal(row.intent?.installed,false);
    assert.equal(row.intent?.target,('unsent'+payload));
    assert.equal(phone.disk(),downloaded);
    // Stop after the opening transaction, before the first guarded install.
    const client=await phone.boot(outside),local=await client.item(item);
    assert.equal(phone.owner(),item);
    assert.equal(storedPath(row),'Journal.md');
    assert.equal(phone.disk(),outside??downloaded);
    await client.syncPass();await client.settled();
    const put=await local.enqueue();
    assert.equal(put?.expect,1);
    assert.equal(put?.head.content,('unsent'+payload));
    assert.deepEqual(put?.keep.map(h=>h.content),outside?[outside]:[]);
    assert.equal(phone.disk(),('unsent'+payload));
    assert.equal(phone.writes(),1);
    assert.equal((await local.state()).intent,undefined);
    assert.deepEqual(phone.issues,[]);
});

for(const mode of ['regained','already online','offline','lost','hidden','explicit false','closed'] as const)
test('connectivity during vault mapping: '+mode,async()=>{
    const win=Object.assign(new EventTarget(),{navigator:{onLine:mode==='already online'||mode==='lost'}});
    const doc=Object.assign(new EventTarget(),{defaultView:win,hidden:false,querySelectorAll:()=>[]});
    const workspace={rootSplit:{doc},iterateAllLeaves(){},on(){}};
    const calls:string[]=[],connection={status:'offline'};
    let enter!:()=>void,resume!:()=>void;
    const mapping=new Promise<void>(resolve=>{enter=resolve});
    const pause=new Promise<void>(resolve=>{resume=resolve});
    const client={
        connection,itemIds:async()=>['item'],openKnown:async()=>{enter();await pause},
        connect(){calls.push('connect');connection.status='connecting'},
        disconnect(){calls.push('disconnect');connection.status='offline'},
        settled:async()=>{},focusItems:async()=>{},syncPass:async()=>{}
    };
    const session:InstanceType<typeof VaultSession>=Object.assign(Object.create(VaultSession.prototype),{
        app:{workspace,vault:{on(){}}},paths:new Map(),client,load(){},unload(){},registerEvent(){},
        registerDomEvent:(target:EventTarget,name:string,fn:EventListener)=>target.addEventListener(name,fn),
        inventory:{refresh:async()=>{},files:()=>[]},writes:new Set(),typing:{close(){}},db:{close(){}}
    });
    const starting=mode==='explicit false'?session.start(false):session.start();
    await mapping;
    assert.deepEqual(calls,win.navigator.onLine?['connect']:[]);
    doc.hidden=mode==='hidden';
    if(mode==='closed')await session.stop();
    win.navigator.onLine=mode!=='offline' && mode!=='lost';
    win.dispatchEvent(new Event(win.navigator.onLine?'online':'offline'));
    resume();
    await starting;
    if(mode==='lost')assert.deepEqual(calls,['connect','disconnect']);
    else if(mode==='closed')assert.deepEqual(calls,['disconnect']);
    else if(mode==='already online'||mode==='regained'){
        win.dispatchEvent(new Event('online'));
        assert.deepEqual(calls,['connect']);
    }else assert.deepEqual(calls,[]);
});

for(const payload of payloads)test('offline whole-document restore then openFile without a modify event cannot freeze the discarded draft '+JSON.stringify(payload),async t=>{
    const f=await fixture(t,undefined,false,true);
    for(let i=0;i<3+payload.length;i++){
        f.cm.dispatch({changes:{from:f.cm.state.doc.length,insert:payload},userEvent:'input.type'});
        await f.advance(34);
    }
    assert.equal(f.text(),initial+payload.repeat(3+payload.length));
    assert.equal(await f.local.enqueue(),undefined);
    f.cm.dispatch({changes:{from:0,to:f.cm.state.doc.length,insert:initial}});
    // Saving identical bytes produces no modify. No engine sample between
    // restoring the document and reusing the leaf for another note.
    await f.advance(1000);
    assert.equal(f.text(),initial);
    assert.equal(new TextDecoder().decode(await f.vault.adapter.readBinary()),initial);
    f.view.file={path:'Other.md'};
    await f.client.focusItems(new Set());
    await f.settle();
    assert.equal((await f.local.enqueue())?.head.content,undefined);
    f.connect();
    await f.settle();
    await f.advance(3000);
    assert.equal(f.puts.length,0);
});


for(const cut of ['verify','dispatch'] as const){
    test('an interrupted first download settles after '+cut+' without another disk event',async t=>{
        const phone=device();t.after(phone.close);
        await phone.interrupt(cut);
        const client=await phone.boot(),local=await client.item(item);
        assert.equal((await local.state()).intent?.installed,false,'still verify the guarded replay');
        for(let n=0;n<2;n++){await client.syncPass();await client.settled()}
        const state=await local.state();
        assert.equal(state.intent,undefined);
        assert.equal(await local.enqueue(),undefined);
        assert.equal(await client.waitingReason(item,state),undefined);
        assert.ok(!state.dirty);
        assert.equal(phone.disk(),downloaded);
        assert.equal(phone.sends(),0);assert.equal(phone.writes(),0);
        assert.deepEqual(phone.issues,[]);
    });

    test('an outside edit after recovery from '+cut+' stays current and publishes without a conflict',async t=>{
        const phone=device();t.after(phone.close);
        await phone.interrupt(cut);
        const replay=await phone.boot();
        await replay.syncPass();await replay.settled();
        const client=await phone.boot(edited);
        await client.syncPass();await client.settled();
        const local=await client.item(item),put=await local.enqueue();
        assert.equal(phone.disk(),edited);
        assert.equal(put?.head.content,edited);
        assert.equal(put?.expect,1);
        assert.deepEqual(put?.keep,[]);
        assert.deepEqual((await local.state()).pins,[]);
        assert.equal(phone.sends(),1);assert.equal(phone.writes(),0);
        assert.deepEqual(phone.issues,[]);
    });
}
