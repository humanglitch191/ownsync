import 'fake-indexeddb/auto';
import test from 'node:test';
import assert from 'node:assert/strict';
import {LocalItem} from '../../src/engine/client/localItem.ts';
import {ClientDatabase} from '../../src/engine/client/database.ts';
import {markdownStrategy} from '../../src/merge/markdown.ts';
async function rig(){
  let epoch=1,view='one\n\ntwo\n',generation=0;
  const base:any={vault:'v',item:'i',incarnation:'1',version:1,kind:'note',rev:1,epoch:1,op:'seed',path:'P.md',deleted:false,text:view};
  const adapter:any={sample:()=>({value:view,generation,diskGeneration:0}),alternatePath:()=>'P.md',prepare(){},
    install(q:any){if(q.sample.generation!==generation)return 'changed';view=q.target;generation++;return 'installed'}};
  const link:any={canFetchDeletedVersion:true,epoch:()=>epoch,supports:()=>true,canWrite:()=>true,last:(h:any)=>h.last??{},
    open:(h:any)=>h.deleted?'':h.text,seal:(h:any,text:any,last:any)=>({...h,text:text??'',last})};
  const db=new ClientDatabase(crypto.randomUUID());
  const it=await LocalItem.open<any,string>(db,{device:'phone',initialBase:base,adapter,link,merge:markdownStrategy},view);
  return {it,base,type(s:string){view=s;generation++},epoch(e:number){epoch=e},close:()=>db.close(),
   async settle(){await it.prepare();await it.dispatch();await it.finish();await it.freeze();return it.enqueue()}};
}
// The laptop adds "theirs" (rev 2) and deletes the note (rev 3). The phone, offline, had typed "mine".
async function story(removal:boolean,late=false){
  const r=await rig();r.type('one mine\n\ntwo\n');await r.it.freeze();
  const v2={...r.base,rev:2,op:'v2',text:'one\n\ntwo theirs\n'};
  if(removal&&!late)r.epoch(2);
  await r.it.pull({...r.base,rev:3,op:'del',deletedFrom:2,deleted:true,path:null,text:'',epoch:removal&&!late?2:1});
  const s=await r.it.state();
  const rev=s.placement?.fetchRevision;
  if(late)r.epoch(2); // opened, then the rotation, then the merge
  if(rev!==undefined)await r.it.revivalVersion(rev,v2);
  const p=await r.settle();r.close();
  return {rev,before:s.textBeforeDelete,text:p?.head.text,deleted:p?.deleted};
}
test('A no removal: both texts are merged (owner, finding 11 B)',async()=>assert.deepEqual(await story(false),{rev:2,before:'one\n\ntwo\n',text:'one mine\n\ntwo theirs\n',deleted:false}));
test('B removal before the delete: the older History text is not merged',async()=>{const r=await story(true);assert.equal(r.text,'one mine\n\ntwo\n')});
test('C removal between opening and merging: not merged either',async()=>{const r=await story(true,true);assert.equal(r.text,'one mine\n\ntwo\n')});
