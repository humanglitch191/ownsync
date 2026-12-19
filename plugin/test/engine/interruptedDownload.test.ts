import assert from 'node:assert/strict';
import test from 'node:test';
import {storedPath} from '../../src/engine/item.ts';
import {device,item,path,downloaded,edited} from './interruptedDownload.fixture';

for(const outside of [undefined,edited])test('interrupted startup keeps the unsent note bound, outside edit '+!!outside,async t=>{
    const phone=device();t.after(phone.close);
    await phone.unsent('unsent');
    const first=await phone.boot(),row=await (await first.item(item)).state();
    assert.equal(row.intent?.installed,false);
    assert.equal(row.intent?.target,'unsent');
    assert.equal(phone.disk(),downloaded);
    // Stop after the opening transaction, before the first guarded install.
    const client=await phone.boot(outside),local=await client.item(item);
    assert.equal(phone.owner(),item);
    assert.equal(storedPath(row),path);
    assert.equal(phone.disk(),outside??downloaded);
    await client.syncPass();await client.settled();
    const put=await local.enqueue();
    assert.equal(put?.expect,1);
    assert.equal(put?.head.content,'unsent');
    assert.deepEqual(put?.keep.map(h=>h.content),outside?[outside]:[]);
    assert.equal(phone.disk(),'unsent');
    assert.equal(phone.writes(),1);
    assert.equal((await local.state()).intent,undefined);
    assert.deepEqual(phone.issues,[]);
});

test('an absent unsent note still requires a missing-file decision',async t=>{
    const phone=device();t.after(phone.close);
    await phone.unsent('unsent');
    const client=await phone.boot(null),local=await client.item(item);
    assert.ok(local.missing);
    assert.equal((await local.state()).intent,undefined);
    assert.equal((await local.state()).mine,'unsent');
    assert.equal(phone.disk(),undefined);
});

test('an interrupted first download cannot claim an unrelated file at the destination',async t=>{
    const phone=device();t.after(phone.close);
    await phone.interrupt('verify');
    const client=await phone.boot(edited),local=await client.item(item);
    assert.equal(phone.owner(),undefined);
    assert.equal(storedPath(await local.state()),null);
    assert.equal((await local.verify((await local.prepare())!))?.kind,'blocked');
    assert.equal(phone.disk(),edited);
    assert.equal(phone.writes(),0);
    assert.deepEqual(phone.issues,[]);
});

for(const previous of [path,null,undefined])test('replay retains the original binding '+previous+' without claiming the destination',async t=>{
    const phone=device();t.after(phone.close);
    const destination=previous===path?'Moved.md':path;
    await phone.unsent('unsent',row=>{
        row.base.path=destination;
        if(previous!==undefined)row.previousPath=previous;
        row.intent={base:row.base,target:'unsent',installed:false,sample:{value:downloaded,generation:0,diskGeneration:0}};
    });
    for(let i=0;i<2;i++){
        const client=await phone.boot(),row=await (await client.item(item)).state();
        assert.equal(row.previousPath,previous);
        assert.equal(storedPath(row),previous??null);
        assert.equal(phone.owner(destination),undefined);
        if(previous)assert.equal(phone.owner(previous),item);
        assert.equal(phone.disk(),downloaded);
        assert.deepEqual(phone.issues,[]);
    }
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

test('a same-session outside save is not fresh startup evidence',async t=>{
    const phone=device();t.after(phone.close);
    const local=await phone.interrupt('verify');
    await local.outsideSave(downloaded);
    assert.equal((await local.state()).dirty,true);
    assert.equal((await local.state()).intent?.installed,false);
});

test('typing after replay verification invalidates a matching older save report',async t=>{
    const phone=device();t.after(phone.close);
    await phone.interrupt('verify');
    const client=await phone.boot(),local=await client.item(item);
    const stamp=local.captureDiskSave();
    assert.equal((await local.verify((await local.prepare())!))?.kind,'installed');
    // An edit and undo returned the bytes to the same value in a newer generation.
    const previous=local.sample();
    t.mock.method(local['parts'].adapter,'sample',()=>({...previous,generation:previous.generation+2}));
    await local.dispatch();await local.finish();
    await local.diskSaved(downloaded,stamp);
    assert.equal((await local.state()).dirty,true);
    await local.diskSaved(downloaded,local.captureDiskSave());
    assert.equal((await local.state()).dirty,false);
});

for(const cut of ['verify','dispatch'] as const)
test('missing file after '+cut+' is recreated without a host save and a later outside edit wins',async t=>{
    const phone=device();t.after(phone.close);
    await phone.interrupt(cut);
    const client=await phone.boot(null),local=await client.item(item);
    await client.syncPass();await client.settled();
    if(cut==='dispatch'){
        assert.equal(local.missing,true);
        assert.equal(phone.disk(),undefined);
        assert.equal(await client.answerMissing(item,'bring back'),true);
    }
    assert.equal(local.missing,false);
    assert.equal(phone.disk(),downloaded);
    const recovered=await local.state();
    assert.equal(recovered.intent,undefined);
    assert.equal(await local.enqueue(),undefined);
    assert.equal(phone.sends(),0);
    const again=await phone.boot(edited);
    await again.syncPass();await again.settled();
    const put=await (await again.item(item)).enqueue();
    assert.equal(phone.disk(),edited);
    assert.equal(put?.head.content,edited);
    assert.deepEqual(put?.keep,[]);
    assert.ok(!recovered.dirty);
    assert.deepEqual(phone.issues,[]);
});

test('a missing confirmed download can still be deleted everywhere',async t=>{
    const phone=device();t.after(phone.close);
    await phone.interrupt('dispatch');
    const client=await phone.boot(null),local=await client.item(item);
    assert.equal(local.missing,true);
    assert.equal(await client.answerMissing(item,'delete everywhere'),true);
    assert.equal((await local.enqueue())?.deleted,true);
    assert.equal(phone.disk(),undefined);
    assert.deepEqual(phone.issues,[]);
});

for(const cut of ['dispatch','finish'] as const)for(const outside of [edited,''])
test('confirmed '+cut+' followed by an outside edit before first restart, length '+outside.length,async t=>{
    const phone=device();t.after(phone.close);
    const local=await phone.interrupt('dispatch');
    if(cut==='finish')await local.finish();
    const client=await phone.boot(outside);
    await client.syncPass();await client.settled();
    const put=await (await client.item(item)).enqueue();
    assert.equal(phone.disk(),outside);
    assert.equal(put?.head.content,outside);
    assert.deepEqual(put?.keep,[]);
    assert.equal(phone.writes(),0);
    assert.deepEqual(phone.issues,[]);
});

for(const cut of ['dispatch','finish'] as const)
test('without disk confirmation at '+cut+' the divergent file is kept through replay',async t=>{
    const phone=device();t.after(phone.close);
    const local=await phone.interrupt('verify');
    // An editor installation can confirm the text without confirming a disk write.
    const sample=local.sample();
    t.mock.method(local['parts'].adapter,'sample',()=>({...sample,diskGeneration:0}));
    await local.dispatch();
    if(cut==='finish')await local.finish();
    const client=await phone.boot('different bytes');
    const reopened=await client.item(item),state=await reopened.state();
    assert.equal(state.dirty,true);
    assert.deepEqual(state.pins.map(p=>p.content),['different bytes']);
    assert.equal(state.intent?.target,downloaded);
    await client.syncPass();await client.settled();
    const put=await reopened.enqueue();
    assert.equal(phone.disk(),downloaded);
    assert.equal(put?.head.content,downloaded);
    assert.deepEqual(put?.keep.map(p=>p.content),['different bytes']);
    assert.deepEqual(phone.issues,[]);
});

test('edit and undo after closed-file read-back prevent dispatch from confirming that generation',async t=>{
    const phone=device();t.after(phone.close);
    const local=await phone.interrupt('verify');
    const sample=local.sample();
    assert.equal(sample.diskGeneration,1);
    t.mock.method(local['parts'].adapter,'sample',()=>({...sample,generation:sample.generation+2}));
    await local.dispatch();await local.finish();
    assert.equal((await local.state()).dirty,true);
    const client=await phone.boot('unreported save');
    await client.syncPass();await client.settled();
    const put=await (await client.item(item)).enqueue();
    assert.equal(put?.head.content,downloaded);
    assert.deepEqual(put?.keep.map(h=>h.content),['unreported save']);
    assert.deepEqual(phone.issues,[]);
});
