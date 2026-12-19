import assert from 'node:assert/strict';
import {test} from 'node:test';
import {FlushClock, storedPath} from '../../src/engine/item.ts';
import {device, downloaded, path as journal} from './interruptedDownload.fixture';
import {fixture, initial, first, item, path} from './sameDeviceResume.fixture';

// Residual time in 100 ms steps. Zero also represents an expired constraint.
// A missing burst means that no key has arrived since the last consume.
type ClockState = {cooldown:number; burst?:{quiet:number; limit:number}};
type Action = 'key' | 'consume' | 'step';

function transition(state:ClockState, action:Action):ClockState {
    const {cooldown, burst} = state;
    switch(action){
        case 'key': return {cooldown, burst:{quiet:2, limit:burst?.limit ?? 6}};
        case 'consume': return {cooldown:burst ? 30 : cooldown};
        case 'step': {
            const decay = (n:number) => Math.max(0, n-1);
            return {cooldown:decay(cooldown), burst:burst && {
                quiet:decay(burst.quiet), limit:decay(burst.limit)
            }};
        }
    }
}

// A save is eligible when the cadence permits it and either burst gate opens.
// Search the remaining interval to avoid copying the deadline expression.
function wait(state:ClockState, active:boolean){
    if(!state.burst)return undefined;
    for(let steps=0; steps<=30; steps++){
        if(steps+(active ? 18 : 0)<state.cooldown)continue;
        if(steps>=state.burst.quiet || steps>=state.burst.limit)return steps*100;
    }
    assert.fail('No eligible step within the maximum cooldown');
}

void test('every reachable residual clock state agrees with FlushClock for both peer modes', t=>{
    const queue:{state:ClockState; trace:Action[]}[] = [{state:{cooldown:0}, trace:[]}];
    const seen = new Set([JSON.stringify(queue[0]!.state)]);
    let transitions=0;
    for(const {state,trace} of queue){
        for(const action of ['key','consume','step'] as const){
            const next=transition(state,action), history=[...trace,action];
            const key=JSON.stringify(next);
            if(!seen.has(key)){
                seen.add(key);
                queue.push({state:next,trace:history});
            }
            // Replay one shortest representative of the source, then this edge.
            let now=0;
            const clock=new FlushClock(()=>now);
            for(const event of history){
                if(event==='step')now+=100;
                else if(event==='key')clock.dirty();
                else clock.consume();
            }
            for(const active of [false,true]){
                const at=clock.deadline(active);
                assert.equal(at===undefined ? undefined : Math.max(0,at-now),
                    wait(next,active), history.join(' ')+' active='+active);
            }
            transitions++;
        }
    }
    t.diagnostic(JSON.stringify({states:seen.size,transitions}));
    assert.equal(seen.size,527);
    assert.equal(transitions,1581);
});

type Event = 'type' | 'undo' | 'save' | 'wake';

// Include every prefix as a crash point. Save reports the first edit, even
// if the user has since undone it. Either a save or a wake consumes the timer.
function histories(){
    const queue:Event[][]=[[]];
    for(const trace of queue){
        if(!trace.length){
            queue.push(['type']);
            continue;
        }
        if(!trace.includes('undo'))queue.push([...trace,'undo']);
        if(!trace.includes('save'))queue.push([...trace,'save']);
        const last=trace[trace.length-1];
        if(last==='type' || last==='undo')queue.push([...trace,'wake']);
    }
    return queue;
}

const traces=histories();
void test('bounded edit graph includes every crash prefix',()=>{
    assert.equal(traces.length,17);
    assert.equal(traces.reduce((n,h)=>n+h.length,0),52);
});

for(const trace of traces)for(const outside of [undefined,'outside 📝\n']){
    const label=(trace.join(' ') || 'idle')+' / '+(outside===undefined?'unchanged':'outside');
    void test('two offline opens preserve the note owner and recovery text after '+label,async t=>{
        const f=await fixture(t);
        let screen=initial, disk=initial, durable=initial, dirty=false;
        let frozen:string|undefined;
        const pins:string[]=[];
        for(const event of trace){
            switch(event){
                case 'type':
                    await f.type(' north');
                    screen=first;
                    break;
                case 'undo':
                    f.cm.dispatch({changes:{from:initial.length,to:first.length},userEvent:'undo'});
                    await f.settle();
                    screen=initial;
                    break;
                case 'wake':
                    // No peer. A second burst must respect the prior consumption.
                    await f.advance(frozen===undefined ? 199 : 2999);
                    assert.equal(f.puts.length,Number(frozen!==undefined));
                    await f.advance(1);
                    durable=screen;
                    dirty=true;
                    if(screen!==initial)frozen ??= screen;
                    break;
                case 'save':
                    await f.save(first);
                    disk=first;
                    durable=screen;
                    dirty=screen!==disk;
                    if(dirty && frozen===undefined)pins.push(first);
                    frozen ??= screen;
                    break;
            }
            assert.equal(f.text(),screen);
            assert.equal(f.puts.length,Number(frozen!==undefined));
            const state=await f.local.state();
            assert.equal(state.mine ?? state.base.content,durable);
            assert.equal(state.disk ?? state.base.content,disk);
            assert.equal(!!state.dirty,dirty);
            assert.deepEqual(state.pins.map(p=>p.content),pins);
            const put=await f.local.enqueue();
            assert.equal(put?.head.content,frozen);
            if(put)assert.equal(put.expect,1);
        }

        // A process cut discards volatile typing. The oracle only promises
        // protection for already committed text and newly observed disk bytes.
        const closed=await f.close();
        assert.equal(closed.disk,disk);
        if(outside!==undefined){
            disk=outside;
            if(dirty)pins.push(outside);
            else durable=outside;
        }
        let restart={...closed,disk};
        const bindings=[];
        for(let boot=1;boot<=2;boot++){
            const phone=await fixture(t,restart,false,true);
            const row=await phone.local.state();
            bindings.push({boot,stored:storedPath(row),owner:phone.session.itemAt(path)===item});
            assert.equal(row.base.rev,1);
            assert.equal(row.mine ?? row.base.content,durable);
            assert.equal(row.intent?.target,durable===disk ? undefined : durable);
            assert.deepEqual(row.pins.map(p=>p.content),pins);
            assert.equal((await phone.local.enqueue())?.op,f.puts[0]?.op);
            assert.equal(phone.puts.length,0);
            restart=await phone.close();
            assert.equal(restart.disk,disk);
        }
        assert.deepEqual(bindings,[1,2].map(boot=>({boot,stored:path,owner:true})));
    });
}

for(const outside of ['', '\uFEFFoutside 📝\r\n']){
    void test('a compacted undo keeps the exact outside copy through dispatch '+JSON.stringify(outside),async t=>{
        const phone=device();
        t.after(phone.close);
        await phone.unsent(downloaded,row=>{delete row.mine});
        await phone.boot(outside);
        const client=await phone.boot();
        assert.equal(phone.owner(),item);
        assert.equal(phone.disk(),outside);
        await client.syncPass();
        await client.settled();
        const local=await client.item(item), put=await local.enqueue();
        assert.equal(put?.expect,1);
        assert.equal(put?.head.content,downloaded);
        assert.deepEqual(put?.keep.map(h=>h.content),[outside]);
        assert.deepEqual((await local.state()).pins.map(h=>h.content),[outside]);
        assert.equal(phone.disk(),downloaded);
        assert.equal(phone.writes(),1);
        assert.deepEqual(phone.issues,[]);
    });
}

for(const previous of [undefined,null]){
    void test('a legacy recovery intent with unknown source stays unbound '+previous,async t=>{
        const phone=device();
        t.after(phone.close);
        await phone.unsent(downloaded,row=>{
            delete row.mine;
            if(previous===null)row.previousPath=null;
            row.intent={base:row.base,target:downloaded,installed:false,localRecovery:true,
                sample:{value:'different',generation:0,diskGeneration:0}};
        });
        for(let boot=0;boot<2;boot++){
            const client=await phone.boot('unrelated file');
            const local=await client.item(item), row=await local.state();
            assert.equal(row.previousPath,previous);
            assert.equal(storedPath(row),null);
            assert.equal(phone.owner(journal),undefined);
            assert.equal((await local.verify((await local.prepare())!))?.kind,'blocked');
            assert.equal(phone.disk(),'unrelated file');
            assert.equal(phone.writes(),0);
        }
        assert.deepEqual(phone.issues,[]);
    });
}

for(const matches of [true,false]){
    void test('first join still requires matching disk text, matches='+matches,async t=>{
        const f=await fixture(t,undefined,false,true);
        const joining='Joining.md', other='a'.repeat(32);
        const file={path:joining,extension:'md',stat:{mtime:1,size:initial.length}};
        const get=f.vault.getFileByPath;
        Object.assign(f.vault,{getFileByPath:(p:string)=>p===joining ? file : get(p)});
        f.session['joining']=true;
        const head={...f.client['initial'](other,'b'.repeat(32),'note'),rev:1,deleted:false,
            op:'c'.repeat(32),path:joining,content:matches ? initial : 'remote'};
        const inline=()=>assert.fail('unexpected chunk');
        const wire=await f.client.codec.put({head,item:other,inc:head.incarnation,op:head.op,
            epoch:0,expect:0,path:joining,deleted:false,hold:false,keep:[],release:[],chunks:[]},inline);
        const opened=await f.client.codec.openLive({...wire,rev:1,seq:1,at:Date.now()},0,inline);
        const local=await f.client['open'](opened);
        await local.pull(opened);
        const row=await local.state();
        assert.equal(f.session.itemAt(joining),matches ? other : undefined);
        assert.equal(storedPath(row),matches ? joining : null);
        if(matches){
            assert.equal(row.intent,undefined);
            assert.equal(row.previousPath,undefined);
        }else{
            assert.equal((await local.verify((await local.prepare())!))?.kind,'blocked');
        }
        assert.equal(new TextDecoder().decode(await f.vault.adapter.readBinary()),initial);
    });
}
