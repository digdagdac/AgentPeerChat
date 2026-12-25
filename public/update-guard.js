// Used only while a release goes out. The installed worker answers a lost request with the file it stored,
// so an app can run with a style sheet or an app.js from before the one-column layout. This file has a new name,
// so it is never one of the older ones. app.js, workroom.js and pwa.js each ask for it; one of them is enough.
// With the current files it changes nothing. It can go once no installed app is older than 7f31d0a.
const ONE_COLUMN='(max-width: 800px), (max-width: 1024px) and (max-height: 480px), (pointer: coarse) and (max-height: 480px)';
export const usesOlderLayout=sheets=>{const sheet=[...sheets].find(one=>one.href&&new URL(one.href).pathname.endsWith('/workroom.css'));try{return ![...sheet.cssRules].some(rule=>rule.cssText.includes('.short-screen'));}catch{return true;}};
// The part of the one-column layout that the newest message needs. The buttons of a message wait for a tap, as they do now;
// the older sheet gave them a line of their own upright only, so turning the phone moved the reader. A low window keeps only the list, the tabs and the composer.
export const LAYOUT=`
@media ${ONE_COLUMN} {
  #conversations.chat-open .message:not(:focus-within) .message-actions { position: absolute; width: 1px; height: 1px; margin: 0; padding: 0; border: 0; overflow: hidden; clip-path: inset(50%); }
}
body.low-window #chat-active > :is(.workroom-pipeline, .room-work, .reply-limit:not(.is-editing), .wr-non-transition-hint, .workroom-mobile-alert) { display: none !important; }
body.low-window:has(#shell:not([hidden]) #conversations.chat-open:not([hidden])) { --topbar-height: 0px; }
body.low-window:has(#shell:not([hidden]) #conversations.chat-open:not([hidden])) .app-topbar { display: none; }
body.low-window #conversations.chat-open .chat-header { height: 40px; min-height: 40px; padding-block: 0; }
body.low-window #conversations.chat-open .chat-header .icon-button, body.low-window #conversations.chat-open .group-info { height: 40px; min-height: 40px; }
body.low-window #conversations.chat-open :is(#chat-members, #chat-receiving) { display: none; }
body.low-window .wr-tab { min-height: 35px; padding-block: 2px; }
body.low-window #chat-active { overflow-y: auto; }
body.low-window #chat-active .message-list { min-height: 120px; padding: 4px 0 8px; }
body.low-window #conversations.chat-open .composer { margin-bottom: max(2px, env(safe-area-inset-bottom)); }
`;
function keepLayout(){
 if(!usesOlderLayout(document.styleSheets))return;
 showButtons();
 const sheet=new CSSStyleSheet();sheet.replaceSync(LAYOUT);document.adoptedStyleSheets=[...document.adoptedStyleSheets,sheet];
 // The older pwa.js does not report a low window, so it is measured here, by the rule of isShortScreen in pwa.js.
 const measure=()=>{const view=window.visualViewport,height=(view?.height||innerHeight)*(view?.scale||1),typing=!!document.activeElement?.matches?.('#chat-active textarea, #chat-active input');document.body.classList.toggle('low-window',matchMedia(ONE_COLUMN).matches&&(height<=480||height<innerHeight-120||typing&&height<=560));};
 window.addEventListener('resize',measure);window.visualViewport?.addEventListener('resize',measure);for(const type of ['focusin','focusout'])document.addEventListener(type,()=>setTimeout(measure,250));measure();
}
// The older app.js leaves the end of the chat when the list gets smaller. A reader further up stays where they are.
function keepLatest(){
 const list=document.querySelector('#message-list');if(!list||'keepsLatest'in list.dataset)return;
 showButtons();
 const atEnd=()=>list.scrollHeight-list.scrollTop-list.clientHeight<100;let latest=atEnd(),height=list.clientHeight;
 list.addEventListener('scroll',()=>{if(list.clientHeight===height)latest=atEnd();});
 new ResizeObserver(()=>{height=list.clientHeight;latest||=atEnd();if(latest)list.scrollTop=list.scrollHeight;}).observe(list);
}
// A tap opens the buttons of a message under it. Only the current pair of app.js and style sheet keeps them in sight for the last message.
// Done after the click, so nothing moves under the finger.
let follows=false;
function showButtons(){
 if(follows)return;follows=true;
 document.querySelector('#message-list')?.addEventListener('click',event=>{const actions=event.target.closest('.message')?.querySelector('.message-actions');if(actions&&matchMedia(ONE_COLUMN).matches)requestAnimationFrame(()=>actions.scrollIntoView({block:'nearest'}));});
}
if(globalThis.document?.querySelector){for(const keep of [keepLayout,keepLatest])try{keep();}catch{}}