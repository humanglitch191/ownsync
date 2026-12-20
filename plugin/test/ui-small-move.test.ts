import assert from 'node:assert/strict';
import test from 'node:test';
import {fileURLToPath} from 'node:url';
import {createJiti} from 'jiti';
import type {FakeEl} from './ui-small-obsidian';

const stub=fileURLToPath(new URL('./ui-small-obsidian.ts',import.meta.url));
const jiti=createJiti(import.meta.url,{alias:{obsidian:stub},tryNative:false});
const {moveScreen}=jiti('../src/app/moveScreen.ts') as typeof import('../src/app/moveScreen');
const {MoveHttpError}=jiti('../src/import/move.ts') as typeof import('../src/import/move');
const {ListModal}=jiti('../src/ui/listModal.ts') as typeof import('../src/ui/listModal');
const {confirmUnsentExport}=jiti('../src/ui/privateCopies.ts') as typeof import('../src/ui/privateCopies');
const tick=()=>new Promise(resolve=>setImmediate(resolve));

test('desktop unsent notes discloses the exact destination and defaults to Cancel',async t=>{
    const {Modal}=jiti(stub) as typeof import('./ui-small-obsidian');
    let modal:InstanceType<typeof Modal>|undefined;
    t.mock.method(Modal.prototype,'open',function(this:InstanceType<typeof Modal>){modal=this});
    const signal=new AbortController().signal,location='.ownsync-backup-unsent-example/verified';
    const confirm=()=>confirmUnsentExport({} as never,signal,location);
    const button=(label:string)=>modal!.contentEl.all().find(e=>e.tag==='button'&&e.text===label)!;
    const cancelled=confirm();
    const text=modal!.contentEl.all().map(e=>e.text).join(' ');
    assert.ok(text.includes(location));
    assert.match(text,/private plaintext.*vault folder’s permissions.*other sync tools/);
    assert.ok(button('Cancel').focused);
    button('Cancel').onclick!();
    assert.equal(await cancelled,false);
    const saved=confirm();
    button('Save').onclick!();
    assert.equal(await saved,true);
});

test('Move displays typed refusals and clears stale results when either action starts',async t=>{
    let content:FakeEl|undefined;
    const open=ListModal.prototype.onOpen;
    t.mock.method(ListModal.prototype,'onOpen',function(this:InstanceType<typeof ListModal>){
        open.call(this);
        content=this.contentEl as unknown as FakeEl;
    });
    const signal=new AbortController();
    t.after(()=>signal.abort());
    let attempts=0,backups=0,completed=false;
    let resumeBackup!:()=>void;
    const blockedBackup=new Promise<void>(resolve=>{resumeBackup=resolve});
    const result=moveScreen({} as never,'Move explanation.',async budget=>{
        assert.equal(budget,undefined);
        if(++attempts===1)throw new MoveHttpError(401,'Unauthorized');
        if(attempts===2)throw new MoveHttpError(409,'Move already in progress.');
        return 'Vault moved.';
    },signal.signal,async budget=>{
        assert.equal(budget,undefined);
        if(++backups===1){
            await blockedBackup;
            throw Error('Backup folder is full.');
        }
        return 'Local backup saved.';
    });
    void result.then(()=>{completed=true});
    await tick();
    const detail=()=>content!.all().find(e=>e.classes.includes('setting-item-description'))?.text;
    const press=async(label:string)=>{
        const button=content!.all().find(e=>e.tag==='button' && e.text===label);
        assert.ok(button && !button.disabled);
        button.onclick!();
        await tick();
    };

    await press('Move this vault');
    assert.match(detail()!,/HTTP 401.*Ownsync setup in place.*Back up local work.*Retry Move.*still listed there/);
    const base='Move explanation. Changes made on this device will sync after the move.';
    await press('Back up local work');
    assert.equal(detail(),base);
    resumeBackup();
    await tick();
    assert.equal(detail(),base+' Backup folder is full.');
    await press('Back up local work');
    assert.equal(detail(),base+' Local backup saved.');
    assert.equal(completed,false);
    assert.equal(attempts,1);
    await press('Move this vault');
    assert.equal(detail(),'Move already in progress.');
    await press('Move this vault');
    assert.equal(await result,true);
});
