import {type App, Platform} from 'obsidian';
import {Flow,type Action,type List} from '../ui/flow';
import {ListModal} from '../ui/listModal';
import {chooseExportFolder} from '../ui/privateCopies';
import {MoveHttpError} from '../import/move';
import {say} from '../notice';

const errorMessage=(error:unknown)=>error instanceof Error?error.message:String(error);

export function moveScreen(app:App,explanation:string,run:(folder:string|null)=>Promise<string>,signal:AbortSignal,
    backup?:(folder:string|null)=>Promise<string>):Promise<boolean>{
    return new Promise(resolve=>{
        const baseMessage=explanation+' Changes made on this device will sync after the move.';
        let message=baseMessage;
        let backupMessage='', running=false, completed=false, closed=false;
        const refusal='The Worker declined this device’s Move request (HTTP 401). Keep this vault and its Ownsync setup in place. '+
            (backup?'Use Back up local work to save a copy of your edits. ':'Save a separate copy of your local edits. ')+
            'Retry Move. If another device still syncs, check whether this device is still listed there before pairing again.';
        function action(label:string,perform:(folder:string|null)=>Promise<void>,
            failed:(error:unknown)=>string):Action<string>{
            return {label:()=>label,done:'',run:async()=>{
                running=true;
                message=baseMessage;
                backupMessage='';
                flow.redraw?.();
                try{
                    const folder=Platform.isDesktopApp?await chooseExportFolder(app,signal,true):null;
                    if(Platform.isDesktopApp&&!folder || signal.aborted || closed)return 'done';
                    await perform(folder);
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
        const actions=[action('Move this vault',async folder=>{
            message=await run(folder);
            completed=message==='Vault moved.';
            if(completed){say(message);modal.close()}
            else if(closed)say(message);
        },error=>message=error instanceof MoveHttpError && error.status===401?refusal:errorMessage(error))];
        if(backup)actions.push(action('Back up local work',async folder=>{
            backupMessage=await backup(folder);
            if(closed)say(backupMessage);
        },error=>backupMessage=errorMessage(error)));
        const list:List<string>={
            title:'Move this vault',empty:'',load:async()=>['move'],
            key:s=>s,name:()=>'Move from Ownsync 0.2.6',detail:()=>backupMessage?message+' '+backupMessage:message,each:actions
        };
        const flow=new Flow(list,say),modal=new ListModal(app,flow),close=modal.onClose.bind(modal);
        const cancel=()=>modal.close();
        modal.onClose=()=>{closed=true;close();signal.removeEventListener('abort',cancel);if(!running)resolve(completed)};
        if(signal.aborted){resolve(false);return}
        signal.addEventListener('abort',cancel,{once:true});modal.open();
    });
}
