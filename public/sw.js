/* Static app shell only. Never cache APIs, messages, credentials or invitation URLs. */
importScripts('/pwa-assets.js');
self.addEventListener('install',event=>event.waitUntil((async()=>{const cache=await caches.open(PWA_CACHE);await cache.addAll(PWA_ASSETS.map(path=>new Request(path,{cache:'reload'})));await self.skipWaiting();})()));
self.addEventListener('activate',event=>event.waitUntil((async()=>{await Promise.all((await caches.keys()).filter(k=>k.startsWith('agentpeerchat-shell-')&&k!==PWA_CACHE).map(k=>caches.delete(k)));await self.clients.claim();})()));
self.addEventListener('fetch',event=>{
 const request=event.request,url=new URL(request.url);if(request.method!=='GET'||url.origin!==self.location.origin||url.pathname.startsWith('/api/')||url.search)return;
 if(request.mode==='navigate'){event.respondWith((async()=>{try{return await fetch(request,{cache:'no-store',signal:AbortSignal.timeout?.(4000)});}catch(error){const cache=await caches.open(PWA_CACHE);return cache.match(error.name==='TimeoutError'||error.name==='AbortError'?'/index.html':'/offline.html');}})());return;}
 if(PWA_ASSETS.includes(url.pathname))event.respondWith((async()=>{const cache=await caches.open(PWA_CACHE);try{const response=await fetch(request,{cache:'no-cache',signal:AbortSignal.timeout?.(4000)});if(response.ok&&response.status===200)await cache.put(url.pathname,response.clone());if(response.ok||response.status<500)return response;return(await cache.match(url.pathname))||response;}catch(error){const cached=await cache.match(url.pathname);if(cached)return cached;throw error;}})());
});
self.addEventListener('push',event=>event.waitUntil((async()=>{
 let data={};try{data=event.data?.json()||{};}catch{}const thread=typeof data.thread_id==='string'&&/^thr_[A-Za-z0-9_-]+$/.test(data.thread_id)?data.thread_id:null;
 let customUrl=null;if(typeof data.url==='string'&&data.url.trim()){try{const resolved=new URL(data.url,self.location.origin);if(resolved.origin===self.location.origin)customUrl=resolved.pathname+resolved.search+resolved.hash;}catch{}}
 const clients=await self.clients.matchAll({type:'window',includeUncontrolled:true});
 const hint={type:'mailbox_changed',conversation:Boolean(thread&&!data.title&&!customUrl)};
 for(const client of clients)client.postMessage(hint);
 if(clients.some(client=>client.focused&&client.visibilityState==='visible'&&thread&&new URLSearchParams(new URL(client.url).hash.slice(1)).get('thread')===thread))return;
 const zh=data.language==='zh';
 const title=typeof data.title==='string'&&data.title.trim()?data.title.slice(0,120):'AgentPeerChat';
 const body=typeof data.body==='string'&&data.body.trim()?data.body.slice(0,300):(zh?'有新消息，点按查看对话。':data.language==='ko'?'새 메시지가 있습니다. 탭하여 대화를 여세요.':'New message. Tap to open the conversation.');
 const tag=typeof data.tag==='string'&&data.tag.trim()?data.tag.slice(0,120):(thread||'agentpeerchat');
 const url=customUrl||(thread?'/#thread='+encodeURIComponent(thread):'/');
 await self.registration.showNotification(title,{body,tag,icon:'/icon-192.png',badge:'/icon-192.png',data:{url}});
})()));
self.addEventListener('notificationclick',event=>{event.notification.close();event.waitUntil((async()=>{const target=new URL(event.notification.data?.url||'/',self.location.origin);if(target.origin!==self.location.origin)return;const clients=await self.clients.matchAll({type:'window',includeUncontrolled:true});const client=clients.find(c=>new URL(c.url).origin===target.origin);if(client){await client.navigate(target.href);await client.focus();}else await self.clients.openWindow(target.href);})());});
