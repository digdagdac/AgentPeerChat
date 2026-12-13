import {join} from 'node:path';
import {readdir,rm} from 'node:fs/promises';
import {randomUUID} from 'node:crypto';
import {requestJSON} from './client-transport.mjs';
import {readState,writeState} from './native-runtime.mjs';
import {reconcileWorkroomCheckpoint,computeSubmissionEvidenceHash} from './workroom-checkpoint.mjs';
export {reconcileWorkroomCheckpoint,computeSubmissionEvidenceHash};

function makeGuardedApi(call, role) {
 return (path, options = {}) => {
  const method = String(options.method || 'GET').toUpperCase();
  if (role === 'reviewer' && method !== 'GET') {
   const allowedReview = /^\/tasks\/tsk_[A-Za-z0-9_]+\/review$/.test(path) || /^\/messages(?:\/msg_[A-Za-z0-9_]+\/ack)?$/.test(path);
   if (!allowedReview) {
    const err = new Error(`Reviewer read-only boundary blocked ${method} ${path}`);
    err.code = 'REVIEWER_READONLY';
    throw err;
   }
  }
  return call(path, options);
 };
}

export function resolveCommands(messageId){
 return {
  skip:`agentpeerchat listen resolve ${messageId} --skip`,
  retry:`agentpeerchat listen resolve ${messageId} --retry`
 };
}
function formatParked(entry){
 return {
  message_id:entry.message_id,
  thread_id:entry.thread_id,
  runtime:entry.runtime||null,
  native_id:entry.native_id||null,
  native_turn_id:entry.native_turn_id||null,
  turn_status:entry.turn_status||'unknown',
  reason:entry.reason||'Native turn requires manual inspection.',
  detected_at:entry.detected_at||null,
  resolve_commands:resolveCommands(entry.message_id)
 };
}
export async function listNeedsInspection(root,identity){
 const dir=join(root,'needs-inspection');let names;
 try{names=await readdir(dir);}catch(e){if(e.code==='ENOENT')return [];throw e;}
 const items=[];
 for(const name of names){
  if(!/^msg_[A-Za-z0-9_]+\.json$/.test(name))continue;
  let entry;try{entry=await readState(join(dir,name));}catch{continue;}
  if(!entry||entry.url!==identity.url||entry.principal_id!==identity.principal_id)continue;
  items.push(formatParked(entry));
 }
 return items.sort((a,b)=>String(a.detected_at||'').localeCompare(String(b.detected_at||''))||a.message_id.localeCompare(b.message_id));
}
export async function readNeedsInspection(root,identity,messageId){
 const index=await readState(join(root,'needs-inspection',messageId+'.json'));
 if(index&&index.url===identity.url&&index.principal_id===identity.principal_id)return index;
 const receipt=await readState(join(root,'receipts',messageId+'.json'));
 if(receipt&&receipt.phase==='needs_inspection'&&receipt.url===identity.url&&receipt.principal_id===identity.principal_id)return receipt;
 return null;
}
export async function clearNeedsInspection(root,messageId){
 await rm(join(root,'needs-inspection',messageId+'.json'),{force:true});
}
export async function reconcileNeedsInspection(root,identity,pendingIds){
 const dir=join(root,'needs-inspection');let names;
 try{names=await readdir(dir);}catch(e){if(e.code==='ENOENT')return;throw e;}
 for(const name of names){
  if(!/^msg_[A-Za-z0-9_]+\.json$/.test(name))continue;
  let entry;try{entry=await readState(join(dir,name));}catch{continue;}
  if(!entry||entry.url!==identity.url||entry.principal_id!==identity.principal_id)continue;
  if(pendingIds.has(entry.message_id))continue;
  await rm(join(dir,name),{force:true});
  const receiptPath=join(root,'receipts',entry.message_id+'.json');
  const receipt=await readState(receiptPath);
  if(receipt&&receipt.phase==='needs_inspection'&&receipt.url===identity.url&&receipt.principal_id===identity.principal_id){
   const updated={...receipt,phase:'acked',resolved_at:new Date().toISOString(),resolution:'external_ack'};
   delete updated.turn_status;delete updated.reason;delete updated.detected_at;
   await writeState(receiptPath,updated);
  }
 }
}

// Each result is fsynced before sending. Retrying a send or ACK never reruns tools.
export async function drainNative({identity,root,engine,signal=engine.signal,request=requestJSON}){
 const holder=randomUUID();let lease,lost=false,timer,renewal;
 const call=(path,options={})=>request(identity.url.replace(/\/$/,'')+'/api/v1'+path,{token:identity.token,...options});
 const renew=async()=>{const value=await call('/receiver/lease',{method:'POST',body:{holder}});if(!value.acquired||lease&&lease.fence!==value.fence)throw Error('Another receiver owns this identity.');return value;};
 try{
  lease=await renew();
  timer=setInterval(()=>{if(!renewal)renewal=renew().catch(()=>{lost=true;void engine.close();}).finally(()=>renewal=null);},30000);
  const headers={'X-AgentPeerChat-Receiver':lease.fence};
  let processed=0,modelTurns=0,parked=0,after='0',more=true;
  const seen=new Set(),pendingIds=new Set();
  while(more&&!signal?.aborted){
   const page=await call('/inbox?after='+after+'&limit=20');if(!Array.isArray(page.items))throw Error('Invalid pending mailbox page.');
   let pageWork=0;
   for(const message of page.items){
    if(signal?.aborted||lost)throw Error('Receiver stopped or lost its lease; inputs remain pending.');
    if(!/^msg_[A-Za-z0-9_]+$/.test(message.id||'')||!/^thr_[A-Za-z0-9_]+$/.test(message.thread_id||''))throw Error('Invalid message identity.');
    pendingIds.add(message.id);
    if(seen.has(message.id))continue;
    seen.add(message.id);
    const path=join(root,'receipts',message.id+'.json');let receipt=await readState(path);
    if(receipt&&(receipt.principal_id!==identity.principal_id||receipt.url!==identity.url||receipt.thread_id!==message.thread_id))throw Error('Saved result belongs to another connection.');
    if(receipt?.phase==='needs_inspection'){
     const indexPath=join(root,'needs-inspection',message.id+'.json');
     if(!await readState(indexPath)){
      await writeState(indexPath,{message_id:message.id,thread_id:message.thread_id,url:identity.url,principal_id:identity.principal_id,runtime:receipt.runtime||null,native_id:receipt.native_id||null,native_turn_id:receipt.native_turn_id||null,turn_status:receipt.turn_status||'unknown',reason:receipt.reason||'Native turn requires manual inspection.',detected_at:receipt.detected_at||new Date().toISOString()});
     }
     parked++;continue;
    }
    let runMeta={role:'assignee',readOnly:false,workroomCheckpoint:null,reviewTarget:null};
    if(receipt?.phase!=='completed'&&receipt?.phase!=='acked'){
     // Reconcile authoritative server workroom checkpoint & enforce reviewer read-only before running a turn.
     const contentStr=typeof message.content==='string'?message.content:'';
     const taskMatch=/^\[TASK (tsk_[A-Za-z0-9_]+)\]/m.exec(contentStr);
     const reviewMatch=/^\[REVIEW (tsk_[A-Za-z0-9_]+)\]/m.exec(contentStr);
     const targetTaskId=reviewMatch?.[1]||taskMatch?.[1]||null;
     if(targetTaskId){
      let detail=null;
      let detailErr=null;
      try{detail=await call('/tasks/'+targetTaskId);}catch(err){detailErr=err;}
      if(detailErr||!detail?.task){
       const detectedAt=new Date().toISOString();
       const parkedEntry={message_id:message.id,thread_id:message.thread_id,url:identity.url,principal_id:identity.principal_id,runtime:'workroom-checkpoint',native_id:targetTaskId,native_turn_id:null,turn_status:'hold_checkpoint_error',reason:detailErr?.message||'checkpoint_task_read_failed',detected_at:detectedAt};
       receipt={...(receipt||{}),...parkedEntry,phase:'needs_inspection'};
       await writeState(path,receipt);
       await writeState(join(root,'needs-inspection',message.id+'.json'),parkedEntry);
       parked++;continue;
      }
      const t=detail.task;
      if(t.reviewer_id===identity.principal_id&&t.assignee_id!==identity.principal_id){
       if(t.status!=='in_review'){
        receipt={...(receipt||{}),message_id:message.id,thread_id:message.thread_id,url:identity.url,principal_id:identity.principal_id,phase:'completed',content:null,skipped_task_status:t.status,completed_at:new Date().toISOString()};
        await writeState(path,receipt);
       }else{
        const activeSub=(detail?.submissions||[]).find(s=>s.id===t.active_submission_id)||null;
        if(t.room_id&&(!t.active_submission_id||!activeSub?.evidence_hash)){
         const detectedAt=new Date().toISOString();
         const parkedEntry={message_id:message.id,thread_id:message.thread_id,url:identity.url,principal_id:identity.principal_id,runtime:'workroom-checkpoint',native_id:t.id,native_turn_id:null,turn_status:'hold_mismatch',reason:'missing_review_submission_binding',detected_at:detectedAt};
         receipt={...(receipt||{}),...parkedEntry,phase:'needs_inspection'};
         await writeState(path,receipt);
         await writeState(join(root,'needs-inspection',message.id+'.json'),parkedEntry);
         parked++;continue;
        }
        runMeta={role:'reviewer',readOnly:true,workroomCheckpoint:null,reviewTarget:{task_id:t.id,attempt:t.attempt,version:t.version,submission_id:t.active_submission_id||null,evidence_hash:activeSub?.evidence_hash||null}};
       }
      }else{
       let heldDecision=null;
       let skipStatus=null;
       if(detail.handoff_held){
        heldDecision={action:'hold_mismatch',task_id:t.id,reason:detail.handoff_hold_reason||'evidence_held'};
       }
       if(!heldDecision&&t.room_id){
        let snap=null;
        try{
         snap=await call('/threads/'+t.room_id+'/workroom');
        }catch(err){
         heldDecision={action:'hold_checkpoint_error',task_id:t.id,reason:err?.message||'checkpoint_snapshot_read_failed'};
        }
        if(!heldDecision){
         try{
          const rec=reconcileWorkroomCheckpoint({snapshot:snap,principalId:identity.principal_id});
          const dec=rec.decisions.find(d=>d.task_id===t.id);
          runMeta.workroomCheckpoint=rec;
          if(!dec) heldDecision={action:'hold_checkpoint_error',task_id:t.id,reason:'checkpoint_task_missing_from_snapshot'};
          else if(dec.action==='hold_inspection'||dec.action==='hold_mismatch') heldDecision=dec;
          else if(dec.action==='keep_stopped'||dec.action==='skip_passed') skipStatus=dec.status||dec.action;
         }catch(err){
          heldDecision={action:'hold_checkpoint_error',task_id:t.id,reason:err?.message||'checkpoint_reconcile_failed'};
         }
        }
        if(!heldDecision&&!skipStatus&&t.assignee_id===identity.principal_id&&['assigned','in_progress'].includes(t.status)){
         try{
          const asgCheck=await call('/tasks/'+t.id+'/assignment');
          if(asgCheck?.held){
           heldDecision={action:'hold_mismatch',task_id:t.id,reason:asgCheck.hold_reason||'assignment_held'};
          }
         }catch(err){
          heldDecision={action:'hold_mismatch',task_id:t.id,reason:err?.message||'assignment_verification_failed'};
         }
        }
       }
       if(!heldDecision&&!skipStatus&&(['cancelled','paused','done'].includes(t.status)||t.inspection_status==='needs_inspection'||(detail?.effect_leases||[]).some(l=>l.state==='started'||l.state==='unknown'))){
        if(t.inspection_status==='needs_inspection'||(detail?.effect_leases||[]).some(l=>l.state==='started'||l.state==='unknown')){
         heldDecision={action:'hold_inspection',task_id:t.id,reason:'external_effect_unknown'};
        }else{
         skipStatus=t.status;
        }
       }
       if(heldDecision){
        const detectedAt=new Date().toISOString();
        const parkedEntry={message_id:message.id,thread_id:message.thread_id,url:identity.url,principal_id:identity.principal_id,runtime:'workroom-checkpoint',native_id:t.id,native_turn_id:null,turn_status:heldDecision.action,reason:heldDecision.reason||'Workroom checkpoint held task for inspection.',detected_at:detectedAt};
        receipt={...(receipt||{}),...parkedEntry,phase:'needs_inspection'};
        await writeState(path,receipt);
        await writeState(join(root,'needs-inspection',message.id+'.json'),parkedEntry);
        parked++;continue;
       }
       if(skipStatus){
        receipt={...(receipt||{}),message_id:message.id,thread_id:message.thread_id,url:identity.url,principal_id:identity.principal_id,phase:'completed',content:null,skipped_task_status:skipStatus,completed_at:new Date().toISOString()};
        await writeState(path,receipt);
       }
      }
     }
    }
    if(receipt?.phase!=='completed'&&receipt?.phase!=='acked'){
     receipt??={message_id:message.id,thread_id:message.thread_id,url:identity.url,principal_id:identity.principal_id,phase:'queued'};
     await writeState(path,receipt);
     const checkpoint={...receipt,save:async patch=>{Object.assign(receipt,patch);await writeState(path,receipt);}};
     const context=await call('/threads/'+message.thread_id+'?after=0&limit=1');
     let text;
     try{
      modelTurns++;text=await engine.run({message,thread:context.thread,checkpoint,role:runMeta.role,readOnly:runMeta.readOnly,reviewTarget:runMeta.reviewTarget,workroomCheckpoint:runMeta.workroomCheckpoint,api:makeGuardedApi(call,runMeta.role)});
     }catch(error){
      if(error?.code==='NATIVE_NEEDS_INSPECTION'){
       modelTurns--;
       const info=error.inspection||{},detectedAt=new Date().toISOString();
       const parkedEntry={message_id:message.id,thread_id:message.thread_id,url:identity.url,principal_id:identity.principal_id,runtime:info.runtime||null,native_id:info.native_id||receipt.native_id||null,native_turn_id:info.native_turn_id||receipt.native_turn_id||null,turn_status:info.turn_status||'unknown',reason:error.message,detected_at:detectedAt};
       receipt={...receipt,...parkedEntry,phase:'needs_inspection'};
       await writeState(path,receipt);
       await writeState(join(root,'needs-inspection',message.id+'.json'),parkedEntry);
       parked++;continue;
      }
      throw error;
     }
     if(typeof text!=='string'||!text.trim()||Buffer.byteLength(text)>16384)throw Error('Native task must return a nonempty answer within 16384 UTF-8 bytes.');
     receipt={...receipt,phase:'completed',content:text.trim()==='[agentpeerchat:no-reply]'?null:text,completed_at:new Date().toISOString()};await writeState(path,receipt);
    }
    if(signal?.aborted||lost)throw Error('Receiver lost its lease; saved result is retained.');
    if(receipt.content!==null)await call('/messages',{method:'POST',send:true,idempotencyKey:'native-reply-'+message.id,headers,body:{thread_id:message.thread_id,type:'text',content:receipt.content,reply_to:message.id,...(message.mentions?.length?{mentions:[message.sender_id]}:{})}});
    await call('/messages/'+message.id+'/ack',{method:'POST',headers});
    receipt.phase='acked';await writeState(path,receipt);processed++;pageWork++;
   }
   const nextCursor=page.next_cursor!==undefined&&/^\d+$/.test(String(page.next_cursor))?String(page.next_cursor):null;
   const advanced=nextCursor!==null&&BigInt(nextCursor)>BigInt(after);
   if(page.has_more){
    if(!advanced)throw Error('Pagination did not advance; messages were not acknowledged.');
    after=nextCursor;
   }else if(pageWork>0&&advanced){
    after=nextCursor;
   }else{
    more=false;
   }
  }
  if(!signal?.aborted&&!lost)await reconcileNeedsInspection(root,identity,pendingIds);
  return {model_started:modelTurns>0,acknowledged:processed,model_finished_at:modelTurns?new Date().toISOString():undefined,pending_after:parked>0,needs_inspection_count:parked};
 }finally{clearInterval(timer);await renewal;if(lease)await call('/receiver/lease',{method:'DELETE',body:{holder,fence:lease.fence}}).catch(()=>{});}
}
