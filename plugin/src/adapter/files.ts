import {Platform,type App,type DataAdapter,type FileStats,type TFile} from 'obsidian';
import type {Adapter,Header,Projection,Sample} from '../engine/item.ts';
import {hasOpenNote} from './editor.ts';

export type Install = {kind:'installed'|'changed'} | {kind:'blocked';reason:string}
    | {kind:'unfinished'|'no-room';reason:string;reopen:true};
const equal=(a:Uint8Array,b:Uint8Array)=>a.length===b.length&&a.every((v,i)=>v===b[i]);
const blocked=(reason:string):Install=>({kind:'blocked',reason});

export function failed(error:unknown,writing:boolean):Install {
    if((error as {code?:string}|null)?.code==='ENOSPC')
        return {kind:'no-room',reopen:true,reason:'no room for this file on this device'};
    return writing?{kind:'unfinished',reopen:true,reason:String(error)}:blocked(String(error));
}

const changed=Error('File changed during verification');
const sameStat=(a:FileStats,b:FileStats)=>a.size===b.size&&a.ctime===b.ctime&&a.mtime===b.mtime;

// Public stat can follow links. Only ordinary vault folders are supported.
async function regular(adapter:DataAdapter,path:string){
    const parts=path.split('/');
    if(parts.some(part=>!part||part==='.'||part==='..'||/[\\:\0]/.test(part)))throw Error('Invalid vault path');
    let prefix='';
    for(const part of parts.slice(0,-1)){
        prefix=prefix?prefix+'/'+part:part;
        if((await adapter.stat(prefix))?.type!=='folder')throw Error('Unverified folder');
    }
    const stat=await adapter.stat(path);
    if(stat?.type!=='file')throw Error('Unverified file');
    return stat;
}
const decode=(data:Uint8Array)=>new TextDecoder('utf-8',{fatal:true,ignoreBOM:true}).decode(data);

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

export class Files {
    constructor(private app:App){}
    async read(path:string){
        const a=this.app.vault.adapter;
        await regular(a,path);
        return new Uint8Array(await a.readBinary(path));
    }

    // The vault index tracks Obsidian renames and replacements. It cannot lock
    // a pathname against simultaneous writes made outside Obsidian.
    private guard(file:TFile){
        const {vault}=this.app,path=file.path,cached={...file.stat};
        const check=(beforeWrite:boolean)=>{
            if(file.path!==path||vault.getFileByPath(path)!==file||
                (beforeWrite&&!sameStat(cached,file.stat)))throw changed;
        };
        const read=async(beforeWrite:boolean)=>{
            check(beforeWrite);
            const before={...await regular(vault.adapter,path)};
            check(beforeWrite);
            const bytes=new Uint8Array(await vault.adapter.readBinary(path));
            check(beforeWrite);
            const after=await vault.adapter.stat(path);
            check(beforeWrite);
            if(after?.type!=='file'||!sameStat(before,after)||bytes.length!==after.size)throw changed;
            return bytes;
        };
        return {check,read};
    }

    async note(file:TFile,expected:string,incoming:string):Promise<Install>{
        const path=file.path,{vault}=this.app;
        let writing=false;
        try{
            if(hasOpenNote(this.app,path))return blocked('Open or unverified note');
            if(/[\uD800-\uDFFF]/u.test(incoming))return blocked('Invalid Unicode in note');
            const guard=this.guard(file);
            const disk=decode(await guard.read(true));
            guard.check(true);
            if(hasOpenNote(this.app,path))throw changed;
            if(disk===incoming)return {kind:'installed'};
            if(disk!==expected)throw changed;
            await vault.process(file,actual=>{
                guard.check(true);
                if(hasOpenNote(this.app,path)||actual!==disk)throw changed;
                writing=true;
                return incoming;
            });
            if(decode(await guard.read(false))!==incoming)throw Error('Published note differs on read-back');
            guard.check(false);
            return {kind:'installed'};
        }catch(e){
            return e===changed&&!writing?{kind:'changed'}:failed(e,writing);
        }
    }

    async attachment(file:TFile,expected:Uint8Array,incoming:Uint8Array):Promise<Install>{
        const path=file.path,a=this.app.vault.adapter;
        let writing=false;
        try{
            const prior=phoneWrites.get(a)?.get(path);
            if(prior?.writing)return blocked('Attachment write in progress');
            const guard=this.guard(file);
            const actual=await guard.read(true);
            guard.check(true);
            let marks=phoneWrites.get(a);
            if(marks?.get(path)!==prior)throw changed;
            marks?.delete(path); // A complete read observed the file present again.
            if(equal(actual,incoming))return {kind:'installed'};
            if(!equal(actual,expected))throw changed;
            const bytes=incoming.buffer instanceof ArrayBuffer&&incoming.byteOffset===0&&incoming.byteLength===incoming.buffer.byteLength
                ?incoming.buffer:Uint8Array.from(incoming).buffer;
            if(Platform.isMobileApp&&bytes.byteLength>=5*1024*1024){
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
            if(!equal(await guard.read(false),incoming))throw Error('Published bytes differ on read-back');
            guard.check(false);
            return {kind:'installed'};
        }catch(e){
            return e===changed&&!writing?{kind:'changed'}:failed(e,writing);
        }
    }
}

export class ProjectionPort<B extends Header,C> implements Adapter<B,C>{
    private work?:{q:Projection<B,C>;result?:Install;done?:Promise<Install>};
    constructor(readonly sample:()=>Sample<C>, readonly alternatePath:Adapter<B,C>['alternatePath'],
        private write:(q:Projection<B,C>)=>Promise<Install>,
        private equal:(a:C,b:C)=>boolean=Object.is){}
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
