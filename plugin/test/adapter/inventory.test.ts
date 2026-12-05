import assert from 'node:assert/strict';
import {test} from 'node:test';
import {fileURLToPath} from 'node:url';
import {createJiti} from 'jiti';
import type {TFile} from 'obsidian';

const stub=fileURLToPath(new URL('../leave-obsidian.cjs',import.meta.url));
const jiti=createJiti(import.meta.url,{alias:{obsidian:stub},tryNative:false});
const {discoverVaultFiles,VaultInventory,vaultPathIncluded}=jiti('../../src/adapter/inventory.ts') as typeof import('../../src/adapter/inventory');
const {VaultSession}=jiti('../../src/session.ts') as typeof import('../../src/session');
const {OpenBudget}=jiti('../../src/engine/client/seal.ts') as typeof import('../../src/engine/client/seal');

type Children={files:string[];folders:string[]};
type RigOptions={
    missing?:readonly string[];
    aliases?:ReadonlyMap<string,string>;
    shared?:readonly string[];
    onList?:(directory:string)=>Promise<void>|void;
    fail?:Set<string>;
    folderGone?:Set<string>;
};
function rig(nodes:Record<string,Children>,options:RigOptions={}){
    const calls:string[]=[],missing=new Set(options.missing??[]),aliases=options.aliases??new Map<string,string>(),
        shared=options.shared??[],folders=new Set(Object.keys(nodes)),fail=options.fail??new Set<string>();
    const sharedFile={path:shared[0]??''} as TFile;
    const adapter={list:async(dir:string)=>{
        calls.push(dir);
        await options.onList?.(dir);
        if(fail.has(dir))throw Object.assign(Error('missing '+dir),{code:'ENOENT'});
        return nodes[dir]??{files:[],folders:[]};
    }};
    const getFileByPath=(path:string):TFile|null=>{
        if(missing.has(path))return null;
        const alias=aliases.get(path);
        if(alias!==undefined)return {path:alias} as TFile;
        if(shared.includes(path))return sharedFile;
        return {path,extension:path.split('.').pop()??''} as TFile;
    };
    const getFolderByPath=(path:string)=>options.folderGone?.has(path)?null:{path};
    return {vault:{adapter,getFileByPath,getFolderByPath},calls,fail};
}

test('discovery walks folders, prunes hidden/config before descent, and admits only loaded TFiles',async()=>{
    const {vault,calls}=rig({
        '/':{files:['Root.md','Missing.md','Alias.md'],folders:['Nested','.obsidian','.hidden']},
        Nested:{files:['Nested/Already there.md'],folders:['Nested/loop']},
        'Nested/loop':{files:['Nested/loop/deep.md','Nested/loop/loop.md'],folders:['Nested/loop']},
        '.obsidian':{files:['.obsidian/config.json'],folders:[]},
        '.hidden':{files:['.hidden/hidden.md'],folders:[]},
    },{missing:['Missing.md'],aliases:new Map([['Alias.md','alias.md']])});
    const files=await discoverVaultFiles(vault,path=>vaultPathIncluded('.obsidian',path));
    assert.deepEqual(files.map(file=>file.path),['Root.md','Nested/Already there.md','Nested/loop/deep.md','Nested/loop/loop.md']);
    assert.deepEqual(calls,['/','Nested','Nested/loop']);
});

test('discovery drops duplicate aliases and paths the index returns as the same file',async()=>{
    const {vault}=rig({
        '/':{files:['One.md','One.md','/One.md','Shared.md','Other.md'],folders:[]},
    },{shared:['Shared.md','Other.md']});
    const files=await discoverVaultFiles(vault,()=>true);
    assert.deepEqual(files.map(file=>file.path),['One.md','Shared.md']);
});

test('the inventory caches discovery for localWaiting and applies vault-event updates',async()=>{
    const {vault,calls}=rig({
        '/':{files:['Root.md','What?.md'],folders:['Nested','.obsidian']},
        Nested:{files:['Nested/Moved.md'],folders:[]},
    });
    const inventory=new VaultInventory(vault,path=>vaultPathIncluded('.obsidian',path));
    await inventory.refresh();
    const session=Object.assign(Object.create(VaultSession.prototype),{
        app:{vault:{configDir:'.obsidian'}},inventory,paths:new Map(),byItem:new Map(),byDisk:new Map(),
        budget:new OpenBudget(1024),
    });
    const before=calls.length;
    assert.deepEqual(session.localWaiting().map((row:{name:string})=>row.name),['What?.md']);
    assert.deepEqual(session.localWaiting().map((row:{name:string})=>row.name),['What?.md']);
    assert.equal(calls.length,before,'localWaiting must read the cache, not adapter.list()');

    inventory.add({path:'Late?.md',extension:'md',stat:{size:1}} as TFile);
    assert.deepEqual(session.localWaiting().map((row:{name:string})=>row.name),['What?.md','Late?.md']);
    inventory.remove('Late?.md');
    assert.deepEqual(session.localWaiting().map((row:{name:string})=>row.name),['What?.md']);

    inventory.renameTree('Nested','Renamed');
    assert.deepEqual(inventory.files().map(file=>file.path),['Root.md','What?.md','Renamed/Moved.md']);
    assert.deepEqual(session.localWaiting().map((row:{name:string})=>row.name),['What?.md']);
});

test('a populated folder that appears without child events enrolls after its subtree refresh',async()=>{
    const nodes:Record<string,Children>={'/':{files:['Root.md'],folders:[]}};
    const {vault}=rig(nodes);
    const inventory=new VaultInventory(vault,()=>true);
    await inventory.refresh();
    const enrolled:string[]=[];
    const session=Object.assign(Object.create(VaultSession.prototype),{
        inventory,app:{vault:{configDir:'.obsidian'}},enroll:async(file:TFile)=>enrolled.push(file.path),
    });
    nodes['/']!.folders.push('Later');
    nodes.Later={files:['Later/A.md','Later/B.md'],folders:[]};
    await session['refreshFolder']('Later');
    assert.deepEqual(enrolled,['Later/A.md','Later/B.md']);
});

test('overlapping refreshes serialize and keep events observed during a walk',async()=>{
    let inventory:InstanceType<typeof VaultInventory>|undefined;
    const {vault}=rig({
        '/':{files:['Root.md'],folders:['Nested']},
        Nested:{files:['Nested/One.md'],folders:[]},
    },{onList:async directory=>{
        if(directory==='/'&&inventory)inventory.add({path:'During.md',extension:'md'} as TFile);
    }});
    inventory=new VaultInventory(vault,()=>true);
    await Promise.all([inventory.refresh('/'),inventory.refresh('Nested')]);
    assert.deepEqual(inventory.files().map(file=>file.path),['Root.md','During.md','Nested/One.md']);
});

test('a failed walk rejects without discarding events observed during it',async()=>{
    const options:RigOptions={fail:new Set<string>()};
    const {vault}=rig({'/':{files:['Root.md'],folders:[]}},options);
    const inventory=new VaultInventory(vault,()=>true);
    await inventory.refresh();
    options.onList=directory=>{if(directory==='/')inventory.add({path:'During.md',extension:'md'} as TFile)};
    options.fail!.add('/');
    await assert.rejects(inventory.refresh('/'),/missing/);
    assert.deepEqual(inventory.files().map(file=>file.path),['Root.md','During.md']);
});

test('a folder removed during its refresh is pruned without failing the session',async()=>{
    const options:RigOptions={folderGone:new Set<string>()};
    const {vault}=rig({
        '/':{files:['Root.md'],folders:['Nested']},
        Nested:{files:['Nested/One.md'],folders:[]},
    },options);
    const inventory=new VaultInventory(vault,()=>true);
    await inventory.refresh();
    options.onList=directory=>{if(directory==='Nested')options.folderGone!.add('Nested')};
    await inventory.refresh('Nested');
    assert.deepEqual(inventory.files().map(file=>file.path),['Root.md']);
});
