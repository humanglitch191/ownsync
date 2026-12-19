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
