// A realtime frame names one committed message: {thread_id, seq}. Old servers send
// a bare hint, which keeps the full refresh path.
export function messageHint(frame){
  return frame&&typeof frame.thread_id==='string'&&frame.thread_id&&Number.isSafeInteger(frame.seq)&&frame.seq>0?{thread_id:frame.thread_id,seq:frame.seq}:null;
}
// One request in flight per room. Hints that arrive meanwhile only raise the target;
// the room then catches up once to the newest seq. load(key,target) returns the seq
// the room now holds (or null); a pass without progress stops, leaving polling to it.
export function createCatchUp({load}){
  const rooms=new Map();
  function request(key,seq){
    let room=rooms.get(key);
    if(!room){room={target:0,running:null};rooms.set(key,room);}
    room.target=Math.max(room.target,seq);
    if(room.running)return room.running;
    room.running=(async()=>{
      let previous=-1;
      try{
        for(;;){
          const reached=await load(key,room.target);
          if(reached==null||reached>=room.target||reached<=previous)break;
          previous=reached;
        }
      }finally{room.running=null;}
    })();
    return room.running;
  }
  return {request,pending:key=>!!rooms.get(key)?.running,clear(){rooms.clear();}};
}
// Temporary commit→render instrumentation (item 105). Frames carry `timing` only when
// the server runs with REALTIME_TIMING=1; records hold times, states and row counts.
export function createRealtimeTiming({now=()=>Date.now(),sink=globalThis,limit=1000}={}){
  const open=new Map();
  function frame(value){
    if(!value?.timing||!Number.isSafeInteger(value.seq))return;
    open.set(value.seq,{seq:value.seq,thread_id:value.thread_id,commit_at:value.timing.commit_at,do_at:value.timing.do_at,frame_at:now()});
  }
  function mark(seqs,stage,extra={}){
    for(const seq of seqs){const record=open.get(seq);if(!record||record[stage+'_at'])continue;record[stage+'_at']=now();Object.assign(record,extra);
      if(stage==='render'){open.delete(seq);const list=sink.__apcRealtimeTiming??=[];list.push(record);if(list.length>limit)list.shift();}}
  }
  // Every hinted seq up to `reached` in this room is now loaded or rendered.
  function covered(threadId,reached,stage,extra){mark([...open.values()].filter(r=>r.thread_id===threadId&&r.seq<=reached).map(r=>r.seq),stage,extra);}
  return {frame,covered,size:()=>open.size};
}
// Poll only while the page can receive updates. Resume events bypass the poll delay.
// A live realtime stream pushes every new message, so polling only backs it up.
export function createChatSync({
  refresh, onState, onUnauthorized,
  isVisible = () => !document.hidden,
  isOnline = () => navigator.onLine !== false,
  setTimer = setTimeout, clearTimer = clearTimeout,
  now = Date.now, random = Math.random, baseDelay = 30000, realtimeDelay = baseDelay
}) {
  let active = false, timer = null, cycle = null, realtime = false;
  const idleDelay = () => realtime ? realtimeDelay : baseDelay;
  let delay = baseDelay, lastSyncedAt = null, failed = false;
  const available = () => isVisible() && isOnline();
  function snapshot() {
    return {
      status: !active ? 'idle' : !isOnline() ? 'offline' : !isVisible() ? 'paused'
        : cycle ? 'syncing' : failed ? 'retrying' : 'synced',
      lastSyncedAt
    };
  }
  const publish = () => onState(snapshot());
  function cancelTimer() { clearTimer(timer); timer = null; }
  function schedule() {
    cancelTimer();
    if (active && available()) {
      timer = setTimer(() => { void requestRefresh().catch(() => {}); }, delay + random() * 5000);
    }
  }
  function stop() {
    active = false; cycle = null; cancelTimer();
    lastSyncedAt = null; failed = false; delay = idleDelay();
    publish();
  }
  function requestRefresh({background=false}={}) {
    cancelTimer();
    if (!active || !isOnline() || (!background && !isVisible())) { publish(); return Promise.resolve(); }
    if (cycle) {
      // A mutation or resume during a request needs a fresh snapshot after it finishes.
      cycle.again = true; cycle.background ||= background;
      return cycle.promise;
    }
    const current = { again: false, promise: null, background };
    const isCurrent = () => active && cycle === current;
    cycle = current;
    current.promise = Promise.resolve().then(async () => {
      try {
        do {
          if (!isCurrent()) return;
          current.again = false;
          await refresh(isCurrent);
          if (!isCurrent()) return;
          lastSyncedAt = now(); failed = false; delay = idleDelay();
        } while (current.again && isOnline() && (current.background || isVisible()));
      } catch (error) {
        if (!isCurrent()) return;
        if (error.status === 401) { stop(); onUnauthorized(); }
        else { failed = true; delay = Math.min(delay * 2, 300000); }
        throw error;
      } finally {
        if (isCurrent()) { cycle = null; publish(); schedule(); }
      }
    });
    publish();
    return current.promise;
  }
  function availabilityChanged() {
    cancelTimer();
    if (active && available()) {
      delay = idleDelay();
      void requestRefresh().catch(() => {});
    } else publish();
  }
  function setRealtime(connected) {
    realtime = !!connected;
    if (failed) return;
    delay = idleDelay();
    if (timer) schedule();
  }
  return {
    // The first load also runs in a tab that starts hidden: enter() needs the list to reopen a room.
    start() { stop(); active = true; return requestRefresh({background:true}); },
    stop, refresh: requestRefresh, pushRefresh: () => requestRefresh({background:true}), availabilityChanged, setRealtime, snapshot
  };
}
