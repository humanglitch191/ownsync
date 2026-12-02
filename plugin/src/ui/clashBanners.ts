import {ChangeSet} from '@codemirror/state';
import type {App,MarkdownView} from 'obsidian';
import {Flow,type Result} from './flow';
import {mountResolveBanner,resolveList,type ResolveChoice,type ResolvePart} from './resolve';
import {spans} from '../merge/markdown';
import type {VaultSession} from '../session';
import type {Sample,VersionKey} from '../engine/item';

type Side={start:number;end:number;text:string};
type Part=ResolvePart & {screen:Sample<string>;op:string;range:[number,number];observed:string;slot:VersionKey[];group:string;marker:string};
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
                parts:()=>this.parts(item).catch(()=>[]),resolve:(p,c)=>this.answer(item,p as Part,c),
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
        for(const [rev,keys] of groups){
            keys.sort((a,b)=>a.n-b.n);
            for(let i=0;i<keys.length;i+=2){
                const slots=keys.slice(i,i+2),group=item+'/'+rev+'/'+slots[0]!.n;
                const theirs=(await c.version(item,slots[0]!)).content;
                const mine=slots[1]?(await c.version(item,slots[1])).content:base.content;
                if(typeof mine!=='string'||typeof theirs!=='string')continue;
                const left=ChangeSet.of(edits(mine,text),mine.length),right=ChangeSet.of(edits(theirs,text),theirs.length);
                const rows:Part[]=[];
                for(const [a,b] of differences(mine,theirs)){
                    const marker=String(a.start);
                    if(this.answered.get(group)?.has(marker))continue;
                    const x=findSide(a,left,text),y=findSide(b,right,text),range=x??y;
                    if(!range||x&&y)continue;
                    rows.push({id:group+'/'+marker,group,marker,mine:a.text,theirs:b.text,mineDevice:'',theirsDevice:'',
                        line:text.slice(0,range[0]).split('\n').length,range,screen:sample,op,observed:text.slice(...range),slot:slots});
                }
                if(rows.length)parts.push(...rows);
                else if(this.current() && await c.replace(item,text,sample,op,slots))this.answered.delete(group);
            }
        }
        return parts;
    }
    private async answer(item:string,p:Part,choice:ResolveChoice):Promise<Result>{
        if(!this.current())return 'changed';
        const remaining=await this.parts(item),group=remaining.filter(v=>v.group===p.group);
        if(!group.some(v=>v.id===p.id))return 'changed';
        const selected=choice==='both'?p.mine+(p.mine.endsWith('\n')||p.theirs.startsWith('\n')?'':'\n')+p.theirs:p[choice];
        if(!await this.session.client.resolve(item,p.screen,p.op,p.range,p.observed,selected,group.length===1?p.slot:[]))return 'changed';
        if(group.length===1)this.answered.delete(p.group);
        else{const set=this.answered.get(p.group)??new Set<string>();set.add(p.marker);this.answered.set(p.group,set)}
        return 'done';
    }
    private async done(item:string,parts:Part[]):Promise<Result>{
        const p=parts[0];if(!p||!this.current())return 'changed';
        const keys=[...new Map(parts.flatMap(r=>r.slot).map(k=>[k.rev+'/'+k.n,k])).values()];
        if(!await this.session.client.replace(item,p.screen.value,p.screen,p.op,keys))return 'changed';
        for(const r of parts)this.answered.delete(r.group);return 'done';
    }
}
