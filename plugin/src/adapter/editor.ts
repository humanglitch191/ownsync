import {editorInfoField, MarkdownView, parseLinktext, type App} from 'obsidian';
import {Transaction} from '@codemirror/state';
import {EditorView} from '@codemirror/view';
import {spans} from '../merge/markdown.ts';
import type {Install} from './files.ts';

// Keep in lockstep with openNotePaths: any rule change to one must be mirrored in the other.
export function hasOpenNote(app:App,path:string){
    const ws=app.workspace;
    if(ws.activeEditor?.file?.path===path)return true;
    const docs=new Set<Document>([ws.rootSplit.doc]);
    let open=false, deferred=false;
    ws.iterateAllLeaves(leaf=>{
        const view=leaf.view;
        docs.add(view.containerEl.ownerDocument);
        const state=leaf.getViewState();
        // Context panes retain the last note's name after its editor closes.
        const context=state.type==='backlink'||state.type==='outgoing-link'||state.type==='outline';
        if((context||state.state?.file!==path)&&(view as MarkdownView).file?.path!==path)return;
        if(state.type==='markdown'&&leaf.isDeferred&&!(view instanceof MarkdownView))deferred=true;
        else open=true;
    });
    if(open)return true;
    // A deferred tab can still have a live renderer in another note or a canvas.
    if(deferred)ws.iterateAllLeaves(leaf=>{
        const origins=new Map<Element,string>();
        const host=(leaf.view as MarkdownView).file?.path;
        for(const el of Array.from(leaf.view.containerEl.querySelectorAll('.markdown-embed'))){
            const parent=el.parentElement?.closest('.markdown-embed');
            const source=parent?origins.get(parent):host;
            const src=el.getAttribute('src');
            if(!source||!src){open=true;return}
            const link=parseLinktext(src).path;
            const target=link?app.metadataCache.getFirstLinkpathDest(link,source)?.path:source;
            if(!target||target===path){open=true;return}
            origins.set(el,target);
        }
    });
    if(open)return true;
    for(const doc of docs){
        for(const frame of Array.from(doc.querySelectorAll('iframe,frame'))){
            const child=(frame as HTMLIFrameElement).contentDocument;
            if(child)docs.add(child);
        }
        for(const el of Array.from(doc.querySelectorAll<HTMLElement>('.cm-editor'))){
            const info=EditorView.findFromDOM(el)?.state.field(editorInfoField,false);
            if(info?.app===app&&info.file?.path===path)return true;
        }
    }
    return false;
}

// Keep in lockstep with hasOpenNote: any rule change to one must be mirrored in the other.
// One workspace pass collecting every path hasOpenNote would answer true for. Where
// hasOpenNote conservatively returns true for every path — an embed it cannot resolve
// while a deferred markdown view exists — the collector adds every known note instead,
// so pass the caller's note paths to keep that direction.
export function openNotePaths(app:App,knownNotes:Iterable<string>){
    const ws=app.workspace,open=new Set<string>();
    const active=ws.activeEditor?.file?.path;
    if(active)open.add(active);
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
            if(file||stateFile)deferred=true;
            return;
        }
        if(file)open.add(file);
        if(!context&&typeof stateFile==='string')open.add(stateFile);
    });
    // A deferred tab can still have a live renderer in another note or a canvas.
    if(deferred)ws.iterateAllLeaves(leaf=>{
        const origins=new Map<Element,string>();
        const host=(leaf.view as MarkdownView).file?.path;
        for(const el of Array.from(leaf.view.containerEl.querySelectorAll('.markdown-embed'))){
            const parent=el.parentElement?.closest('.markdown-embed');
            const source=parent?origins.get(parent):host;
            const src=el.getAttribute('src');
            if(!source||!src){for(const note of knownNotes)open.add(note);return}
            const link=parseLinktext(src).path;
            const target=link?app.metadataCache.getFirstLinkpathDest(link,source)?.path:source;
            if(!target){for(const note of knownNotes)open.add(note);return}
            open.add(target);origins.set(el,target);
        }
    });
    for(const doc of docs){
        for(const frame of Array.from(doc.querySelectorAll('iframe,frame'))){
            const child=(frame as HTMLIFrameElement).contentDocument;
            if(child)docs.add(child);
        }
        for(const el of Array.from(doc.querySelectorAll<HTMLElement>('.cm-editor'))){
            const info=EditorView.findFromDOM(el)?.state.field(editorInfoField,false);
            if(info?.app===app&&info.file?.path)open.add(info.file.path);
        }
    }
    return open;
}

export function hasReadingView(app:App,path:string){
    return app.workspace.getLeavesOfType('markdown').some(({view})=>
        view instanceof MarkdownView && view.file?.path===path && view.getMode()==='preview');
}
export function noteEditors(app:App,path:string){
    const editors=new Set<EditorView>(), docs=new Set<Document>([app.workspace.rootSplit.doc]);
    app.workspace.iterateAllLeaves(leaf=>{
        docs.add(leaf.view.containerEl.ownerDocument);
        if(leaf.view instanceof MarkdownView && leaf.view.file?.path===path && leaf.view.getMode()==='source'){
            const cm=(leaf.view.editor as {cm?:EditorView}).cm;if(cm)editors.add(cm);
        }
    });
    for(const doc of docs){
        for(const frame of Array.from(doc.querySelectorAll('iframe,frame'))){
            const child=(frame as HTMLIFrameElement).contentDocument;if(child)docs.add(child);
        }
        for(const el of Array.from(doc.querySelectorAll<HTMLElement>('.cm-editor'))){
            const view=EditorView.findFromDOM(el),info=view?.state.field(editorInfoField,false);
            if(view && info?.app===app && info.file?.path===path && view.state.facet(EditorView.editable) && view.dom.getClientRects().length)editors.add(view);
        }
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
