import {FileSystemAdapter,Platform,type App,type DataAdapter,type TFile} from 'obsidian';
import type {Adapter,Header,Projection,Sample} from '../engine/item.ts';
import {hasOpenNote} from './editor.ts';

export type Install = {kind:'installed'|'changed'} | {kind:'blocked';reason:string}
    | {kind:'unfinished'|'no-room';reason:string;reopen:true;emptied?:true};
const equal=(a:Uint8Array,b:Uint8Array)=>a.length===b.length&&a.every((v,i)=>v===b[i]);
const blocked=(reason:string):Install=>({kind:'blocked',reason});

export function failed(error:unknown,writing:boolean):Install {
    if((error as NodeJS.ErrnoException|null)?.code==='ENOSPC')
        return {kind:'no-room',reopen:true,reason:'no room for this file on this device'};
    return writing?{kind:'unfinished',reopen:true,reason:String(error)}:blocked(String(error));
}
// Android can resolve a write and leave the file empty (about 1 call in 100); a rewrite
// then succeeds. Retry only that empty result of our own write: other bytes may be an edit.
// When every attempt reads back empty, `emptied` tells the core that this operation's own
// write left the file empty. Desktop never retries and never reports it.
const ATTEMPTS=3;
const emptied=(read:number,wrote:number)=>read===0&&wrote>0;
const leftEmpty=(reason:string):Install=>({kind:'unfinished',reopen:true,reason,emptied:true});
const usable=(ino:bigint)=>ino!==BigInt(0)&&BigInt.asIntN(64,ino)!==BigInt(-1);

function desktopFile(adapter:FileSystemAdapter,path:string){
    if(!Platform.isDesktopApp)throw Error('Desktop file access unavailable');
    const fs=window.require('node:fs') as typeof import('node:fs');
    const nodePath=window.require('node:path') as typeof import('node:path');
    const parts=path.split('/');
    let full=adapter.getBasePath();
    for(const [i,part] of parts.entries()){
        if(!part||part==='.'||part==='..'||/[\\:\0]/.test(part))throw Error('Invalid vault path');
        full=nodePath.join(full,part);
        const stat=fs.lstatSync(full,{bigint:true});
        if(i===parts.length-1&&stat.isFile())return {fs,full,stat,adapter};
        if(!stat.isDirectory())throw Error('Link or special file');
    }
    throw Error('Expected regular file');
}
async function regular(adapter:DataAdapter,path:string){
    // Mobile stat can follow a link planted over USB.
    return adapter instanceof FileSystemAdapter?!!desktopFile(adapter,path):(await adapter.stat(path))?.type==='file';
}
const decode=(data:ArrayBuffer|Uint8Array)=>new TextDecoder('utf-8',{fatal:true,ignoreBOM:true}).decode(data);

// Native chunked writes can unlink their target on error. Marks live only in this vault session.
const phoneWrites=new WeakMap<DataAdapter,Map<string,{writing:boolean}>>();

export async function inspectPath(adapter:DataAdapter,path:string):Promise<'present'|'missing'|'writing'|'missing-after-write'>{
    const marks=phoneWrites.get(adapter),mark=marks?.get(path);
    if(mark?.writing)return 'writing';
    const stat=await adapter.stat(path);
    if(phoneWrites.get(adapter)?.get(path)!==mark)return inspectPath(adapter,path);
    if(!stat)return mark?'missing-after-write':'missing';
    marks?.delete(path);
    return 'present';
}

async function stillEmpty(a:DataAdapter,file:TFile,path:string){
    const before=await a.stat(path);
    if(file.path!==path||before?.type!=='file'||before.size!==0||phoneWrites.get(a)?.get(path)?.writing)return false;
    const bytes=await a.readBinary(path),after=await a.stat(path);
    return file.path===path&&!bytes.byteLength&&after?.type==='file'&&after.size===0&&after.mtime===before.mtime;
}

export class Files {
    constructor(private app:App){}
    async read(path:string){
        if(!await regular(this.app.vault.adapter,path))throw Error('Unverified file');
        return new Uint8Array(await this.app.vault.adapter.readBinary(path));
    }
    async note(file:TFile,expected:string,incoming:string):Promise<Install>{
        const path=file.path,{vault}=this.app,a=vault.adapter,changed=Error('Sample changed'),already=Error('Already installed');
        const phone=!(a instanceof FileSystemAdapter);
        let writing=false,retrying=false;
        try{
            if(hasOpenNote(this.app,path)||!await regular(a,path))return blocked('Open or unverified note');
            for(let attempt=1;;attempt++){
                let wrote=false;
                // A rewrite takes the same guarded path: Obsidian's file queue and cache stay in
                // step, and the open-note and disk checks run again just before the write.
                await vault.process(file,actual=>{
                    if(file.path!==path||hasOpenNote(this.app,path))throw changed;
                    if(a instanceof FileSystemAdapter){
                        const {fs,full}=desktopFile(a,path);
                        const disk=decode(fs.readFileSync(full));
                        if(disk===incoming)throw already;
                        if(disk!==actual)throw changed;
                    }
                    if(actual===incoming)throw already;
                    if(actual!==expected)throw changed;
                    writing=wrote=true;
                    return incoming;
                }).catch(e=>{if(e!==already)throw e});
                if(file.path!==path||!await regular(a,path))throw Error('Verification path changed');
                const back=await a.readBinary(path);
                if(decode(back)===incoming)return {kind:'installed'};
                if(!writing)throw changed;
                if(!phone||!wrote||!emptied(back.byteLength,incoming.length))throw Error('Published note differs on read-back');
                if(attempt>=ATTEMPTS)return leftEmpty('Published note read back empty');
                // The rewrite's emptiness check runs inside Obsidian's serialized process callback.
                // A save landing between our write and the read-back above cannot be told apart.
                expected=''; // Only the empty file our own write left may be replaced.
                retrying=true;
            }
        }catch(e){
            // A rewrite refused by its guard still leaves our failed write on disk.
            return e===changed&&!retrying?{kind:'changed'}:failed(e,writing);
        }
    }
    async attachment(file:TFile,expected:Uint8Array,incoming:Uint8Array):Promise<Install>{
        const path=file.path,a=this.app.vault.adapter;
        let writing=false,rewrite:(()=>Promise<void>)|undefined;
        try{
            const desktop=a instanceof FileSystemAdapter?desktopFile(a,path):undefined;
            if(desktop&&!(Platform.isWin&&!usable(desktop.stat.ino))){
                const {fs,full,stat}=desktop;
                const flags=fs.constants.O_RDWR|(fs.constants.O_NOFOLLOW??0)|(fs.constants.O_NONBLOCK??0);
                const fd=await fs.promises.open(full,flags);
                try{
                    const opened=await fd.stat({bigint:true});
                    if(!usable(stat.ino)||!usable(opened.ino))return blocked('This drive does not supply a usable file number');
                    if(!opened.isFile()||opened.ino!==stat.ino||opened.dev!==stat.dev)return blocked('File identity changed');
                    const actual=await fd.readFile();
                    if(file.path!==path)return {kind:'changed'};
                    if(equal(actual,incoming)){
                        const current=desktopFile(desktop.adapter,path).stat;
                        return {kind:current.dev===opened.dev&&current.ino===opened.ino?'installed':'changed'};
                    }
                    if(!equal(actual,expected))return {kind:'changed'};
                    writing=true;
                    let offset=0;
                    while(offset<incoming.length){
                        const {bytesWritten}=await fd.write(incoming,offset,incoming.length-offset,offset);
                        if(!bytesWritten)throw Error('Short write');
                        offset+=bytesWritten;
                    }
                    await fd.truncate(incoming.length);
                    await fd.sync();
                }finally{await fd.close()}
            }else{
                if((await a.stat(path))?.type!=='file')return blocked('Unverified attachment');
                const prior=phoneWrites.get(a)?.get(path);
                if(prior?.writing)return blocked('Attachment write in progress');
                const actual=new Uint8Array(await a.readBinary(path));
                let marks=phoneWrites.get(a);
                if(file.path!==path||marks?.get(path)!==prior)return {kind:'changed'};
                marks?.delete(path); // A complete read observed the file present again.
                if(equal(actual,incoming))return {kind:'installed'};
                if(!equal(actual,expected))return {kind:'changed'};
                const bytes=incoming.buffer instanceof ArrayBuffer&&incoming.byteOffset===0&&incoming.byteLength===incoming.buffer.byteLength
                    ?incoming.buffer:Uint8Array.from(incoming).buffer;
                const put=async()=>{
                    if(desktop)desktopFile(desktop.adapter,path);
                    if(!desktop&&bytes.byteLength>=5*1024*1024){
                        if(!marks)phoneWrites.set(a,marks=new Map<string,{writing:boolean}>());
                        const mark={writing:true};
                        marks.set(path,mark);
                        writing=true;
                        try{await a.writeBinary(path,bytes)}
                        catch(e){
                            mark.writing=false;
                            // Retain uncertain absence on a stat error. The host can inspect again.
                            await inspectPath(a,path).catch(()=>{});
                            throw e;
                        }
                        marks.delete(path);
                    }else{
                        writing=true;
                        await a.writeBinary(path,bytes);
                    }
                };
                await put();
                if(!desktop)rewrite=put;
            }
            for(let attempt=1;;attempt++){
                if(file.path!==path||!await regular(a,path))throw Error('Verification path changed');
                const back=new Uint8Array(await a.readBinary(path));
                if(equal(back,incoming))return {kind:'installed'};
                if(!rewrite||!emptied(back.length,incoming.length))throw Error('Published bytes differ on read-back');
                if(attempt>=ATTEMPTS)return leftEmpty('Published bytes read back empty');
                // The read above can be stale by now. Rewrite only a file that is still empty and ours.
                // The last stat is the last await before writeBinary; the adapter has no conditional
                // write, so a save landing between that stat and the native write remains possible.
                if(!await stillEmpty(a,file,path))throw Error('Attachment changed after an empty read-back');
                await rewrite();
            }
        }catch(e){return failed(e,writing)}
    }
}

export class ProjectionPort<B extends Header,C> implements Adapter<B,C>{
    private work?:{q:Projection<B,C>;result?:Install;done?:Promise<Install>};
    constructor(readonly sample:()=>Sample<C>, readonly alternatePath:Adapter<B,C>['alternatePath'],
        private write:(q:Projection<B,C>)=>Promise<Install>,
        private equal:(a:C,b:C)=>boolean=Object.is, readonly empty?:C){}
    private matches(q:Projection<B,C>){
        const old=this.work?.q;
        return !!old&&old.base.op===q.base.op&&old.base.path===q.base.path&&old.sample.generation===q.sample.generation&&
            old.base.item===q.base.item&&old.base.incarnation===q.base.incarnation&&old.base.rev===q.base.rev&&
            old.base.deleted===q.base.deleted&&old.sample.diskGeneration===q.sample.diskGeneration&&
            this.equal(old.sample.value,q.sample.value)&&this.equal(old.target,q.target);
    }
    prepare(q:Projection<B,C>){if(!this.work)this.work={q}}
    async verify(q:Projection<B,C>){
        while(this.work&&!this.matches(q)){const prior=this.work;await prior.done;if(this.work===prior)this.work=undefined}
        this.prepare(q);
        const w=this.work!;
        return w.done??=Promise.resolve().then(()=>{
            const s=this.sample();
            if(s.generation!==q.sample.generation||s.diskGeneration!==q.sample.diskGeneration||!this.equal(s.value,q.sample.value))
                return {kind:'changed'} as const;
            return this.write(q);
        }).catch(e=>blocked(String(e))).then(result=>w.result=result);
    }
    install(q:Projection<B,C>){
        if(!this.matches(q)||!this.work?.result)return 'blocked';
        const result=this.work.result;this.work=undefined;
        return result.kind==='unfinished'||result.kind==='no-room'?'blocked':result.kind;
    }
}
