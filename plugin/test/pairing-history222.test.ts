import assert from 'node:assert/strict';
import {test,type TestContext} from 'node:test';
import {fileURLToPath} from 'node:url';
import {createJiti} from 'jiti';
import {IDBFactory} from 'fake-indexeddb';
import {memoryPorts} from './sim';
import {unpackPairing} from '../../protocol/ownsync';
import {decodeClient,encodeServer} from '../../server/src/wire';
import {decodeItemClient,encodeItemServer,isItemClientFrame} from '../../server/src/itemsCodec';
import {VaultKeys,type Stored} from '../src/keys';
import {EngineConnection,type Status} from '../src/engine/client/connection';

const stub=fileURLToPath(new URL('./leave-obsidian.cjs',import.meta.url));
const load=createJiti(import.meta.url,{alias:{obsidian:stub,'ownsync:move-reader':stub},tryNative:false,moduleCache:false});
const {default:Ownsync}=load('../src/app/main.ts') as typeof import('../src/app/main');
const host='https://worker.example',vault='0123456789abcdef0123456789abcdef';

function invitation(owner:VaultKeys){
    const p=unpackPairing(owner.pairingPayload()!);
    return {ring:new Map([[p.epoch,p.vmk]]),pin:{number:p.number,hash:p.hash,pairedBy:p.pairerId}};
}

// Ordinary enrollment and removal produce the log. Only delivery timing and
// which existing rows are available vary in the transport below.
async function history(depth:number){
    const owner=await VaultKeys.fresh(vault,memoryPorts(),{},new Map([[0,new Uint8Array(32).fill(7)]]));
    const rows:Stored[]=[],rotations:number[]=[];
    async function accept(writer:VaultKeys){
        const pending=writer.pendingOffer!;
        assert.equal(pending.number,rows.length);
        rows.push({number:pending.number,blob:pending.blob});
        await owner.receive(rows,true);
        assert.equal(owner.state.head?.number,pending.number);
    }
    await owner.genesis();
    await accept(owner);
    const guests:VaultKeys[]=[];
    for(let i=0;i<depth;i++){
        const {ring,pin}=invitation(owner);
        const guest=await VaultKeys.fresh(vault,memoryPorts(),{},ring,pin);
        await guest.receive(rows);
        await accept(guest);
        guests.push(guest);
    }
    for(const guest of guests){
        await owner.removeFromEngine(guest.me.id);
        rotations.push(rows.length);
        await accept(owner);
    }
    assert.equal(owner.epoch,depth);
    return {owner,rows,rotations};
}
const logs=new Map<number,ReturnType<typeof history>>();
function fixture(depth:number){
    if(!logs.has(depth))logs.set(depth,history(depth));
    return logs.get(depth)!;
}

function replaceGlobal(t:TestContext,key:string,value:unknown){
    const prior=Object.getOwnPropertyDescriptor(globalThis,key);
    Object.defineProperty(globalThis,key,{value,configurable:true});
    t.after(()=>{if(prior)Object.defineProperty(globalThis,key,prior);else Reflect.deleteProperty(globalThis,key)});
}
async function until(done:()=>boolean,label:string){
    for(let i=0;!done();i++){
        assert.ok(i<20000,'waiting for '+label);
        await new Promise(setImmediate);
    }
}

function sockets(t:TestContext){
    const all:Socket[]=[];
    class Socket {
        static OPEN=1;
        static CLOSING=2;
        readyState=1;
        onopen?:()=>void;
        onmessage?:(event:{data:ArrayBuffer})=>void;
        onerror?:()=>void;
        sent:string[]=[];
        constructor(){
            all.push(this);
            queueMicrotask(()=>this.onopen?.());
        }
        send(bytes:Uint8Array){
            const frame=isItemClientFrame(bytes)?decodeItemClient(bytes):decodeClient(bytes);
            this.sent.push(frame.t);
        }
        deliver(bytes:Uint8Array){this.onmessage?.({data:Uint8Array.from(bytes).buffer})}
        records(rows:Stored[]){
            for(const row of rows)this.deliver(encodeServer({t:'record',...row}));
        }
        end(){this.deliver(encodeServer({t:'records',recovery:new Uint8Array()}))}
        close(){this.readyState=3}
    }
    replaceGlobal(t,'WebSocket',Socket);
    return async(index:number)=>{
        await until(()=>!!all[index]?.sent.length,'membership request '+index);
        const socket=all[index]!;
        assert.deepEqual(socket.sent,['fetch']);
        return socket;
    };
}

for(const depth of [0,2])for(const early of [false,true])for(const action of ['unload','leave','newer','failed newer'])
test('pairing read stays outside transitions '+JSON.stringify({depth,early,action}),{timeout:5000},async t=>{
    const {owner,rows}=await fixture(depth);
    const nextSocket=sockets(t),db=new IDBFactory();
    replaceGlobal(t,'indexedDB',db);
    const opened=t.mock.method(db,'open'),erased=t.mock.method(db,'deleteDatabase');
    const secrets=new Map<string,string>(),saves:string[]=[];
    const plugin=new Ownsync({} as never,{} as never);
    Object.assign(plugin.settings,{host,vaultId:vault});
    Object.assign(plugin,{
        app:{appId:'installation',saveLocalStorage(){},secretStorage:{
            getSecret:(key:string)=>secrets.get(key),setSecret:(key:string,value:string)=>secrets.set(key,value)
        }},
        saveData:async()=>{saves.push(plugin.settings.host)},
        restartSession:async()=>{}
    });
    t.after(()=>plugin.onunload());
    const start=(address:string)=>{
        const {ring,pin}=invitation(owner);
        return plugin.setUp(address,vault,ring,undefined,pin);
    };
    const idle=plugin['transitions'];
    const stale=assert.rejects(start(host),/pairing attempt is no longer current/);
    const first=await nextSocket(0);
    if(early)first.records(rows);
    assert.equal(plugin['transitions'],idle);
    assert.deepEqual(await db.databases(),[]);
    assert.equal(secrets.size,0);
    if(action==='unload')plugin.onunload();
    if(action==='leave')await plugin.leave();
    if(action==='newer'||action==='failed newer'){
        const current=start('https://next.example');
        const second=await nextSocket(1);
        if(action==='newer')second.records(rows);
        second.end();
        if(action==='newer')await current;
        else await assert.rejects(current,/did not return the pairing device/);
        assert.equal(plugin.hasKey(),action==='newer');
    }
    const before=[...secrets];
    if(!early)first.records(rows);
    first.end();
    await stale;
    assert.deepEqual([...secrets],before);
    assert.deepEqual(saves,action==='leave'?[host]:action==='newer'?['https://next.example']:[]);
    assert.equal(opened.mock.callCount(),action==='newer'?1:0);
    assert.equal(erased.mock.callCount(),0);
    assert.equal(plugin.settings.vaultId,action==='leave'?'':vault);
    assert.equal((await db.databases()).length,action==='newer'?1:0);
});

for(const depth of [2,3])for(let gap=1;gap<depth;gap++)for(const first of ['missing','offline'])
test('older history gates catch-up '+JSON.stringify({depth,gap,first}),async t=>{
    const {rows,owner,rotations}=await fixture(depth);
    const {ring,pin}=invitation(owner);
    const keys=await VaultKeys.fresh(vault,memoryPorts(),{},ring,pin);
    const nextSocket=sockets(t);
    let retry:(()=>void)|undefined;
    replaceGlobal(t,'window',{
        setTimeout(fn:()=>void){retry=fn;return 1},
        clearTimeout(id?:number){if(id===1)retry=undefined}
    });
    const statuses:Status[]=[],problems:string[]=[],checks:number[]=[];
    let cursors=0;
    const link=new EngineConnection(host,keys,{
        cursor(){cursors++;return 9},checkpoint(seq){checks.push(seq)},
        status(s){statuses.push(s)},problem(error){problems.push(String(error))},
        receive:()=>assert.fail('unexpected item'),defer:()=>assert.fail('unexpected deferral')
    });
    t.after(()=>link.disconnect());
    link.connect();
    const failures=first==='missing'?['missing','offline']:['offline','missing'];
    for(const [i,mode] of [...failures,'complete'].entries()){
        const engine=await nextSocket(2*i);
        engine.records(rows.slice(pin.number));
        engine.end();
        const fetch=await nextSocket(2*i+1);
        assert.equal(keys.missingOlder,true);
        assert.deepEqual(engine.sent,['fetch']);
        assert.equal(cursors,0);
        assert.equal(keys.keyFor(0),undefined);
        if(mode==='offline')fetch.onerror!();
        else{
            fetch.records(mode==='missing'?rows.filter(r=>r.number!==rotations[gap-1]):rows);
            fetch.end();
        }
        if(mode!=='complete'){
            await until(()=>!!retry,'scheduled retry');
            assert.equal(engine.readyState,3);
            assert.equal(link.status,'offline');
            assert.equal(problems.length,i+1);
            assert.match(problems[i]!,mode==='missing'?/Missing original vault key/:/could not reach/);
            assert.equal(keys.missingOlder,true);
            if(mode==='missing'){
                assert.ok(keys.keyFor(gap));
                assert.equal(keys.keyFor(gap-1),undefined);
            }
            assert.deepEqual(engine.sent,['fetch']);
            assert.equal(cursors,0);
            assert.deepEqual(checks,[]);
            assert.ok(!statuses.includes('catching up'));
            retry!();
            continue;
        }
        await until(()=>engine.sent.includes('since'),'first item scan');
        assert.deepEqual(engine.sent,['fetch','hello','since']);
        assert.equal(cursors,1);
        assert.equal(keys.missingOlder,false);
        for(let epoch=0;epoch<=depth;epoch++)assert.deepEqual(keys.keyFor(epoch),owner.keyFor(epoch));
        engine.deliver(encodeItemServer({t:'done',seq:12}));
        await until(()=>engine.sent.includes('append'),'enrollment after catch-up');
        const pending=keys.pendingOffer!;
        engine.records([{number:pending.number,blob:pending.blob}]);
        engine.end();
        await until(()=>link.status==='synced','membership accepted');
        assert.deepEqual(checks,[12]);
        assert.equal(problems.length,2);
    }
});
