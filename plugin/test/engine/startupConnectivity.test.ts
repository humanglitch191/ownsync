import assert from 'node:assert/strict';
import {test} from 'node:test';
import {fileURLToPath} from 'node:url';
import {createJiti} from 'jiti';

const stub=fileURLToPath(new URL('../leave-obsidian.cjs',import.meta.url));
const jiti=createJiti(import.meta.url,{alias:{obsidian:stub},tryNative:false,moduleCache:false});
Object.assign(jiti(stub),jiti('../adapter/obsidian-api.cjs'));
const {VaultSession}=jiti('../../src/session.ts') as typeof import('../../src/session');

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
