import 'fake-indexeddb/auto';
import './sim.ts';
import assert from 'node:assert/strict';
import {test} from 'node:test';
import * as P from '../../protocol/ownsync';
import {VaultKeys} from '../src/keys';
import {memoryPorts} from './sim';
import {parsePairLink,parseVaultCode} from '../src/links';
import {fixture} from './engine/sameDeviceResume.fixture';

// Finite input domains; IDs are opaque and never choose the schedule.
for(const byte of [1,7,19,255])test('invitation requires its exact record before setup, key byte '+byte,async()=>{
    const vault='0123456789abcdef0123456789abcdef';
    const owner=await VaultKeys.fresh(vault,memoryPorts(),{},new Map([[0,new Uint8Array(32).fill(byte)]]));
    await owner.genesis();
    const pending=owner.state.pending!;
    await owner.receive([{number:pending.number,blob:pending.blob}],true);
    const invite=P.unpackPairing(owner.pairingPayload()!);
    const pin={number:invite.number,hash:invite.hash,pairedBy:invite.pairerId};
    const records=[{number:pending.number,blob:pending.blob}];
    for(const valid of [false,true]){
        const ring=new Map([[invite.epoch,invite.vmk]]);
        const prepare=()=>VaultKeys.prepare(vault,ring,{},pin,k=>k.validatePairing(valid?records:[]));
        if(valid){const ready=await prepare();assert.equal(ready.state.head?.number,pin.number);}
        else await assert.rejects(prepare);
    }
});
for(const n of [1,2,7,31])test('setup parsing keeps complete scoped origins '+n,()=>{
    const host='https://worker'+n+'.example',vaultId=n.toString(16).padStart(32,'0'),code='a'.repeat(32);
    assert.deepEqual(parsePairLink({host,vaultId,code}),{host,vaultId,code});
    for(const bad of [host+'/path',host+'?query=1','http://worker'+n+'.example']){
        assert.equal(parsePairLink({host:bad,vaultId,code}),null);
        assert.equal(parseVaultCode(bad+'#'+'b'.repeat(64)),null);
    }
    assert.deepEqual(parseVaultCode(host+'#'+'b'.repeat(64)),{host,owner:'b'.repeat(64)});
});
for(const payload of ['📝','e\u0301','東京','line\nnext'])for(const hidden of [false,true])
test('wake reconnect retains exact editor edit '+JSON.stringify({payload,hidden}),async t=>{
    const f=await fixture(t);
    await f.type(payload);await f.save();await f.ack(f.puts[0]!);
    await f.away(hidden);await f.type(' continued');
    if(hidden)f.client.connection['setStatus']('synced');
    await f.settle();await f.save();
    const pending=await f.local.enqueue();
    assert.equal(pending?.head.content,'Trip'+payload+' continued');
    assert.deepEqual(pending?.keep,[]);
    await f.ack(f.puts[f.puts.length-1]!);
    assert.equal((await f.local.state()).base.content,f.text());
});

import {fileURLToPath} from 'node:url';
import {createJiti} from 'jiti';
import {shortId,vaultIdOf} from '../src/keys';
const stub=fileURLToPath(new URL('./leave-obsidian.cjs',import.meta.url));
const load=createJiti(import.meta.url,{alias:{obsidian:stub,'ownsync:move-reader':stub},tryNative:false,moduleCache:false});
const {default:Ownsync,OwnsyncSettingTab}=load('../src/app/main.ts') as typeof import('../src/app/main');
for(const byte of [1,7,31])for(const left of [false,true])for(const keyed of [false,true])
test('settings index preserves pairing provenance and visibility '+JSON.stringify({byte,left,keyed}),()=>{
    const me=new Uint8Array(16).fill(byte),other=new Uint8Array(16).fill(byte+1);
    const plugin={settings:{vaultId:'a'.repeat(32),host:'https://worker.example',deviceName:'Desk',maxFileMB:20},
        hasKey:()=>keyed,attachments:true,deviceName:'Desk',deviceNames:new Map([[shortId(me),'Desk'],[shortId(other),'Phone']]),
        leftDevices:new Set(left?[shortId(other)]:[]),
        session:{keys:{me:{id:me},vaultId:me,state:{head:{members:[{id:me,pairedBy:me,pairedAt:0},{id:other,pairedBy:me,pairedAt:byte*1000}]}}}},
        refreshNames:()=>assert.fail('indexing fetched device names')};
    const tab=new OwnsyncSettingTab({} as never,plugin as unknown as InstanceType<typeof Ownsync>);
    const rows=tab.getSettingDefinitions().flatMap(item=>'type' in item?item.items:[item]);
    const phone=rows.find(row=>row.name==='Phone ('+shortId(other)+')');
    assert.equal(!!phone,keyed);
    if(phone){assert.equal(phone.desc?.startsWith('Left this vault. '),left);assert.ok(phone.desc?.includes('by this device.'));assert.ok(phone.desc?.includes(new Date(byte*1000).toLocaleString()));}
    for(const row of rows)if(row.name)assert.equal(typeof row.searchable==='function'?row.searchable():row.searchable,row.visible());
    assert.equal(rows.some(row=>row.name==='Add a device'),keyed);
    assert.equal(rows.some(row=>row.name==='Set up Ownsync'),!keyed);
});
for(const status of [200,401,410,503])for(const current of [false,true])
test('leave reports skip current installation and retain transient failures '+JSON.stringify({status,current}),async t=>{
    const priorNavigator=Object.getOwnPropertyDescriptor(globalThis,'navigator');
    Object.defineProperty(globalThis,'navigator',{configurable:true,value:{onLine:true}});
    t.after(()=>{if(priorNavigator)Object.defineProperty(globalThis,'navigator',priorNavigator)});
    const vault='a'.repeat(32),me=new Uint8Array(16).fill(7),host='https://worker.example';
    const report={host,vaultId:P.hex(await vaultIdOf(vault)),device:P.hex(me.subarray(0,4)),proof:'b'.repeat(64)};
    let saved=JSON.stringify([report]);
    const plugin=new Ownsync({} as never,{} as never);
    Object.assign(plugin.settings,{host,vaultId:current?vault:''});
    Object.assign(plugin,{app:{secretStorage:{getSecret:()=>saved,setSecret:(_id:string,value:string)=>{saved=value}}},session:current?{keys:{me:{id:me}}}:null});
    const api=load(stub) as Pick<typeof import('obsidian'),'requestUrl'>;
    const requests=t.mock.method(api,'requestUrl',async (options:import('obsidian').RequestUrlParam)=>{
        assert.equal(options.url,host+'/vault/'+report.vaultId+'/leave');
        assert.equal(P.hex(new Uint8Array(options.body as ArrayBuffer)),report.proof+report.device);return {status} as never;
    });
    await plugin['retryLeaveReports']();
    assert.equal(requests.mock.callCount(),current?0:1);
    assert.equal(!!saved,current||status===503);
});
