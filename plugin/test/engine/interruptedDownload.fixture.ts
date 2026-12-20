import 'fake-indexeddb/auto';
import '../sim.ts';
import assert from 'node:assert/strict';
import {fileURLToPath} from 'node:url';
import {createJiti} from 'jiti';
import type {App,FileStats} from 'obsidian';
import type {VaultKeys} from '../../src/keys';
import type {TypingStore} from '../../src/adapter/typingCopy';
import type {Opened,Value} from '../../src/engine/client/seal';
import type {State} from '../../src/engine/item.ts';

const stub=fileURLToPath(new URL('../leave-obsidian.cjs',import.meta.url));
const jiti=createJiti(import.meta.url,{alias:{obsidian:stub},tryNative:false});
Object.assign(jiti(stub),{MarkdownView:class {},FileSystemAdapter:class {}});
const {VaultSession}=jiti('../../src/session.ts') as typeof import('../../src/session');
const {OpenBudget}=jiti('../../src/engine/client/seal.ts') as typeof import('../../src/engine/client/seal');
const {ClientDatabase}=jiti('../../src/engine/client/database.ts') as typeof import('../../src/engine/client/database');

export const item='1'.repeat(32),inc='2'.repeat(32),path='Journal.md';
export const downloaded='First download',edited=downloaded+'\nEdited outside Obsidian\n';

export function device(){
    const name=crypto.randomUUID();
    const keys={vaultId:new Uint8Array(16),epoch:0,keyFor:()=>new Uint8Array(32),state:{}} as unknown as VaultKeys;
    type File={path:string;name:string;basename:string;extension:string;text:string;stat:FileStats};
    const encoder=new TextEncoder();
    let timestamp=Date.now();
    function makeFile(text:string):File{
        const time=++timestamp;
        return {path,name:path,basename:'Journal',extension:'md',text,stat:{ctime:time,mtime:time,size:encoder.encode(text).byteLength}};
    }
    function updateFile(f:File,text:string){
        f.text=text;
        f.stat={...f.stat,mtime:++timestamp,size:encoder.encode(text).byteLength};
    }
    let file:File|undefined,db:InstanceType<typeof ClientDatabase>,sends=0,writes=0;
    let session:InstanceType<typeof VaultSession>;
    const issues:unknown[]=[];
    const vault={configDir:'.obsidian',getFileByPath:(p:string)=>p===path?file:null,
        adapter:{exists:async(p:string)=>p===path&&!!file,stat:async(p:string)=>p===path&&file?{type:'file',...file.stat}:null,
            readBinary:async()=>encoder.encode(file!.text).buffer},
        create:async(p:string,text:string)=>{
            assert.equal(p,path);assert.equal(file,undefined);
            return file=makeFile(text);
        },
        process:async(f:File,change:(text:string)=>string)=>{updateFile(f,change(f.text));writes++}};
    const app={vault,workspace:{rootSplit:{doc:{querySelectorAll:()=>[]}},iterateAllLeaves(){},getLeavesOfType:()=>[]}} as unknown as App;
    async function boot(outside?:string|null){
        await db?.close();
        if(outside===null)file=undefined;
        else if(outside!==undefined)updateFile(file!,outside);
        db=new ClientDatabase(name);
        session=new VaultSession(app,'',keys,db,{} as TypingStore,'phone',new OpenBudget(100000),{
            problem:(_,e)=>issues.push(e),status(){},notice:async()=>{},durability(e){if(e)issues.push(e)},deviceName:()=>'phone'});
        const {client}=session;
        client['status']='synced';
        client.connection.canWrite=()=>true;
        client.connection.send=frame=>{assert.equal(frame.t,'put');sends++;return true};
        await client.openKnown();
        return client;
    }
    async function interrupt(cut:'verify'|'dispatch'){
        const client=await boot();
        const head={...client['initial'](item,inc,'note'),rev:1,op:'3'.repeat(32),deleted:false,path,content:downloaded};
        const local=await client['open'](head);
        await local.pull(head);
        const q=await local.prepare();
        assert.equal((await local.verify(q!))?.kind,'installed');
        if(cut==='dispatch')await local.dispatch();
        assert.equal(file?.text,downloaded);
        assert.equal((await local.state()).intent?.installed,cut==='dispatch');
        // Stop before finish and before the host can report its create event.
        return local;
    }
    async function unsent(mine:string,configure?:(row:State<Opened,Value>)=>void){
        const client=await boot();
        file=makeFile(downloaded);
        const base={...client['initial'](item,inc,'note'),rev:1,op:'3'.repeat(32),deleted:false,path,content:downloaded};
        const row:State<Opened,Value>={base,pins:[],writer:'4'.repeat(32),dirty:true,mine};
        configure?.(row);
        await db.update('item/'+JSON.stringify([base.vault,item,inc]),()=>({put:row,result:undefined}));
    }
    return {boot,interrupt,unsent,owner:(p=path)=>session.itemAt(p),close:()=>db.close(),disk:()=>file?.text,issues,sends:()=>sends,writes:()=>writes};
}
