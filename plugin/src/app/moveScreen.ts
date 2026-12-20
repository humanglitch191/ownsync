import {type App, Modal, Platform} from 'obsidian';
import {discoverVaultFiles,vaultPathIncluded} from '../adapter/inventory';
import {Flow,isOfflineError,type Action,type List} from '../ui/flow';
import {ListModal} from '../ui/listModal';
import {MoveHttpError} from '../import/move';
import {say} from '../notice';

function moveFailure(error:unknown){
    const message=error instanceof Error?error.message:String(error);
    if(error instanceof MoveHttpError || isOfflineError(error) || (error instanceof Error && error.name==='NetworkError'))return message;
    const recovery=' Keep Obsidian open. Keep this vault and any backup folders. Copy unsent edits to a safe place. '+
        'Free up space outside the vault. Don’t clear app data, leave the vault or pair again. Get help before continuing.';
    // Android can report this before the more specific IndexedDB transaction error.
    // A bare connection error alone cannot establish the cause.
    if(message==='Connection is closing.')return message+' If storage ran low, your local edits may be at risk.'+recovery;
    if(/^(?:Failed to execute 'transaction' on 'IDBDatabase': )?(?:The )?database connection is (?:closing|closed)\.?$/i.test(message))
        return 'Ownsync lost access to the local database. This can happen when storage runs low.'+recovery;
    if(/^(?:write failed: )?ENOSPC \(No space left on device\)$/i.test(message) ||
        error instanceof Error && (error.name==='QuotaExceededError' ||
        'code' in error && (error.code==='ENOSPC' || error.code==='EDQUOT')))
        return 'Ownsync couldn’t get enough local storage.'+recovery;
    return message;
}

type MoveAction=(backupBytes?:number)=>Promise<string>;
const backupDisclosure='The backup goes in a hidden .ownsync-backup-* folder in this vault. It contains private plaintext, and local access follows the vault folder’s permissions. Ownsync excludes it. Exclude it from any other sync tools before continuing.';

// The vault adapter does not report free space. Keep working space outside the backup.
async function confirmStorage(app:App,label:string,openingBytes:number,signal:AbortSignal){
    const {vault}=app;
    const files=await discoverVaultFiles(vault,p=>vaultPathIncluded(vault.configDir,p));
    if(signal.aborted)return;
    const gb=1_000_000_000, reserve=gb/2, step=gb/10;
    let bytes=0,large=false;
    for(const {stat} of files){
        if(!Number.isSafeInteger(stat.size) || stat.size<0)throw Error('Could not estimate the backup size. Check the files in this vault.');
        if(stat.size>openingBytes)large=true;
        else bytes+=stat.size+4096; // Allow a block per file for rounding and metadata.
    }
    // Allow another copy for History, then round up to the next tenth of a GB.
    const minimum=reserve+Math.max(1,Math.ceil(2*bytes/step))*step;
    return new Promise<number|undefined>(resolve=>{
        const modal=new Modal(app),close=modal.onClose.bind(modal);
        const cancel=()=>modal.close();
        modal.onClose=()=>{signal.removeEventListener('abort',cancel);close();resolve(undefined)};
        signal.addEventListener('abort',cancel,{once:true});
        modal.open();
        modal.titleEl.setText('Check free storage');
        const body=modal.contentEl;
        const storage=Platform.isAndroidApp?'Android Settings → Storage':'your system’s storage settings for the drive that holds this vault';
        body.createEl('p',{text:'Check '+storage+'. If space runs out, you could lose local app data, including unsent edits and your vault identity.'});
        body.createEl('p',{text:backupDisclosure});
        body.createEl('p',{text:'Allow at least '+(minimum/gb).toFixed(1)+' GB free for the vault backup, History and '+(reserve/gb).toFixed(1)+' GB of working space. '+
            'Large attachments and older versions may need more.'+
            (large?' Files above this device’s opening limit stay in the vault and are excluded from this estimate.':'')});
        const field=body.createEl('label',{text:'Available storage in GB (round down)'});
        const input=field.createEl('input',{type:'text',attr:{inputmode:'decimal',autocomplete:'off'}});
        const hint=body.createEl('p',{text:'If you’re unsure, cancel and free up space outside the vault.',attr:{role:'status'}});
        const buttons=body.createDiv({cls:'modal-button-container'});
        const back=buttons.createEl('button',{text:'Cancel'});
        back.onclick=cancel;
        const confirm=buttons.createEl('button',{text:label,cls:'mod-cta'});
        confirm.disabled=true;
        function free(){
            const value=input.value.trim();
            if(!/^\d+(?:[.,]\d{1,3})?$/.test(value))return 0;
            const amount=Math.round(Number(value.replace(',','.'))*gb);
            return Number.isSafeInteger(amount)?amount:0;
        }
        input.oninput=()=>{
            confirm.disabled=free()<minimum;
            hint.setText(confirm.disabled?'Check the amount in GB or cancel and free up space outside the vault.':
                'Continue only if '+storage+' shows at least '+free()/gb+' GB free.');
        };
        confirm.onclick=()=>{
            const amount=free();
            if(amount<minimum || signal.aborted)return;
            resolve(amount-reserve);
            modal.close();
        };
        back.focus();
    });
}

export function moveScreen(app:App,explanation:string,run:MoveAction,signal:AbortSignal,
    backup?:MoveAction,openingBytes=Infinity):Promise<boolean>{
    return new Promise(resolve=>{
        const baseMessage=explanation+' Changes made on this device will sync after the move.'+(Platform.isIosApp?' '+backupDisclosure:'');
        let message=baseMessage;
        let backupMessage='', running=false, completed=false, closed=false;
        const refusal='The Worker declined this device’s Move request (HTTP 401). Keep this vault and its Ownsync setup in place. '+
            (backup?'Use Back up local work to save a copy of your edits. ':'Save a separate copy of your local edits. ')+
            'Retry Move. If another device still syncs, check whether this device is still listed there before pairing again.';
        const lifetime=new AbortController();
        function action(label:string,perform:(backupBytes?:number)=>Promise<void>,
            failed:(error:unknown)=>string):Action<string>{
            return {label:()=>label,done:'',run:async()=>{
                running=true;
                message=baseMessage;
                backupMessage='';
                flow.redraw?.();
                try{
                    const needsBudget=Platform.isAndroidApp || Platform.isDesktopApp;
                    const budget=needsBudget?await confirmStorage(app,label,openingBytes,lifetime.signal):undefined;
                    if((needsBudget && budget===undefined) || signal.aborted || closed)return 'done';
                    await perform(budget);
                }catch(error){
                    const detail=failed(error);
                    if(closed)say(detail);
                }finally{
                    running=false;
                    if(closed)resolve(completed);
                }
                return 'done';
            }};
        }
        const actions=[action('Move this vault',async budget=>{
            message=await run(budget);
            completed=message==='Vault moved.';
            if(completed){say(message);modal.close()}
            else if(closed)say(message);
        },error=>message=error instanceof MoveHttpError && error.status===401?refusal:moveFailure(error))];
        if(backup)actions.push(action('Back up local work',async budget=>{
            backupMessage=await backup(budget);
            if(closed)say(backupMessage);
        },error=>backupMessage=moveFailure(error)));
        const list:List<string>={
            title:'Move this vault',empty:'',load:async()=>['move'],
            key:s=>s,name:()=>'Move from Ownsync 0.2.6',detail:()=>backupMessage?message+' '+backupMessage:message,each:actions
        };
        const flow=new Flow(list,say),modal=new ListModal(app,flow),close=modal.onClose.bind(modal);
        const cancel=()=>modal.close();
        modal.onClose=()=>{closed=true;lifetime.abort();close();signal.removeEventListener('abort',cancel);if(!running)resolve(completed)};
        if(signal.aborted){resolve(false);return}
        signal.addEventListener('abort',cancel,{once:true});modal.open();
    });
}
