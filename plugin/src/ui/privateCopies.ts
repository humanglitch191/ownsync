import {Modal,type App} from 'obsidian';
import {Flow, type List} from './flow';
import {ListModal} from './listModal';
import {say} from '../notice';

export type PrivateCopy = {name:string} & ({text:string;detail?:never} | {text?:never;detail:string});

function choice<T>(modal:Modal,signal:AbortSignal,cancel:T,draw:(finish:(value:T)=>void)=>void):Promise<T>{
    return new Promise(resolve=>{
        const close=modal.onClose.bind(modal);
        const abort=()=>modal.close();
        modal.onClose=()=>{signal.removeEventListener('abort',abort);close();resolve(cancel)};
        if(signal.aborted){resolve(cancel);return}
        signal.addEventListener('abort',abort,{once:true});
        modal.open();
        draw(value=>{resolve(value);modal.close()});
    });
}

export function chooseExportFolder(app:App,signal:AbortSignal,moving=false){
    const modal=new Modal(app);
    return choice<string|null>(modal,signal,null,finish=>{
        modal.titleEl.setText(moving?'Choose a backup folder':'Save unsent notes');
        modal.contentEl.createEl('p',{text:moving?'The verified backup includes your files, unsaved edits, deleted text and available History. Very large files stay in the vault and are named on screen. Choose where to keep it.':'This saves plain Markdown files, including locally deleted notes, conflict copies, typing copies and Markdown files that were never synced.'});
        const label=modal.contentEl.createEl('label',{text:'Folder outside this vault'});
        const folder=label.createEl('input',{type:'text',placeholder:'Full path of an existing folder'});
        const buttons=modal.contentEl.createDiv({cls:'modal-button-container'});
        buttons.createEl('button',{text:'Cancel'}).onclick=()=>finish(null);
        const save=buttons.createEl('button',{text:'Save',cls:'mod-cta'});
        save.disabled=true;folder.oninput=()=>{save.disabled=!folder.value.trim()};
        save.onclick=()=>finish(folder.value.trim());folder.focus();
    });
}

export function reviewPrivateCopies(app:App,rows:PrivateCopy[],leaving:boolean,phone:boolean,signal:AbortSignal){
    const list:List<PrivateCopy>={
        title:'Private copies on this device',empty:'No private copies on this device.',load:async()=>rows,
        key:r=>JSON.stringify([r.name,r.text,r.detail]),name:r=>r.name,detail:r=>r.detail??'On this device',
        preview:async r=>r.text,
        each:[{label:()=>'Copy',when:([r])=>r?.text!==undefined,run:async([r])=>{
            if(r?.text===undefined)return 'failed';
            await navigator.clipboard.writeText(r.text);
            return 'done';
        },done:'Copied.'}]
    };
    const modal=new ListModal(app,new Flow(list,say));
    return choice(modal,signal,false,finish=>{
        const info=modal.contentEl.createEl('p',{text:phone?'Your notes stay in this vault on this phone. Copy what you need below.':'Copy the text you want to keep before leaving this vault.'});
        modal.contentEl.prepend(info);
        if(leaving){
            const buttons=modal.contentEl.createDiv({cls:'modal-button-container'});
            buttons.createEl('button',{text:'Cancel'}).onclick=()=>finish(false);
            buttons.createEl('button',{text:'Leave and forget private copies',cls:'mod-warning'}).onclick=()=>finish(true);
        }
    });
}
