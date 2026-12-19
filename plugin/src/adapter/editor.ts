import {editorInfoField, MarkdownView, parseLinktext, type App, type WorkspaceLeaf} from 'obsidian';
import {Transaction} from '@codemirror/state';
import {EditorView} from '@codemirror/view';
import {spans} from '../merge/markdown.ts';
import type {Install} from './files.ts';

function* domViews(docs:Set<Document>,frames?:Map<HTMLIFrameElement,Document|null>){
    for(const doc of docs){
        for(const frame of Array.from(doc.querySelectorAll<HTMLIFrameElement>('iframe,frame'))){
            const child=frame.contentDocument;
            frames?.set(frame,child);
            if(child)docs.add(child);
        }
        for(const el of Array.from(doc.querySelectorAll<HTMLElement>('.cm-editor'))){
            const view=EditorView.findFromDOM(el);
            if(view)yield view;
        }
    }
}

function* domEditors(app:App,docs:Set<Document>){
    for(const view of domViews(docs)){
        const info=view.state.field(editorInfoField,false);
        if(info?.app===app && info.file?.path)yield {view,path:info.file.path};
    }
}

// During mapping, cache only the places where an editor could be. File getters,
// modes, visibility and text can all change independently of workspace events.
// A possible match still takes the ordinary full scan, including split views.
export class StartupEditors {
    private leaves:WorkspaceLeaf[]=[];
    private views:EditorView[]=[];
    private frames=new Map<HTMLIFrameElement,Document|null>();
    private docs=new Set<Document>();
    private observer?:MutationObserver;

    clear(){
        this.observer?.disconnect();
        this.observer=undefined;
        this.leaves=[];
        this.views=[];
        this.frames.clear();
        this.docs.clear();
    }

    private changed(){
        // A sample can run before the observer callback, or after a frame navigates
        // without replacing its element in the parent document.
        if(this.observer?.takeRecords().length)return true;
        for(const [frame,doc] of this.frames)if(frame.contentDocument!==doc)return true;
        return this.leaves.some(leaf=>!this.docs.has(leaf.view.containerEl.ownerDocument));
    }

    mayHave(app:App,path:string){
        const ws=app.workspace;
        if(typeof MutationObserver==='undefined' || ws.activeEditor?.file?.path===path)return true;
        if(!this.observer || !this.docs.has(ws.rootSplit.doc) || this.changed()){
            this.clear();
            this.docs.add(ws.rootSplit.doc);
            ws.iterateAllLeaves(leaf=>{
                this.leaves.push(leaf);
                this.docs.add(leaf.view.containerEl.ownerDocument);
            });
            this.views=Array.from(domViews(this.docs,this.frames));
            this.observer=new MutationObserver(()=>this.clear());
            for(const doc of this.docs)this.observer.observe(doc,{subtree:true,childList:true,attributeFilter:['class']});
        }
        return this.leaves.some(({view})=>view instanceof MarkdownView && view.file?.path===path) ||
            this.views.some(view=>view.state.field(editorInfoField,false)?.file?.path===path);
    }
}

export function hasOpenNote(app:App,path:string){
    return scanNotes(app,[path],path).has(path);
}

export function openNotePaths(app:App,knownNotes:Iterable<string>){
    return scanNotes(app,knownNotes);
}

// A disk guard checks embeds only for its own deferred tab. Focus conservatively
// includes all known notes on an unresolved embed if any deferred tab exists.
function scanNotes(app:App,knownNotes:Iterable<string>,only?:string){
    const ws=app.workspace,open=new Set<string>();
    const active=ws.activeEditor?.file?.path;
    if(active)open.add(active);
    if(only!==undefined && active===only)return open;
    const docs=new Set<Document>([ws.rootSplit.doc]);
    let deferred=false;
    ws.iterateAllLeaves(leaf=>{
        const view=leaf.view;
        docs.add(view.containerEl.ownerDocument);
        const state=leaf.getViewState();
        // Context panes retain the last note's name after its editor closes.
        const context=state.type==='backlink'||state.type==='outgoing-link'||state.type==='outline';
        const file=(view as MarkdownView).file?.path;
        const stateFile=state.state?.file;
        if(state.type==='markdown'&&leaf.isDeferred&&!(view instanceof MarkdownView)){
            if(only===undefined ? file||stateFile : file===only||stateFile===only)deferred=true;
            return;
        }
        if(file)open.add(file);
        if(!context&&typeof stateFile==='string')open.add(stateFile);
    });
    if(only!==undefined && open.has(only))return open;
    if(deferred)ws.iterateAllLeaves(leaf=>{
        const origins=new Map<Element,string>();
        const host=(leaf.view as MarkdownView).file?.path;
        for(const el of Array.from(leaf.view.containerEl.querySelectorAll('.markdown-embed'))){
            const parent=el.parentElement?.closest('.markdown-embed');
            const source=parent?origins.get(parent):host;
            const src=el.getAttribute('src');
            let target;
            if(source && src){
                const link=parseLinktext(src).path;
                target=link?app.metadataCache.getFirstLinkpathDest(link,source)?.path:source;
            }
            if(!target){for(const note of knownNotes)open.add(note);return}
            open.add(target);
            if(target===only)return;
            origins.set(el,target);
        }
    });
    if(only!==undefined && open.has(only))return open;
    for(const {path} of domEditors(app,docs)){
        open.add(path);
        if(path===only)break;
    }
    return open;
}

export function hasReadingView(app:App,path:string){
    return app.workspace.getLeavesOfType('markdown').some(({view})=>
        view instanceof MarkdownView && view.file?.path===path && view.getMode()==='preview');
}
export function noteEditors(app:App,match:string|((path:string)=>boolean)){
    const includes=typeof match==='string'?(path:string)=>path===match:match;
    const editors=new Set<EditorView>(), docs=new Set<Document>([app.workspace.rootSplit.doc]);
    app.workspace.iterateAllLeaves(leaf=>{
        docs.add(leaf.view.containerEl.ownerDocument);
        if(leaf.view instanceof MarkdownView && leaf.view.file && includes(leaf.view.file.path) && leaf.view.getMode()==='source'){
            const cm=(leaf.view.editor as {cm?:EditorView}).cm;if(cm)editors.add(cm);
        }
    });
    for(const {view,path} of domEditors(app,docs)){
        if(includes(path) && view.state.facet(EditorView.editable) && view.dom.getClientRects().length)editors.add(view);
    }
    return editors;
}
export function sourceEditor(app:App,path:string):EditorView|undefined{
    const views=app.workspace.getLeavesOfType('markdown').map(l=>l.view);
    const view=views.find(v=>v instanceof MarkdownView&&v.file?.path===path&&v.getMode()==='source') as MarkdownView|undefined;
    return (view?.editor as {cm?:EditorView}|undefined)?.cm;
}

export function editNote(find:()=>EditorView|undefined,expected:string,incoming:string):Install {
    const cm=find();
    if(!cm)return {kind:'blocked',reason:'No open source editor'};
    const state=cm.state;
    if(state.doc.toString()!==expected)return {kind:'changed'};
    const changes=spans(expected,incoming).map(s=>({from:s.start,to:s.end,insert:s.text}));
    if(find()!==cm||cm.state!==state)return {kind:'changed'};
    if(changes.length)cm.dispatch({changes,annotations:[Transaction.remote.of(true),Transaction.addToHistory.of(false)]});
    return {kind:cm.state.doc.toString()===incoming?'installed':'changed'};
}
