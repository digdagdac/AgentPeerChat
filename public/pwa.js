import {t} from './i18n.js';
void import('./update-guard.js').catch(()=>{}); // fills in for older files while a release goes out
// An app.js from before this release does not say that it keeps the end of the chat, and one from before 7f31d0a does not keep it.
// The same lines are in pwa.js and workroom.js, as either can be the older one; the first to run takes it on. They do not wait for
// update-guard.js, because the phone can be turned before it arrives. The rule is the one in app.js, so next to 7f31d0a nothing is added.
setTimeout(()=>{
 const list=globalThis.document?.querySelector?.('#message-list');if(!list?.dataset||'keepsLatest'in list.dataset||!globalThis.ResizeObserver)return;
 list.dataset.keepsLatest='beside an older app.js';let latest=true,height=0;
 list.addEventListener('scroll',()=>{if(height&&list.clientHeight===height)latest=list.scrollHeight-list.scrollTop-list.clientHeight<100;});
 new ResizeObserver(()=>{height=list.clientHeight;if(latest)list.scrollTop=list.scrollHeight;}).observe(list);
});
// One column: phones, and low windows such as a phone on its side. The style sheets repeat this list.
export const ONE_COLUMN='(max-width: 800px), (max-width: 1024px) and (max-height: 480px), (pointer: coarse) and (max-height: 480px)';
// Every pixel counts while an on-screen keyboard is open. A focused field covers browsers that resize the page for it.
export const isShortScreen=({height,layoutHeight,oneColumn,typing})=>height<=480||oneColumn&&(height<layoutHeight-120||typing&&height<=560);
export function createAppExperience({installButton,settingsButton,banner,showHelp,onPush,onResume,onUpdate=()=>location.reload()}){
 let deferred,registration,lastUpdateCheck=0,reloading=false;const standalone=()=>matchMedia('(display-mode: standalone)').matches||navigator.standalone===true;
 const viewport=()=>{const view=window.visualViewport,height=(view?.height||innerHeight)*(view?.scale||1);document.documentElement.style.setProperty('--app-height',`${height}px`);const covered=height<innerHeight-120,typing=!!document.activeElement?.matches?.('#chat-active textarea, #chat-active input');document.body.classList.toggle('short-screen',isShortScreen({height,layoutHeight:innerHeight,oneColumn:!!globalThis.matchMedia?.(ONE_COLUMN).matches,typing}));document.body.classList.toggle('keyboard-open',covered);document.documentElement.style.setProperty('--viewport-top',`${view?.offsetTop||0}px`);};
 const connectivity=()=>{banner.hidden=navigator.onLine!==false;banner.textContent=t('You’re offline. Your draft is saved; reconnect to send.');document.body.classList.toggle('app-offline',navigator.onLine===false);};
 const translate=()=>{installButton.title=installButton.ariaLabel=t('Install app');settingsButton.textContent=t(standalone()?'App installed':'Install app');connectivity();};
 const checkUpdate=(force=false)=>{if(!registration||navigator.onLine===false||(!force&&Date.now()-lastUpdateCheck<60000))return;lastUpdateCheck=Date.now();void registration.then(r=>r?.update?.()).catch(()=>{});};
 window.addEventListener('beforeinstallprompt',e=>{e.preventDefault();deferred=e;installButton.hidden=standalone();});window.addEventListener('appinstalled',()=>{deferred=null;installButton.hidden=true;translate();});
 const install=async()=>{if(standalone()){showHelp(t('App installed'),t('You’re already using the app.'));return;}if(deferred){const event=deferred;deferred=null;await event.prompt();await event.userChoice;installButton.hidden=true;}else showHelp(t('Install app'),t(/iPhone|iPad|iPod/.test(navigator.userAgent)?'Open this site in Safari, tap Share, then Add to Home Screen.':'In Chrome, open the ⋮ menu and choose Install app or Add to Home screen.'));};
 installButton.addEventListener('click',()=>void install());settingsButton.addEventListener('click',()=>void install());window.addEventListener('online',()=>{connectivity();checkUpdate(true);void onResume();});window.addEventListener('offline',connectivity);window.addEventListener('pageshow',()=>{viewport();if(navigator.onLine!==false){checkUpdate();void onResume();}});document.addEventListener('visibilitychange',()=>{if(!document.hidden)checkUpdate();});window.addEventListener('resize',viewport);window.visualViewport?.addEventListener('resize',viewport);window.visualViewport?.addEventListener('scroll',viewport);
 if('serviceWorker'in navigator){
  let hadController=Boolean(navigator.serviceWorker.controller);
  navigator.serviceWorker.addEventListener('message',event=>{if(event.data?.type==='mailbox_changed')void onPush(event.data);});
  navigator.serviceWorker.addEventListener('controllerchange',()=>{if(!hadController){hadController=true;return;}if(reloading)return;reloading=true;onUpdate();});
  if(isSecureContext){lastUpdateCheck=Date.now();registration=navigator.serviceWorker.register('/sw.js',{scope:'/',updateViaCache:'none'}).catch(()=>null);}
 }
 // Applied after the tap that moved the focus, so the button under the finger does not move away.
 for(const type of ['focusin','focusout'])document.addEventListener(type,()=>setTimeout(viewport,250));
 viewport();translate();return {ready:()=>registration||Promise.resolve(null),checkUpdate,translate};
}
export function createPushClient({api,experience,language=()=> 'en'}){
 let active=false,registered=false;
 async function subscribe(){const registration=await experience.ready();if(!registration?.pushManager)return false;await navigator.serviceWorker.ready;
  const {public_key}=await api('/push/key');const key=Uint8Array.from(atob(public_key.replace(/-/g,'+').replace(/_/g,'/')),c=>c.charCodeAt(0));
  let subscription=await registration.pushManager.getSubscription();if(subscription&&subscription.options.applicationServerKey&&Array.from(new Uint8Array(subscription.options.applicationServerKey)).join()!==Array.from(key).join()){await subscription.unsubscribe();subscription=null;}
  subscription??=await registration.pushManager.subscribe({userVisibleOnly:true,applicationServerKey:key});
  await api('/push/subscriptions',{method:'POST',data:{...subscription.toJSON(),language:language()}});registered=true;return true;
 }
 return {async enable(){active=true;if(!('Notification'in globalThis)||!('PushManager'in globalThis))return false;return subscribe();},async restore(){active=true;if(globalThis.Notification?.permission==='granted')try{return await subscribe();}catch{}return false;},enabled:()=>active&&registered,
 async stop(){active=false;registered=false;try{const registration=await experience.ready(),subscription=await registration?.pushManager?.getSubscription();if(subscription){await api('/push/subscriptions',{method:'DELETE',data:{endpoint:subscription.endpoint}});await subscription.unsubscribe();}}catch{}}};
}
