import {type App, Platform} from 'obsidian';
import {Flow,type List} from '../ui/flow';
import {ListModal} from '../ui/listModal';
import {chooseExportFolder} from '../ui/privateCopies';
import {say} from '../notice';

export function moveScreen(app:App,explanation:string,run:(folder:string|null)=>Promise<string>,signal:AbortSignal):Promise<boolean>{
    return new Promise(resolve=>{
        let message=explanation+' Changes made on this device will sync after the move.', running=false, completed=false, closed=false;
        const list:List<string>={
            title:'Move this vault',empty:'',load:async()=>[message],key:s=>s,name:()=>'Move from Ownsync 0.2.6',detail:s=>s,
            each:[{label:()=>'Move this vault',done:'',run:async()=>{
                running=true;
                try{
                    const folder=Platform.isDesktopApp?await chooseExportFolder(app,signal,true):null;
                    if(Platform.isDesktopApp&&!folder || signal.aborted)return 'changed';
                    message=await run(folder);
                    completed=message==='Vault moved.';
                    if(completed){say(message);modal.close()}
                    else if(closed)say(message);
                }catch(e){message=e instanceof Error?e.message:String(e);if(closed)say(message)}
                finally{running=false;if(closed)resolve(completed)}
                return 'done';
            }}]
        };
        const modal=new ListModal(app,new Flow(list,say)), close=modal.onClose.bind(modal);
        const cancel=()=>modal.close();
        modal.onClose=()=>{closed=true;close();signal.removeEventListener('abort',cancel);if(!running)resolve(completed)};
        if(signal.aborted){resolve(false);return}
        signal.addEventListener('abort',cancel,{once:true});modal.open();
    });
}
