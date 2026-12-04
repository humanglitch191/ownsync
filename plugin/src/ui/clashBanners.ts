import {ChangeSet} from '@codemirror/state';
import type {App,MarkdownView} from 'obsidian';
import {Flow,isOfflineError,type Result} from './flow';
import {mountResolveBanner,resolveList,type ResolveChoice,type ResolvePart} from './resolve';
import {say} from '../notice';
import {spans} from '../merge/markdown';
import type {VaultSession} from '../session';
import type {Sample,VersionKey} from '../engine/item';

type Side={start:number;end:number;text:string};
type Source={group:string;marker:string;slots:VersionKey[]};
type Part=ResolvePart & {screen:Sample<string>;op:string;range:[number,number];observed:string;sources:Source[]};
const edits=(before:string,after:string)=>spans(before,after).map(s=>({from:s.start,to:s.end,insert:s.text}));
function differences(left:string,right:string){
    const changes=edits(left,right),map=ChangeSet.of(changes,left.length),ranges:{start:number;end:number}[]=[];
    for(const edit of changes){
        const start=left.lastIndexOf('\n',edit.from-1)+1;
        const lineEnd=left.indexOf('\n',Math.max(edit.from,edit.to-1));
        const end=lineEnd<0?left.length:lineEnd+1;
        const prior=ranges[ranges.length-1];
        if(prior && prior.end>start)prior.end=Math.max(prior.end,end);
        else ranges.push({start,end});
    }
    return ranges.map(({start,end})=>{
        const r=map.mapPos(start,-1),e=map.mapPos(end,1);
        return [{start,end,text:left.slice(start,end)},{start:r,end:e,text:right.slice(r,e)}] as const;
    });
}
function findSide(side:Side,map:ChangeSet,text:string):[number,number]|undefined{
    const from=map.mapPos(side.start,-1),to=map.mapPos(side.end,1);
    if(text.slice(from,to)===side.text)return [from,to];
}
type Banner={
    item:string;op?:string;flow:Flow<ResolvePart>;banner:ReturnType<typeof mountResolveBanner>;
    dispose:()=>void;visible:()=>boolean;ready:boolean;generation:number;
    timerWindow:Window;retried:boolean;retry?:number;
};
const connectionError=(e:unknown)=>isOfflineError(e) || e instanceof Error &&
    (e.message==='Connection unavailable'||e.message==='Connection changed');

export class ClashBanners{
    private banners=new Map<MarkdownView,Banner>();
    private answered=new Map<string,Set<string>>();
    private failed=new Set<string>();
    constructor(private app:App,private session:VaultSession,private current:()=>boolean,private sessionReady:()=>boolean){}
    close(){for(const h of this.banners.values())h.dispose();this.banners.clear();this.failed.clear()}
    layout(){
        const present=new Set<MarkdownView>();
        for(const leaf of this.app.workspace.getLeavesOfType('markdown')){
            const view=leaf.view as MarkdownView,item=view.file && this.session.itemAt(view.file.path);
            const source=view.contentEl?.querySelector(':scope > .markdown-source-view');
            if(!item||!source||view.getMode()!=='source')continue;
            present.add(view);
            const doc=source.ownerDocument,win=doc.defaultView;
            const prior=this.banners.get(view);
            if(prior?.item===item && prior.banner.element.ownerDocument===doc){this.update(prior);continue}
            prior?.dispose();
            const flow:Flow<ResolvePart>=new Flow(resolveList({
                parts:()=>this.load(h),resolve:(p,c)=>this.answer(item,p as Part,c),
                done:rows=>this.done(item,rows as Part[])
            }),()=>{});
            const banner=mountResolveBanner(view.contentEl,flow,source,false);
            const onVisibility=()=>this.update(h);
            const h:Banner={item,flow,banner,ready:false,generation:0,retried:false,timerWindow:win??window,
                visible:()=>!doc.hidden && win?.navigator.onLine!==false &&
                    source.ownerDocument===doc && !!view.file && this.session.itemAt(view.file.path)===item,
                dispose:()=>{
                    this.invalidate(h);
                    doc.removeEventListener('visibilitychange',onVisibility);
                    win?.removeEventListener('online',onVisibility);
                    win?.removeEventListener('offline',onVisibility);
                    banner.destroy();
                }
            };
            doc.addEventListener('visibilitychange',onVisibility);
            win?.addEventListener('online',onVisibility);
            win?.addEventListener('offline',onVisibility);
            this.banners.set(view,h);
            this.update(h);
        }
        for(const [view,h] of this.banners)if(!present.has(view)){h.dispose();this.banners.delete(view)}
        const items=new Set([...this.banners.values()].map(h=>h.item));
        for(const item of this.failed)if(!items.has(item))this.failed.delete(item);
    }
    private invalidate(h:Banner){
        h.ready=false;h.generation++;h.retried=false;
        h.timerWindow.clearTimeout(h.retry);h.retry=undefined;
        h.flow.clearPage();
    }
    private update(h:Banner,refresh=false){
        if(!this.current()||!this.sessionReady()||!h.visible()){
            if(h.ready)this.invalidate(h);
            return;
        }
        const becameReady=!h.ready;
        h.ready=true;
        if((becameReady||refresh)&&!h.flow.loading)void h.flow.refresh();
    }
    refresh(){for(const h of this.banners.values())this.update(h,true)}
    changed(item:string,op:string){
        for(const h of this.banners.values())if(h.item===item && h.op!==op){
            h.op=op;this.update(h,!h.banner.isExpanded());
        }
    }
    private async load(h:Banner){
        const generation=h.generation;
        const valid=()=>h.ready && h.generation===generation && this.current() && this.sessionReady() && h.visible();
        if(!valid())return;
        const report=()=>{
            if(this.failed.has(h.item))return;
            this.failed.add(h.item);
            say("Ownsync couldn't load conflicted parts.",4000);
        };
        try{
            let unreadable=false;
            const parts=await this.parts(h.item,valid,()=>{unreadable=true});
            if(!valid())return;
            h.timerWindow.clearTimeout(h.retry);h.retry=undefined;h.retried=false;
            if(unreadable)report();
            else this.failed.delete(h.item);
            return unreadable && !parts.length ? undefined : parts;
        }catch(e){
            if(!valid())return;
            if(!connectionError(e))report();
            else if(!h.retried){
                // A socket can stop accepting reads just before its status changes.
                h.retried=true;
                h.retry=h.timerWindow.setTimeout(()=>{
                    h.retry=undefined;
                    if(valid())this.update(h,true);
                },250);
            }
        }
    }
    async parts(item:string,valid=this.current,onUnreadable?:()=>void):Promise<Part[]>{
        const s=this.session,c=s.client,{state,screen}=await s.review(item),base=state.base;
        if(!valid() || base.deleted || typeof screen.value!=='string')return [];
        const text=screen.value,sample={...screen,value:text},op=base.op,parts:Part[]=[];
        const versions=(await c.versions(item)).filter(v=>v.reason==='clash');
        if(!valid())return [];
        const pending=state.replacement?.release??[];
        const groups=new Map<number,VersionKey[]>();
        for(const v of versions){
            if(pending.some(k=>k.rev===v.rev&&k.n===v.n))continue;
            const group=groups.get(v.rev)??[];group.push(v);groups.set(v.rev,group);
        }
        const regions=new Map<string,{part:Part;revision:number}>();
        for(const [rev,keys] of groups){
            keys.sort((a,b)=>a.n-b.n);
            for(let i=0;i<keys.length;i+=2){
                if(!valid())return [];
                const slots=keys.slice(i,i+2),group=item+'/'+rev+'/'+slots[0]!.n;
                let remote:Awaited<ReturnType<typeof c.version>>,mine:typeof base.content;
                try{
                    remote=await c.version(item,slots[0]!);
                    if(!valid())return [];
                    mine=slots[1]?(await c.version(item,slots[1])).content:base.content;
                }catch(e){
                    if(onUnreadable && connectionError(e))throw e;
                    onUnreadable?.();
                    continue;
                }
                if(!valid())return [];
                const theirs=remote.content;
                const writer=Object.keys(remote.last).find(key=>remote.last[key]===remote.op);
                if(typeof mine!=='string'||typeof theirs!=='string')continue;
                const left=ChangeSet.of(edits(mine,text),mine.length),right=ChangeSet.of(edits(theirs,text),theirs.length);
                // An unmappable difference is still protected in History.
                const release=slots.slice();
                let hasChoice=false;
                for(const [a,b] of differences(mine,theirs)){
                    const marker=String(a.start);
                    if(this.answered.get(group)?.has(marker))continue;
                    const x=findSide(a,left,text),y=findSide(b,right,text),range=x??y;
                    if(!range){release.length=0;continue}
                    if(x&&y)continue;
                    hasChoice=true;
                    const source={group,marker,slots:release};
                    const part:Part={id:group+'/'+marker,mine:a.text,theirs:b.text,mineDevice:'',theirsDevice:'',
                        line:text.slice(0,range[0]).split('\n').length,range,screen:sample,op,observed:text.slice(...range),sources:[source]};
                    // Only a paired save from the same writer is evidence of successive
                    // versions. A line number alone cannot identify the changed text.
                    const key=writer && slots.length===2 ? JSON.stringify([writer,range,a.text]) : undefined;
                    const prior=key===undefined?undefined:regions.get(key);
                    if(prior){
                        prior.part.sources.push(source);
                        if(remote.rev>prior.revision){
                            prior.part.theirs=b.text;
                            prior.revision=remote.rev;
                        }
                    }else{
                        parts.push(part);
                        if(key!==undefined)regions.set(key,{part,revision:remote.rev});
                    }
                }
                if(!hasChoice && release.length && (mine!==theirs || text.includes(mine)) && valid() &&
                    await c.replace(item,text,sample,op,release))this.answered.delete(group);
            }
        }
        for(const part of parts)part.id=JSON.stringify(part.sources.map(s=>[s.group,s.marker]).sort());
        return parts;
    }
    private async answer(item:string,p:Part,choice:ResolveChoice):Promise<Result>{
        if(!this.current())return 'changed';
        const remaining=await this.parts(item),current=remaining.find(v=>v.id===p.id);
        if(!current || current.mine!==p.mine || current.theirs!==p.theirs ||
            current.range[0]!==p.range[0] || current.range[1]!==p.range[1])return 'changed';
        const selected=choice==='both'?p.mine+(p.mine.endsWith('\n')||p.theirs.startsWith('\n')?'':'\n')+p.theirs:p[choice];
        const others=new Set(remaining.filter(v=>v!==current).flatMap(v=>v.sources.map(s=>s.group)));
        const release=current.sources.filter(s=>!others.has(s.group)).flatMap(s=>s.slots);
        if(!await this.session.client.resolve(item,p.screen,p.op,p.range,p.observed,selected,release))return 'changed';
        for(const {group,marker,slots} of current.sources){
            if(!others.has(group) && slots.length)this.answered.delete(group);
            else{const set=this.answered.get(group)??new Set<string>();set.add(marker);this.answered.set(group,set)}
        }
        return 'done';
    }
    private async done(item:string,parts:Part[]):Promise<Result>{
        const p=parts[0];if(!p||!this.current())return 'changed';
        const current=await this.parts(item);
        if(current.length!==parts.length || parts.some(p=>!current.some(v=>v.id===p.id && v.mine===p.mine && v.theirs===p.theirs)))return 'changed';
        const keys=[...new Map(current.flatMap(r=>r.sources.flatMap(s=>s.slots)).map(k=>[k.rev+'/'+k.n,k])).values()];
        if(!await this.session.client.replace(item,p.screen.value,p.screen,p.op,keys))return 'changed';
        for(const r of current)for(const s of r.sources){
            if(s.slots.length)this.answered.delete(s.group);
            else{const set=this.answered.get(s.group)??new Set<string>();set.add(s.marker);this.answered.set(s.group,set)}
        }return 'done';
    }
}
