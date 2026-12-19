import assert from 'node:assert/strict';
import test from 'node:test';
import {device,item,path,downloaded} from './engine/interruptedDownload.fixture';
import {storedPath} from '../src/engine/item';
import {Flow,CHANGED} from '../src/ui/flow';
import {keptList,type Kept} from '../src/ui/missing';

function generated(name:string,run:(pick:(limit:number)=>number,seed:number)=>Promise<void>){
    test(name,async()=>{
        for(let seed=22201;seed<22225;seed++){
            let state=seed;
            const pick=(limit:number)=>{
                state^=state<<13;state^=state>>>17;state^=state<<5;
                return (state>>>0)%limit;
            };
            try{await run(pick,seed)}
            catch(error){throw Error(name+' seed '+seed+'\n'+(error instanceof Error?error.stack:String(error)))}
        }
    });
}
const fragments=['','🦊','e\u0301','東京','\r\n','\n','\t','[[Note]]'];
const text=(pick:(n:number)=>number)=>Array.from({length:1+pick(12)},()=>fragments[pick(fragments.length)]).join('');

generated('HG interrupted download settles across repeated startups and publishes exact outside bytes',async(pick,seed)=>{
    const phone=device();
    try{
        const cut=pick(2)?'verify':'dispatch';
        await phone.interrupt(cut);
        for(let n=0,count=1+pick(4);n<count;n++){
            const client=await phone.boot();
            if(pick(2)){await client.syncPass();await client.settled()}
        }
        const recovered=await phone.boot();
        await recovered.syncPass();await recovered.settled();
        assert.equal(phone.disk(),downloaded);
        assert.equal(phone.owner(),item);
        assert.equal(await (await recovered.item(item)).enqueue(),undefined);
        assert.equal(phone.sends(),0);
        const outside=text(pick)+'outside '+seed;
        const client=await phone.boot(outside);
        await client.syncPass();await client.settled();
        const put=await (await client.item(item)).enqueue();
        assert.equal(phone.disk(),outside);
        assert.equal(put?.head.content,outside);
        assert.equal(put?.expect,1);
        assert.deepEqual(put?.keep,[]);
        assert.equal(phone.writes(),0);
        assert.deepEqual(phone.issues,[]);
    }finally{await phone.close()}
});

generated('HG unsent startup preserves exact edits and displaced outside text',async(pick,seed)=>{
    const phone=device();
    try{
        const mine='unsent '+seed+text(pick),outside='outside '+seed+text(pick);
        await phone.unsent(mine);
        for(let n=0,count=1+pick(4);n<count;n++){
            const client=await phone.boot();
            const row=await (await client.item(item)).state();
            assert.equal(storedPath(row),path);
            assert.equal(phone.owner(),item);
            assert.equal(phone.disk(),downloaded);
        }
        const client=await phone.boot(outside);
        await client.syncPass();await client.settled();
        const put=await (await client.item(item)).enqueue();
        assert.equal(put?.head.content,mine);
        assert.deepEqual(put?.keep.map(row=>row.content),[outside]);
        assert.equal(phone.disk(),mine);
        assert.equal(phone.writes(),1);
        assert.deepEqual(phone.issues,[]);
    }finally{await phone.close()}
});

generated('HG replayed path intent retains only its original disk owner',async(pick,seed)=>{
    const phone=device();
    try{
        const previous=[path,null,undefined][pick(3)];
        const destination=previous===path?'moved-'+seed+'.md':path;
        await phone.unsent('unsent '+seed,row=>{
            row.base.path=destination;
            if(previous!==undefined)row.previousPath=previous;
            row.intent={base:row.base,target:'unsent '+seed,installed:false,
                sample:{value:downloaded,generation:0,diskGeneration:0}};
        });
        for(let n=0,count=1+pick(5);n<count;n++){
            const client=await phone.boot(),row=await (await client.item(item)).state();
            assert.equal(row.previousPath,previous);
            assert.equal(storedPath(row),previous??null);
            assert.equal(phone.owner(destination),undefined);
            if(previous)assert.equal(phone.owner(previous),item);
            assert.equal(phone.disk(),downloaded);
        }
        assert.equal(phone.writes(),0);
        assert.deepEqual(phone.issues,[]);
    }finally{await phone.close()}
});

generated('HG kept review cancels stale selection and drops only the newly confirmed delivery',async(pick,seed)=>{
    let rows:Kept[]=[{item:'item-'+seed,seq:1+pick(20),name:'note '+text(pick)}];
    const dropped:Kept[]=[];
    const list=keptList({kept:async()=>rows,text:async()=>text(pick),drop:async row=>{
        dropped.push(row);rows=rows.filter(other=>other!==row);return 'done';
    }});
    const notices:string[]=[];
    const flow=new Flow(list,message=>notices.push(message));
    flow.redraw=()=>{};
    await flow.refresh();
    const action=list.each[0]!,old=flow.items[0]!;
    await flow.press(action,[old]);
    assert.ok(flow.asking);
    rows=[{...old,seq:old.seq+1}];
    await flow.refresh();
    assert.equal(flow.asking,undefined);
    assert.equal(flow.message,CHANGED);
    assert.deepEqual(dropped,[]);
    for(let n=0,count=1+pick(4);n<count;n++){
        await flow.press(action,flow.items);
        flow.cancel();
        assert.deepEqual(dropped,[]);
    }
    const current=flow.items[0]!;
    await flow.press(action,[current]);
    await flow.press(action,[current]);
    assert.deepEqual(dropped,[current]);
    assert.deepEqual(flow.items,[]);
    assert.equal(flow.message,'Kept copy dropped.');
    assert.deepEqual(notices,[]);
});

generated('HG path index mutations agree with authoritative bindings and disk references',async(pick,seed)=>{
    const {createJiti}=await import('jiti');
    const {fileURLToPath}=await import('node:url');
    const stub=fileURLToPath(new URL('./leave-obsidian.cjs',import.meta.url));
    const load=createJiti(import.meta.url,{alias:{obsidian:stub},tryNative:false});
    const {VaultSession}=load('../src/session.ts') as typeof import('../src/session');
    type Location=Parameters<InstanceType<typeof VaultSession>['move']>[0];
    const session:InstanceType<typeof VaultSession>=Object.assign(Object.create(VaultSession.prototype),{
        paths:new Map(),byItem:new Map(),byDisk:new Map(),
    });
    const active=new Map<string,Location>(),retired:Location[]=[];
    for(let step=0;step<80;step++){
        const id='item-'+pick(6),operation=pick(4),old=active.get(id);
        if(operation===0 && old){
            session['detach'](id);
            assert.equal(old.path,null);
            active.delete(id);retired.push(old);
        }else if(operation===1 && old){
            const disk=pick(2)?{hash:id+'-'+seed+'-'+step,size:pick(2000),chunks:[]}:'text '+step;
            session['setDisk'](old,disk);
            assert.deepEqual(old.disk,disk);
        }else{
            const destination='folder-'+pick(4)+'/note-'+seed+'-'+step+'.md';
            const loc:Location=operation===2&&old?old:{item:id,inc:'inc-'+step,kind:'attachment',
                path:null,disk:{hash:id+'-'+seed+'-'+step,size:pick(2000),chunks:[]},generation:0,diskGeneration:0};
            session['move'](loc,destination);
            assert.equal(loc.path,destination);
            if(old&&old!==loc)assert.equal(old.path,null);
            if(old&&old!==loc)retired.push(old);
            active.set(id,loc);
        }
        // A retired incarnation must not detach the newer item's binding.
        if(retired.length)session['move'](retired[pick(retired.length)]!,null);
        const expectedPaths=new Map([...active].map(([,loc])=>[loc.path!,loc]));
        const expectedItems=new Map([...active].map(([id,loc])=>[id,loc.path!]));
        const expectedDisk=new Map([...active.values()].filter(loc=>typeof loc.disk==='object')
            .map(loc=>{const disk=loc.disk as {hash:string;size:number};return [`${disk.hash}:${disk.size}`,loc.path!]}));
        assert.deepEqual(session['paths'],expectedPaths,'paths at step '+step);
        assert.deepEqual(session['byItem'],expectedItems,'item index at step '+step);
        assert.deepEqual(session['byDisk'],expectedDisk,'disk index at step '+step);
        for(const [id,loc] of active){
            assert.equal(session.itemAt(loc.path!),id);
            assert.equal(session.pathOf(id),loc.path);
        }
    }
});

generated('HG copyable text exposes exact Unicode and selects the complete value',async(pick,seed)=>{
    const {FakeEl}=await import('./ui-small-obsidian');
    const {selectableText}=await import('../src/ui/selectableText');
    const parent=new FakeEl('div'),label='Copy '+seed,contents=text(pick)+'\r\n\u202E'+text(pick);
    const rows=1+pick(20);
    selectableText(parent as unknown as HTMLElement,label,contents,rows);
    const field=parent.children.find(child=>child.tag==='textarea')!;
    const button=parent.children.find(child=>child.tag==='button')!;
    assert.equal(field.value,contents);
    assert.equal(field.readOnly,true);
    assert.equal(field.attrs['aria-label'],label);
    assert.equal(field.attrs.dir,'auto');
    assert.equal((field as unknown as HTMLTextAreaElement).rows,rows);
    button.onclick!();
    assert.equal(FakeEl.active,field);
    assert.equal(field.selectionStart,0);
    assert.equal(field.selectionEnd,contents.length);
    assert.equal(field.value,contents);
});
