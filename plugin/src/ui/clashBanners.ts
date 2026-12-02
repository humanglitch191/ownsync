import {ChangeSet} from '@codemirror/state';
import type {App,MarkdownView} from 'obsidian';
import {Flow,type Result} from './flow';
import {mountResolveBanner,resolveList,type ResolveChoice,type ResolvePart} from './resolve';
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
export class ClashBanners{
    private banners=new Map<MarkdownView,{item:string;op?:string;flow:Flow<ResolvePart>;banner:ReturnType<typeof mountResolveBanner>}>();
    private answered=new Map<string,Set<string>>();
    constructor(private app:App,private session:VaultSession,private current:()=>boolean){}
    close(){for(const h of this.banners.values()){h.banner.destroy();h.banner.element.remove()}this.banners.clear()}
    layout(){
        const present=new Set<MarkdownView>();
        for(const leaf of this.app.workspace.getLeavesOfType('markdown')){
            const view=leaf.view as MarkdownView,item=view.file && this.session.itemAt(view.file.path);
            const source=view.contentEl?.querySelector(':scope > .markdown-source-view');
            if(!item||!source||view.getMode()!=='source')continue;
            present.add(view);
            const prior=this.banners.get(view);
            if(prior?.item===item)continue;
            prior?.banner.destroy();prior?.banner.element.remove();
            const flow=new Flow(resolveList({
                parts:()=>this.parts(item),resolve:(p,c)=>this.answer(item,p as Part,c),
                done:rows=>this.done(item,rows as Part[])
            }),()=>{});
            const banner=mountResolveBanner(view.contentEl,flow);source.before(banner.element);
            this.banners.set(view,{item,flow,banner});
        }
        for(const [view,h] of this.banners)if(!present.has(view)){h.banner.destroy();h.banner.element.remove();this.banners.delete(view)}
    }
    refresh(){
        for(const h of this.banners.values())if(!h.banner.isExpanded())void h.flow.refresh();
    }
    changed(item:string,op:string){
        for(const h of this.banners.values())if(h.item===item && h.op!==op){
            h.op=op;if(!h.banner.isExpanded()&&!h.flow.loading)void h.flow.refresh();
        }
    }
    async parts(item:string):Promise<Part[]>{
        const s=this.session,c=s.client,{state,screen}=await s.review(item),base=state.base;
        if(!this.current() || base.deleted || typeof screen.value!=='string')return [];
        const text=screen.value,sample={...screen,value:text},op=base.op,parts:Part[]=[];
        const versions=(await c.versions(item)).filter(v=>v.reason==='clash');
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
                const slots=keys.slice(i,i+2),group=item+'/'+rev+'/'+slots[0]!.n;
                let remote:Awaited<ReturnType<typeof c.version>>,mine:typeof base.content;
                try{
                    remote=await c.version(item,slots[0]!);
                    mine=slots[1]?(await c.version(item,slots[1])).content:base.content;
                }catch{continue}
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
                if(!hasChoice && release.length && (mine!==theirs || text.includes(mine)) && this.current() &&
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
