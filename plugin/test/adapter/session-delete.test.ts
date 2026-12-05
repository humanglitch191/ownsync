import assert from 'node:assert/strict';
import {test} from 'node:test';
import {fileURLToPath} from 'node:url';
import {createJiti} from 'jiti';
import type {TFile} from 'obsidian';

const stub=fileURLToPath(new URL('../leave-obsidian.cjs',import.meta.url));
const jiti=createJiti(import.meta.url,{alias:{obsidian:stub},tryNative:false});
const {VaultSession}=jiti('../../src/session.ts') as typeof import('../../src/session.ts');
const {OpenBudget}=jiti('../../src/engine/client/seal.ts') as typeof import('../../src/engine/client/seal.ts');

function fixture(outcome:'trashed'|'refused'|'error'='trashed'){
    const path='Plan.md', file={path,extension:'md'} as TFile;
    const loc={path,item:'note',inc:'inc',kind:'note',disk:'exact text\r\n',generation:1,diskGeneration:0};
    let disk=loc.disk, present=true, renameDuringRead=false;
    const files=[file], calls:TFile[]=[];
    const session:InstanceType<typeof VaultSession>=Object.assign(Object.create(VaultSession.prototype),{
        paths:new Map([[path,loc]]),byItem:new Map([[loc.item,path]]),byDisk:new Map(),budget:new OpenBudget(1024),
        inventory:{files:()=>files},
        app:{
            vault:{
                configDir:'.obsidian',
                getFileByPath:(requested:string)=>requested===file.path?file:null,
                adapter:{stat:async()=>present?{type:'file',size:disk.length}:null},
            },
            workspace:{getLeavesOfType:()=>[],rootSplit:{doc:{querySelectorAll:()=>[]}},iterateAllLeaves:()=>{}},
            fileManager:{trashFile:async(current:TFile)=>{
                calls.push(current);
                if(outcome==='error')throw Error('Trash unavailable');
                if(outcome==='refused')return false;
                present=false;
                file.path='.trash/'+path;
                return true;
            }},
        },
        files:{read:async()=>{
            if(renameDuringRead)file.path='Moved.md';
            return new TextEncoder().encode(disk);
        }},
        client:{serialize:()=>assert.fail('A trash artifact reached enrollment')},
    });
    const apply=()=>session['write'](loc,{
        base:{vault:'vault',item:loc.item,incarnation:loc.inc,kind:loc.kind,version:1,epoch:0,rev:2,op:'delete',
            path:null,deleted:true,deletedFrom:1,content:null,last:{}},
        sample:{value:'exact text\r\n',generation:1,diskGeneration:0},target:'',installed:false,
    });
    return {session,loc,file,calls,apply,edit:()=>{disk='exact text\n'},rename:()=>{renameDuringRead=true}};
}

test('an incoming delete uses FileManager, and the resulting vault trash entry cannot enroll',async()=>{
    const h=fixture();
    assert.deepEqual(await h.apply(),{kind:'installed'});
    assert.deepEqual(h.calls,[h.file]);
    assert.equal(h.loc.path,null);
    assert.equal(h.file.path,'.trash/Plan.md');
    await h.session['enroll'](h.file);
    assert.deepEqual(h.session.localWaiting(),[]);
});

test('an incoming delete leaves changed bytes and a renamed source alone',async()=>{
    for(const change of ['edit','rename'] as const){
        const h=fixture();
        h[change]();
        assert.deepEqual(await h.apply(),{kind:'changed'});
        assert.deepEqual(h.calls,[]);
    }
});

test('an incoming delete remains unfinished when FileManager refuses or throws',async()=>{
    for(const [outcome,reason] of [['refused','Delete incomplete'],['error','Error: Trash unavailable']] as const){
        const h=fixture(outcome);
        assert.deepEqual(await h.apply(),{kind:'unfinished',reopen:true,reason});
        assert.deepEqual(h.calls,[h.file]);
        assert.equal(h.loc.path,'Plan.md');
    }
});
