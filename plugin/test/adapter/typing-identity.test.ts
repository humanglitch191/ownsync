import 'fake-indexeddb/auto';
import '../sim.ts';
import assert from 'node:assert/strict';
import {test} from 'node:test';
import {fileURLToPath} from 'node:url';
import {createJiti} from 'jiti';
import type {App} from 'obsidian';
import type {EditorView,ViewUpdate} from '@codemirror/view';
import type {TransactionSpec} from '@codemirror/state';
import type {VaultKeys} from '../../src/keys';
import type {ClientDatabase} from '../../src/engine/client/database';

const stub=fileURLToPath(new URL('../leave-obsidian.cjs',import.meta.url));
// Keep the CommonJS test host from replacing ESM CodeMirror annotations in other tests.
const jiti=createJiti(import.meta.url,{alias:{obsidian:stub},tryNative:false,moduleCache:false});
const {StateField,EditorState,Transaction}=jiti('@codemirror/state') as typeof import('@codemirror/state');
const {ViewUpdate:Update}=jiti('@codemirror/view') as typeof import('@codemirror/view');
const editorInfoField=StateField.define<unknown>({create:()=>null,update:v=>v});
Object.assign(jiti(stub),{editorInfoField});
const {VaultSession}=jiti('../../src/session.ts') as typeof import('../../src/session');
const {TypingStore}=jiti('../../src/adapter/typingCopy.ts') as typeof import('../../src/adapter/typingCopy');
const {OpenBudget}=jiti('../../src/engine/client/seal.ts') as typeof import('../../src/engine/client/seal');

function fixture(source='Shared line',target='Before rename'){
    const a={path:'Roundtrip.md',disk:source},b={path:'Rename.md',disk:target};
    const app={vault:{getFileByPath:(p:string)=>[a,b].find(f=>f.path===p)}} as unknown as App;
    const name=crypto.randomUUID(),store=()=>new TypingStore(name,indexedDB,e=>assert.fail(e.message));
    const typing=store(),keys={vaultId:new Uint8Array(16),epoch:0,keyFor:()=>new Uint8Array(32),state:{}} as unknown as VaultKeys;
    const session=new VaultSession(app,'',keys,{} as ClientDatabase,typing,'device',new OpenBudget(100000),{
        problem:(_,e)=>assert.fail(String(e)),status(){},notice:async()=>{},durability(){},deviceName:()=>'device'});
    const dirty:string[]=[];
    Object.assign(session.client,{dirty:(item:string)=>dirty.push(item)});
    for(const [item,file] of [['a',a],['b',b]] as const)
        session['move']({item,inc:item,kind:'note',path:null,disk:file.disk,generation:0,diskGeneration:0},file.path);

    // Obsidian exposes the current file through a getter, even on the old CM state.
    function editor(file:typeof a|null=a,doc=file?.disk??''){
        const info={app,get file(){return file}};
        const state=(doc:string)=>EditorState.create({doc,extensions:editorInfoField.init(()=>info)});
        const shell={state:state(doc)},view=shell as unknown as EditorView;
        const plugin=session.extension as unknown as {create(view:EditorView):{update(u:ViewUpdate):void;destroy():void}};
        let instance=plugin.create(view);
        function dispatch(...specs:TransactionSpec[]){
            let next=shell.state;
            const transactions=specs.map(spec=>{const tr=next.update(spec);next=tr.state;return tr});
            const update=(Update as unknown as {create(v:EditorView,s:typeof next,t:typeof transactions):ViewUpdate}).create(view,next,transactions);
            shell.state=next;
            instance.update(update);
        }
        return {dispatch,select:(next:typeof file)=>{file=next},
            reset:(doc:string)=>{instance.destroy();shell.state=state(doc);instance=plugin.create(view)},
            type:(insert:string)=>dispatch({changes:{from:shell.state.doc.length,insert},userEvent:'input.type'}),
            replace:(insert:string)=>({changes:{from:0,to:shell.state.doc.length,insert}})};
    }
    async function restart(){
        await session.drainWrites();
        await typing.close();
        const reopened=store();
        try{return (await reopened.savedCopies()).sort((x,y)=>x.text.localeCompare(y.text))}
        finally{await reopened.close()}
    }
    return {a,b,editor,session,dirty,restart};
}

test('file changes before the host replaces the document, then a crash',async()=>{
    const {editor,b,restart}=fixture(),tab=editor();
    tab.type(' from Android');
    tab.select(b);
    tab.dispatch({selection:{anchor:0}});
    assert.deepEqual(await restart(),[{item:'a',text:'Shared line from Android'}]);
});

test('a load and the first edit can share an update, followed by a rename and a switch',async()=>{
    const {a,b,editor,session,restart}=fixture(),tab=editor();
    tab.select(b);
    tab.dispatch(tab.replace(b.disk),{changes:{from:b.disk.length,insert:' edited'},userEvent:'input.type'});
    b.path='Renamed.md';
    tab.type('!');
    session['move'](session['paths'].get('Rename.md')!,b.path);
    tab.select(a);
    tab.dispatch({selection:{anchor:0}});
    tab.reset(a.disk);
    assert.deepEqual(await restart(),[{item:'b',text:'Before rename edited!'}]);
});

for(const history of [undefined,false])
test('a host load before the file getter changes cannot replace the previous draft, addToHistory='+history,async()=>{
    const {b,editor,restart}=fixture(),tab=editor();
    tab.type(' local');
    tab.dispatch({...tab.replace(b.disk),annotations:history===undefined?[]:Transaction.addToHistory.of(history)});
    tab.select(b);
    tab.type(' edited');
    assert.deepEqual(await restart(),[{item:'b',text:'Before rename edited'},{item:'a',text:'Shared line local'}]);
});

test('late attachment and split tabs retain independent edits including deliberate replacements',async()=>{
    const {editor,a,restart}=fixture();
    editor(a,'already dirty');
    const second=editor();
    second.dispatch({...second.replace('replacement'),userEvent:'input.paste'});
    assert.deepEqual(await restart(),[{item:undefined,text:'already dirty'},{item:'a',text:'replacement'}]);
});

test('a remote update on a newly loaded file is not local typing',async()=>{
    const {b,editor,restart,dirty}=fixture(),tab=editor();
    tab.select(b);
    tab.dispatch(tab.replace(b.disk));
    tab.dispatch({changes:{from:0,insert:'remote '},annotations:Transaction.remote.of(true)});
    assert.deepEqual(await restart(),[]);
    assert.deepEqual(dirty,[]);
});

test('Android switches the file getter, sends a remote effect, then destroys and creates the plugin',async()=>{
    const {editor,b,restart}=fixture(),tab=editor();
    tab.type(' from desktop and Android');
    tab.select(b);
    tab.dispatch({});
    tab.dispatch({annotations:[Transaction.remote.of(true),Transaction.addToHistory.of(false)]});
    tab.reset(b.disk);
    tab.dispatch({changes:{from:b.disk.length,insert:' edited'},userEvent:'input.type.compose.start'});
    assert.deepEqual(await restart(),[{item:'b',text:'Before rename edited'},{item:'a',text:'Shared line from desktop and Android'}]);
});

test('a final composition event on the outgoing document stays with its owner',async()=>{
    const {editor,b,restart}=fixture(),tab=editor();
    tab.select(b);
    tab.type('!');
    tab.reset(b.disk);
    assert.deepEqual(await restart(),[{item:'a',text:'Shared line!'}]);
});

test('edits during startup survive when the destination path becomes available',async()=>{
    const {editor,b,session,restart}=fixture(),tab=editor();
    const destination=session['paths'].get(b.path)!;
    session['move'](destination,null);
    tab.select(b);
    tab.dispatch({});
    tab.reset(b.disk);
    tab.type(' early');
    session['move'](destination,b.path);
    tab.dispatch({});
    assert.deepEqual(await restart(),[{item:'b',text:'Before rename early'}]);
});

test('the editor can load and accept typing before the file getter catches up',async()=>{
    const {editor,b,restart}=fixture(),tab=editor();
    tab.type('!');
    tab.reset(b.disk);
    tab.type(' early');
    tab.select(b);
    tab.dispatch({});
    assert.deepEqual(await restart(),[{item:'b',text:'Before rename early'},{item:'a',text:'Shared line!'}]);
});

test('a remote edit is rebased before the next local edit on the same file',async()=>{
    const {editor,restart,dirty}=fixture(),tab=editor();
    tab.type('!');
    tab.dispatch({changes:{from:0,insert:'remote '},annotations:[Transaction.remote.of(true),Transaction.addToHistory.of(false)]});
    tab.type('?');
    assert.deepEqual(await restart(),[{item:'a',text:'remote Shared line!?'}]);
    assert.deepEqual(dirty,['a','a']);
});

test('unlabelled partial edits and the first keystroke in an empty note are preserved',async()=>{
    const {editor,restart}=fixture(''),tab=editor();
    tab.type('first');
    tab.dispatch({changes:{from:5,insert:'!'},annotations:Transaction.addToHistory.of(false)});
    assert.deepEqual(await restart(),[{item:'a',text:'first!'}]);
});

for(const delayed of [false,true])
test('unmatched first attachment is copy-only even after restart, delayed='+delayed,async()=>{
    const {editor,a,b,session,dirty}=fixture();
    const destination=session['paths'].get(b.path)!;
    if(delayed)session['move'](destination,null);
    const tab=editor(b,a.disk);
    if(delayed){session['move'](destination,b.path);tab.dispatch({})}
    await session.drainWrites();
    await session['typing'].close();
    Object.assign(session,{review:async()=>({screen:{value:b.disk},state:{base:{content:b.disk,op:'v'}}})});
    Object.assign(session.client,{replace:()=>assert.fail('must never write to the destination')});
    const offers=await session.typingOffers();
    assert.equal(offers.length,1);
    assert.equal(offers[0]!.offer.item,undefined);
    assert.equal(offers[0]!.offer.damaged?.text,a.disk);
    assert.equal(await session.restoreTyping(offers[0]!),false);
    assert.deepEqual(dirty,[]);
    await session['typing'].close();
});

test('matching disk text does not transfer an outgoing keystroke to the next note',async()=>{
    const {editor,b,dirty,restart}=fixture('Shared line','Shared line'),tab=editor();
    tab.select(b);
    tab.dispatch({});
    tab.type('!');
    tab.reset(b.disk);
    assert.deepEqual(dirty,[]);
    tab.type('?');
    assert.deepEqual(await restart(),[{item:'a',text:'Shared line!'},{item:'b',text:'Shared line?'}]);
});

for(const text of ['','identical'])
test('reset with identical disks rebinds to the destination, length '+text.length,async()=>{
    const {editor,b,restart,dirty}=fixture(text,text),tab=editor();
    tab.select(b);
    tab.reset(b.disk);
    tab.type('!');
    assert.deepEqual(dirty,['b']);
    assert.deepEqual(await restart(),[{item:'b',text:text+'!'}]);
});

for(const [from,to] of [['','loaded'],['old','']] as const)
test('unannotated load before the getter switches, empty '+(from?'destination':'source'),async()=>{
    const {editor,b,restart,dirty}=fixture(from,to),tab=editor();
    tab.dispatch(tab.replace(b.disk));
    tab.select(b);
    tab.dispatch({});
    tab.type('!');
    assert.deepEqual(dirty,['b']);
    assert.deepEqual(await restart(),[{item:'b',text:to+'!'}]);
});

test('the first file getter can arrive after the document at startup',async()=>{
    const {editor,b,restart,dirty}=fixture(),tab=editor(null,b.disk);
    tab.select(b);
    tab.dispatch({});
    tab.type('!');
    assert.deepEqual(dirty,['b']);
    assert.deepEqual(await restart(),[{item:'b',text:b.disk+'!'}]);
});
