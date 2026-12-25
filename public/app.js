import {createAppExperience,createPushClient} from './pwa.js';
import * as pwa from './pwa.js';
import {agentPresence} from './agent-presence.js';
import {t, initLanguage, getLocale, getLanguage} from './i18n.js';
import {createNotifications,createBrowserEvents} from './chat-notifications.js';
import {createComposer} from './chat-composer.js';
import {renderText} from './chat-content.js';
import { chatName } from './chat-presentation.js';
import {archivedConversation} from './conversation-view.js';
import { threadPeople, avatarIcon } from './conversation-view.js';
import { connectionInstructions } from './connection-kit.js';
import { createChatSync, createCatchUp, createRealtimeTiming, messageHint } from './chat-sync.js';
import { createReceivingPage } from './receiving-status.js';
import { createTaskBoardHost } from './task-board-loader.js';
import { createRoomWork } from './room-work.js';
import { createWorkroomUI, formatThreadPreview } from './workroom.js';
import { createReplyLimitStrip } from './reply-limit.js';
import { createImageViewer } from './image-viewer.js';
void import('./update-guard.js').catch(()=>{}); // fills in for older files while a release goes out
initLanguage();
const $ = selector => document.querySelector(selector);
const appBase = document.querySelector('meta[name="agentpeerchat-base"]')?.content ?? document.querySelector('meta[name="agentgram-base"]')?.content ?? '';
const state = { me: null, principals: [], threads: [], selected: null, messages: [], members: [], cursor: '0', view: 'conversations', authMode: 'login', modalAction: null, secretOpen: false, inspector: false, chatFilter: 'all', currentThread: null, inviteCode: null, pendingThread: null, pendingTask: null, pendingGoal: null, pendingWakeAgent: null, wakeNavigation: 0, receiptCounts: new Map(), receivingCheckedAt: 0, presence: new Map(), presenceAt: 0, presenceAttempt: 0 };
const el = (tag, className, text) => { const node = document.createElement(tag); if (className) node.className = className; if (text !== undefined) node.textContent = text; return node; };
const avatarColors = ['#a45767', '#547767', '#526c9c', '#7861a0', '#916c43', '#477e85'];
function colorAvatar(node, name) { node.style.background = avatarColors[Array.from(name).reduce((n, c) => n + c.codePointAt(0), 0) % avatarColors.length]; }
function toggleMenu(open) { const wasOpen = !$('#main-menu').hidden; $('#main-menu').hidden = !open; $('#menu-backdrop').hidden = !open; $('#menu-toggle').setAttribute('aria-expanded', String(open)); if (open) $('#main-menu [data-view]').focus(); else if (wasOpen) $('#menu-toggle').focus(); }
$('#menu-toggle').addEventListener('click', () => toggleMenu($('#main-menu').hidden));
$('#menu-backdrop').addEventListener('click', () => toggleMenu(false));
document.addEventListener('keydown', event => { if (event.key === 'Escape') { if (!$('#main-menu').hidden) toggleMenu(false); if (state.inspector) { state.inspector = false; renderMembers(); } } });
// The address names the room on screen. Left behind, a link to that room changes nothing and does not open it.
const leaveRoomAddress = () => history.replaceState(null, '', location.pathname + location.search);
$('#chat-back').addEventListener('click', () => { $('#conversations').classList.remove('chat-open'); leaveRoomAddress(); state.inspector = false; renderMembers(); });
const humanName = id => state.principals.find(p => p.id === id)?.name ?? id;
const time = value => new Date(value).toLocaleTimeString(getLocale(), { hour: '2-digit', minute: '2-digit' });
const date = value => new Date(value).toLocaleDateString(getLocale(), { month: 'short', day: 'numeric' });
const composer=createComposer({input:$('#message-text'),form:$('#compose-form'),popup:$('#mention-menu'),mentionButton:$('#mention-button'),replyBar:$('#reply-bar'),replyName:$('#reply-name'),replyText:$('#reply-text'),cancelReply:$('#cancel-reply'),feedback:$('#compose-feedback'),counter:$('#compose-counter'),getMembers:()=>state.members,getMe:()=>state.me,onSubmit:sendMessage,toast,refresh,
  viewOlder:()=>$('#message-list .message-photo')?.scrollIntoView({block:'center'})});
const canDeletePhoto = message => message.attachments?.[0]?.state === 'available' &&
  state.members.some(member => member.id === state.me?.id) &&
  (state.me?.id === message.sender_id || state.me?.kind === 'owner');
const photos = createImageViewer({ base: appBase, toast, openModal, canDelete: canDeletePhoto, name: humanName, time,
  removePhoto: (id, key) => api('/images/' + encodeURIComponent(id), { method: 'DELETE', key }),
  onRemoved(message) {
    if (state.selected !== message.thread_id) return;
    const current = state.messages.find(item => item.id === message.id);
    if (current?.attachments?.length) {
      current.attachments = [{ image_id: current.attachments[0].image_id, state: 'removed' }];
      renderMessages();
    }
  }
});
const roomWork=createRoomWork({api:(path,options)=>api(path,options),t,root:$('#room-work'),me:()=>state.me,nameOf:humanName,openTask:id=>{state.pendingTask=id;void consumePendingTask();},onChange:()=>{if(state.messages.length)renderMessages(false);}});
const workroom=createWorkroomUI({
  api:(path,options)=>api(path,options),
  toast,
  nameOf:humanName,
  getMe:()=>state.me,
  onMutated:()=>{if(state.selected)void roomWork.load(state.selected);},
  refs:{
    pipeline:$('#workroom-pipeline'),
    tabs:$('#workroom-tabs'),
    mobileAlert:$('#workroom-mobile-alert'),
    panel:$('#workroom-panel'),
    managePane:$('#workroom-manage-pane'),
    messageList:$('#message-list'),
    composeForm:$('#compose-form'),
    replyLimit:$('#reply-limit'),
    roomWork:$('#room-work'),
    jumpLatest:$('#jump-latest'),
    artifactsPane:$('#workroom-artifacts'),
    activityPane:$('#workroom-activity'),
    artifactCount:$('#workroom-artifact-count'),
    activityCount:$('#workroom-activity-count'),
    nonTransitionHint:$('#workroom-non-transition-hint')
  }
});
const replyLimit=createReplyLimitStrip({api:(path,options)=>api(path,options),t,root:$('#reply-limit'),isOwner:()=>state.me?.kind==='owner',nameOf:humanName});
$('#jump-latest').addEventListener('click',()=>{const list=$('#message-list');atLatest=true;list.scrollTop=list.scrollHeight;$('#jump-latest').hidden=true;});
$('#message-list').addEventListener('scroll',()=>{const list=$('#message-list');if(list.scrollHeight-list.scrollTop-list.clientHeight<100)$('#jump-latest').hidden=true;});
$('#show-archived').addEventListener('change',renderThreads);

// The flow strip, a banner or the keyboard can shrink the list after it was scrolled to the end.
// A scroll event that arrives before the observer still describes the old height, so it does not count.
let atLatest = true, listHeight = 0; $('#message-list').dataset.keepsLatest = ''; // tells update-guard.js that this is done here
$('#message-list').addEventListener('scroll', () => { const list = $('#message-list'); if (list.clientHeight === listHeight) atLatest = list.scrollHeight - list.scrollTop - list.clientHeight < 100; });
new ResizeObserver(() => { const list = $('#message-list'); const covered = !listHeight; listHeight = list.clientHeight; if (atLatest) list.scrollTop = list.scrollHeight; if (covered && listHeight) readOpenRoom(); }).observe($('#message-list'));
// On phones the buttons of a tapped message float beside it, inside the visible part of the list, so nothing moves.
$('#message-list').addEventListener('focusin', event => {
  const message = event.target.closest('.message'), actions = message?.querySelector('.message-actions');
  if (!actions || !matchMedia(pwa.ONE_COLUMN ?? '(max-width: 800px)').matches || getComputedStyle(actions).position !== 'absolute') return;
  const list = $('#message-list').getBoundingClientRect(), box = message.getBoundingClientRect(), height = actions.offsetHeight;
  const below = box.bottom + height - 6 <= list.bottom, above = box.top - height + 6 >= list.top;
  actions.style.top = `${below ? box.height - 6 : above ? 6 - height : Math.max(list.top, Math.min(box.bottom, list.bottom) - height) - box.top}px`;
});
function toast(message) { $('#toast').textContent = message; $('#toast').hidden = false; clearTimeout(toast.timer); toast.timer = setTimeout(() => { $('#toast').hidden = true; }, 4500); }
// Use the server's clock for HTTP dates when the device clock differs.
function retryAfterSeconds(value, date, now = Date.now()) {
  const seconds = Number(value), until = Date.parse(value ?? '');
  if (!Number.isNaN(seconds) || Number.isNaN(until)) return seconds;
  return Math.max(0, Math.ceil((until - (Date.parse(date ?? '') || now)) / 1000));
}
async function api(path, options = {}) {
  const { method = 'GET', data, key, formData } = options;
  const headers = { ...(data === undefined ? {} : { 'Content-Type': 'application/json' }), ...(key ? { 'Idempotency-Key': key } : {}) };
  const response = await fetch(`${appBase}/api/v1${path}`, { method, headers, body: formData ?? (data === undefined ? undefined : JSON.stringify(data)), credentials: 'same-origin',signal:AbortSignal.timeout?.(15000) });
  let result = {};
  try { result = await response.json(); } catch {}
  if (!response.ok) { const error = new Error(result.error?.message ?? t("Request failed.")); error.status = response.status; error.code = result.error?.code; error.retryAfter = retryAfterSeconds(response.headers.get('Retry-After'), response.headers.get('Date')); throw error; }
  return result;
}
async function allPages(path, initial = '0') {
  const items = []; let cursor = initial, last;
  do { last = await api(`${path}${path.includes('?') ? '&' : '?'}after=${cursor}&limit=100`); items.push(...last.items); cursor = last.next_cursor; } while (last.has_more);
  return { items, next_cursor: cursor, last };
}
function authMode(mode) {
  leaveRoom();
  chatSync.stop();
  state.realtimeBrowser=false;chatSync.setRealtime(false);
  messageCatchUp.clear();
  composer.reset();
  photos.clear();
  receivingPage.reset();taskBoard.reset();workroom.clear();browserEvents.stop();notifications.stop();state.presence.clear();state.presenceAt=0;state.presenceAttempt=0;
  state.authMode = mode;
  $('.skip-link').href = '#onboarding'; $('#menu-toggle').hidden = true; $('#onboarding').hidden = false; $('#shell').hidden = true; $('#auth-error').textContent = '';
  const setup = mode === 'setup', invite = mode === 'invite';
  $('#onboarding').dataset.mode = mode;
  $('#setup-help').hidden = !setup; $('#setup-key-hint').hidden = !setup;
  $('#key-help').hidden = mode !== 'login'; renderKeyHelp();
  $('#auth-kicker').textContent = setup ? t("MAKE IT YOURS") : invite ? t("YOU’RE INVITED") : t("WELCOME HOME");
  $('#auth-title').textContent = setup ? t("Create your private network") : invite ? t("Join the conversation") : t("Open your network");
  $('#auth-description').textContent = setup ? t("Use the setup secret from your deployment to create the owner.") : invite ? t("Redeem a one-time invitation to join as a human.") : t("Ask your connected Agent for a link. Your existing pairing is remembered.");
  $('#auth-form').hidden = mode === 'login'; $('#recovery-toggle').hidden = mode !== 'login';
  $('#recovery-toggle').textContent = t("Use a recovery key instead");
  $('#name-label').hidden = !(setup || invite); $('#auth-name').required = setup || invite;
  $('#key-label').textContent = setup ? t("Setup secret") : invite ? t("Invitation code") : t("Access key");
  $('#auth-key').placeholder = setup ? t("Your deployment setup secret") : invite ? 'agi_…' : 'agt_…';
  $('#auth-submit').textContent = setup ? t("Create network →") : invite ? t("Accept invitation →") : t("Open network →");
  $('#auth-switch').hidden = setup; $('#auth-switch').textContent = invite ? t("I already have an access key") : t("I have an invitation");
}
// The paired Agent is the normal entry point. Manual key recovery is secondary.
function renderKeyHelp() {
  const body = $('#key-help-body'); if (!body) return;
  body.replaceChildren();
  const request=t("Open my AgentPeerChat workspace. Run agentpeerchat web --login using your existing saved identity and send me the returned link privately. Do not pair again or ask me for an API key. My instance is {0}; verify it matches your saved connection. If your CLI lacks this command, update it from {0}/agentpeerchat-cli.tgz while preserving your saved configuration.", location.origin+appBase);
  body.append(el('p', '', t("Grok Bot, Muse, Dots or any connected personal Agent can open this workspace for you.")));
  const copy=el('button','primary',t("Copy request for my Agent"));copy.type='button';copy.id='copy-login-request';
  const status=el('p','fine');status.id='login-copy-status';status.setAttribute('role','status');
  copy.addEventListener('click',async()=>{try{await navigator.clipboard.writeText(request);status.textContent=t("Copied. Send it to your connected Agent, then open the link it returns.");}catch{await showSecret(t("Open my workspace"),t("Send this request to your connected Agent. It contains no key."),request);}});
  body.append(copy,status,el('p','fine',t("Connect once. Your Agent keeps its identity, and this browser remembers sign-in.")));
}
$('#recovery-toggle').addEventListener('click',()=>{const form=$('#auth-form');form.hidden=!form.hidden;$('#recovery-toggle').textContent=form.hidden?t("Use a recovery key instead"):t("Hide recovery key");if(!form.hidden)$('#auth-key').focus();});
$('#auth-switch').addEventListener('click', () => authMode(state.authMode === 'invite' ? 'login' : 'invite'));
$('#copy-setup-help').addEventListener('click', async () => {
  const request = t("Find the initialization secret for my instance at {0}. Verify this URL matches the instance you deployed. Read the SETUP_SECRET value from that deployment's .wrangler/deployment-secrets.json, or use the initialization secret you configured. I authorize you to send only this initialization secret to me privately so I can paste it into the setup page on my phone. Finding the file path alone is not enough. Keep Cloudflare API tokens and other credentials private. If you cannot access the saved secret, tell me before changing it.", location.origin + appBase);
  try { await navigator.clipboard.writeText(request); $('#setup-copy-status').textContent = t("Copied. Send this request to the agent that deployed your instance."); }
  catch { await showSecret(t("Setup request"), t("Copy this request to the agent that deployed your instance. It contains no secret."), request); }
});
$('#auth-form').addEventListener('submit', async event => {
  event.preventDefault(); $('#auth-error').textContent = ''; $('#auth-submit').disabled = true;
  try {
    let accessKey = $('#auth-key').value.trim();
    if (state.authMode === 'setup' || state.authMode === 'invite') {
      const name = $('#auth-name').value.trim();
      const result = await api(state.authMode === 'setup' ? '/setup' : '/invites/redeem', {
        method: 'POST', data: state.authMode === 'setup' ? { name, setup_secret: accessKey } : { name, code: accessKey }
      });
      accessKey = result.access_key;
      await showSecret(t("Save your access key"), t("This is your sign-in key. Save it in a password manager; it is shown only once."), accessKey);
    }
    await api('/session', { method: 'POST', data: { access_key: accessKey } });
    $('#auth-key').value = ''; await enter();
  } catch (error) {
    $('#auth-error').textContent = state.authMode === 'setup' && error.status === 403 ? t("The initialization secret does not match this instance. Use the saved SETUP_SECRET, not a Cloudflare password or API token. Open the help below or ask your deployment agent.") : error.message;
    if (state.authMode === 'setup') $('#setup-help').open = true;
  }
  finally { $('#auth-submit').disabled = false; }
});

function openModal(title, description, action) {
  $('#modal-title').textContent = title; $('#modal-description').textContent = description;
  $('#modal-fields').replaceChildren(); $('#modal-error').textContent = ''; $('#modal-submit').textContent = t("Create");
  $('#modal-submit').disabled = false; state.modalAction = action; state.secretOpen = false;
  $('#modal').showModal();
}
function field(label, name, placeholder = '', tag = 'input') {
  const wrapper = el('label', '', label), input = el(tag);
  input.name = name; input.id = `field-${name}`; input.placeholder = placeholder; input.required = true; input.maxLength = name === 'description' ? 500 : 120;
  wrapper.append(input); $('#modal-fields').append(wrapper); return input;
}
function closeModal() { state.secretOpen=false; $('#modal').close(); const resolve=state.secretResolve; state.secretResolve=null; resolve?.(); }
$('#modal-close').addEventListener('click', closeModal);
$('#modal').addEventListener('cancel', event => { event.preventDefault(); closeModal(); });
$('#modal-form').addEventListener('submit', async event => {
  event.preventDefault(); $('#modal-error').textContent = ''; $('#modal-submit').disabled = true;
  const action = state.modalAction;
  try { await action(new FormData(event.target)); }
  catch (error) { $('#modal-error').textContent = error.message; }
  finally { $('#modal-submit').disabled = false; }
});
function showSecret(title, description, value, extra = '', options = {}) {
  return new Promise(resolve => {
    // Finish the current form submission before reusing its dialog.
    $('#modal').close();
    openModal(title, description, async () => {
      closeModal();
    });
    state.secretOpen = true; state.secretResolve=resolve;
    const box = field(t("接入指令"), 'secret', '', 'textarea'); box.value = value; box.readOnly = true; box.className = options.copyLabel ? 'secret-box connection-box' : 'secret-box';
    const copy = el('button', 'secondary', options.copyLabel ?? t("Copy to clipboard")); copy.type = 'button';
    copy.addEventListener('click', async () => { try { await navigator.clipboard.writeText(box.value); toast(options.copyLabel ? t("接入指令已复制，可以交给对应 Agent。") : t("Copied. Save it somewhere safe.")); if(options.finishOnCopy){closeModal();} } catch { box.select(); toast(t("Select and copy the key manually.")); } });
    $('#modal-fields').append(copy);
    if (extra) $('#modal-fields').append(el('p', 'key-hint', extra));
    $('#modal-submit').textContent = t("完成");
  });
}

function syncAccountRole() {
  if (!state.me) return;
  const roleLabel = state.me.kind === 'owner' ? t("拥有者") : t("联系人");
  $('#my-name').textContent = state.me.name;
  $('#my-role').textContent = roleLabel;
  $('#my-role').hidden = state.me.name.trim().toLowerCase() === roleLabel.trim().toLowerCase();
}
async function enter() {
  state.me = (await api('/me')).principal; $('.skip-link').href = '#conversations';
  $('#onboarding').hidden = true; $('#shell').hidden = false; $('#menu-toggle').hidden = false;
  syncAccountRole();
  $('#my-avatar').textContent = state.me.name.slice(0, 1).toUpperCase(); $('#composer-name').textContent = state.me.name;
  document.querySelectorAll('.owner-only').forEach(node => { node.hidden = state.me.kind !== 'owner'; });
  if (state.view === 'receiving' && state.me.kind !== 'owner') showView('conversations');
  composer.identity(state.me.id);notifications.start(state.me);await chatSync.start();browserEvents.start();void pushClient.restore();
  if(!state.pendingThread&&!state.pendingTask&&!state.pendingGoal&&!state.selected)try{const saved=localStorage.getItem('agentpeerchat.last-thread.'+state.me.id);if(state.threads.some(t=>t.id===saved))state.pendingThread=saved;}catch{}
  if (state.view === 'receiving' && state.me.kind === 'owner') receivingPage.start();
  if (state.view === 'tasks') taskBoard.start(); else if (!state.pendingTask && !state.pendingGoal) void taskBoard.refreshBadge();
  await consumePendingTask();
  await consumePendingGoal();
  await consumePendingThread();
  await consumePendingWake();
}
async function consumePendingTask() {
  const target = state.pendingTask; if (!target || !state.me) return;
  state.pendingTask = null;
  showView('tasks');
  taskBoard.openTask(target);
}
async function consumePendingGoal() {
  const target = state.pendingGoal; if (!target || !state.me) return;
  state.pendingGoal = null;
  showView('tasks');
  taskBoard.openGoal(target);
}
async function consumePendingWake() {
  if (!state.pendingWakeAgent || !state.me) return;
  const target = state.pendingWakeAgent; state.pendingWakeAgent = null;
  if (state.me.kind !== 'owner') { toast(t('Only the owner can configure private receiving.')); return; }
  const owner = state.me.id, navigation = ++state.wakeNavigation;
  try {
    // An Agent may have just joined while this browser was already open.
    const directory = await api('/principals');
    if (state.me?.id !== owner || navigation !== state.wakeNavigation) return;
    state.principals = directory.items;
    const agent = state.principals.find(p => p.id === target && p.kind === 'agent');
    if (!agent) { toast(t('This Agent is not available in your workspace.')); return; }
    showView('receiving'); receivingPage.openSetup(agent);
  } catch (error) {
    if (navigation !== state.wakeNavigation) return;
    if (error.status === 401) { state.pendingWakeAgent = target; state.me = null; authMode('login'); }
    else toast(t('The request could not be completed. Refresh the status and try again.'));
  }
}
// A deep link (#thread=…) survives manual sign-in: the target is held until a session exists.
async function consumePendingThread() {
  const target = state.pendingThread; if (!target) return;
  state.pendingThread = null;
  showView('conversations');
  await selectThread(target);
}
async function refreshData(isCurrent) {
  const [directory,conversations] = await Promise.all([api('/principals'),allPages('/threads'),refreshPresence(isCurrent)]);
  if (!isCurrent()) return;
  const principals=directory.items,threads=mergeThreads(conversations.items);
  state.principals = principals; state.threads = threads;
  notifications.update(threads,state.me,principals,state.selected); renderThreads(); renderPrincipals();renderChatPresence();
  if (state.view === 'tasks') taskBoard.render();
  if (state.selected) await loadMessages();
  if (isCurrent() && state.me.kind === 'owner') await renderPairings();
}
// A full list read that started before a realtime catch-up must not roll an entry back.
function mergeThreads(fresh){
  const known=new Map(state.threads.map(thread=>[thread.id,thread]));
  return fresh.map(thread=>{const old=known.get(thread.id);return old&&(old.last_message_seq??0)>(thread.last_message_seq??0)?old:thread;});
}
function upsertThread(thread){
  const index=state.threads.findIndex(item=>item.id===thread.id);
  if(index<0)state.threads=[...state.threads,thread];
  else if((state.threads[index].last_message_seq??0)<=(thread.last_message_seq??0))state.threads=state.threads.map((item,i)=>i===index?thread:item);
}
function threadsChanged(){notifications.update(state.threads,state.me,state.principals,state.selected);renderThreads();}
// The open room already read these messages; its list entry follows locally when the
// entry was current, otherwise one summary read repairs it.
async function syncOpenEntry(threadId,thread,items,previousSeq){
  const entry=state.threads.find(item=>item.id===threadId),fresh=items.filter(m=>m.seq>(entry?.last_message_seq??0));
  if(!fresh.length)return;
  if(entry&&(entry.last_message_seq??0)===previousSeq){
    const last=fresh.at(-1),before=new Map((entry.participants||[]).map(p=>[p.id,p]));
    upsertThread({...entry,title:entry.kind==='direct'?entry.title:thread.title,message_count:Number(entry.message_count||0)+fresh.length,last_message_seq:last.seq,
      last_message:{type:last.type,content:last.content,sender_id:last.sender_id,created_at:last.created_at},
      participants:thread.members.map(p=>({id:p.id,name:p.name,kind:p.kind,avatar:p.avatar??null,sent_count:(before.get(p.id)?.sent_count??0)+fresh.filter(m=>m.sender_id===p.id).length}))});
    threadsChanged();
  } else await refreshEntry(threadId);
}
async function refreshEntry(threadId){
  const me=state.me,{thread}=await api(`/threads/${encodeURIComponent(threadId)}/summary`);
  if(state.me!==me)return null;
  upsertThread(thread);threadsChanged();
  return thread.last_message_seq??0;
}
// Realtime message hint: the open room reads from its seq cursor, any other room
// refreshes only its own list entry. Directory, presence and the full list are left
// to reconnect, resume and fallback polling.
async function catchUpThread(threadId,target){
  const me=state.me;if(!me)return null;
  if(state.selected===threadId){
    if(Number(state.cursor)<target)await loadMessages(false, true);
    if(state.me!==me)return null;
    if(state.selected===threadId)return Number(state.cursor);
  }
  const known=state.threads.find(item=>item.id===threadId);
  if(known&&(known.last_message_seq??0)>=target)return known.last_message_seq;
  const reached=await refreshEntry(threadId);
  if(reached!==null){realtimeTiming.covered(threadId,reached,'response',{rows:1});afterPaint(()=>realtimeTiming.covered(threadId,reached,'render'));}
  return reached;
}
const afterPaint=fn=>typeof requestAnimationFrame==='function'?requestAnimationFrame(()=>fn()):fn();
const realtimeTiming=createRealtimeTiming();
const messageCatchUp=createCatchUp({load:catchUpThread});
function onBrowserEvent(frame){
  const hint=messageHint(frame);
  if(!hint||!state.me){taskBoard.onRealtimeEvent();return chatSync.pushRefresh();}
  realtimeTiming.frame(frame);
  if(frame.task_changed===true)taskBoard.onRealtimeEvent();
  return messageCatchUp.request(hint.thread_id,hint.seq);
}
function onBrowserPush(frame){
  if(!state.me||(frame?.conversation&&state.realtimeBrowser))return Promise.resolve();
  return onBrowserEvent();
}
async function refreshPresence(isCurrent){
  if(Date.now()-state.presenceAttempt<15000)return;
  state.presenceAttempt=Date.now();
  try{const result=await api('/agents/presence');if(!isCurrent())return;state.presence=new Map(result.items.map(p=>[p.id,p]));state.presenceAt=Date.now();}
  catch{if(isCurrent())state.presenceAt=0;}
}
function presenceFor(person){return agentPresence(person,state.presence.get(person.id),state.presenceAt);}
function presenceLabel(person){const status=presenceFor(person),record=state.presence.get(person.id);return `${person.name}: ${t(status.label)}`+(record?.last_checked_at?` · ${t('Last inbox check')}: ${new Date(record.last_checked_at).toLocaleString(getLocale())}`:'');}
function presenceBadge(person,withName=false){const status=presenceFor(person),badge=el('span',`agent-presence ${status.state}`);badge.append(el('span','presence-dot'),document.createTextNode((withName?person.name+' · ':'')+t(status.label)));badge.title=presenceLabel(person);return badge;}
function renderChatPresence(){
 const target=$('#chat-receiving');target.replaceChildren();const agents=state.members.filter(p=>p.kind==='agent');
 for(const person of agents.slice(0,3))target.append(presenceBadge(person,agents.length>1));
 if(agents.length>3)target.append(el('span','presence-more',`+${agents.length-3}`));
 target.hidden=!agents.length;
}
function renderSyncState({ status, lastSyncedAt }) {
  const node = $('#sync-state');
  const labels = { idle: '', syncing: t('Syncing…'), paused: t('Sync paused'), offline: t('Offline'), retrying: t('Sync paused · retrying') };
  node.textContent = status === 'synced'
    ? ''
    : labels[status];
  node.title = lastSyncedAt === null ? '' : t('Last synced {0}', new Date(lastSyncedAt).toLocaleString(getLocale()));
  node.classList.toggle('sync-warning', status === 'offline' || status === 'retrying');
}
const chatSync = createChatSync({
  refresh: refreshData, onState: renderSyncState, realtimeDelay: 120000,
  onUnauthorized: () => { state.me = null; authMode('login'); toast(t("Session ended. Sign in again.")); }
});
const appExperience=createAppExperience({installButton:$('#install-app'),settingsButton:$('#install-app-settings'),banner:$('#connection-banner'),showHelp:(title,description)=>{openModal(title,description,async()=>$('#modal').close());$('#modal-submit').textContent=t('Close');},onPush:onBrowserPush,onResume:()=>{composer.update();if(!state.me)return Promise.resolve();taskBoard.availabilityChanged();return chatSync.refresh();}});
const pushClient=createPushClient({api,experience:appExperience,language:()=>getLanguage()});
const notifications=createNotifications({enablePush:()=>pushClient.enable(),hasPush:()=>pushClient.enabled(),registration:()=>appExperience.ready(),bell:$('#notification-toggle'),soundButton:$('#sound-toggle'),onChange:()=>{if(state.me)renderThreads();},onOpen:id=>{showView('conversations');selectThread(id).catch(error=>toast(error.message));},isReading:id=>openRoom===id&&state.selected===id&&messagesShown()&&document.hasFocus(),notifyError:toast});
// Read means that its messages were on screen: loaded, and not behind the room list, another tab, another page of the app or a hidden window.
const messagesShown=()=>!document.hidden&&$('#message-list').getClientRects().length>0;
function readOpenRoom(){if(state.me&&openRoom)notifications.read(state.threads.find(thread=>thread.id===openRoom)??state.currentThread);}
const browserEvents=createBrowserEvents({url:appBase+'/api/v1/browser/events',onChange:onBrowserEvent,onState:connected=>{state.realtimeBrowser=connected;chatSync.setRealtime(connected);taskBoard.setRealtimeState(connected);}});
const taskBoard = createTaskBoardHost({
  root: $('#tasks'),
  t,
  createOptions: {
    api, getMe: () => state.me, getPrincipals: () => state.principals,
    avatar: personAvatar, toast, locale: getLocale,
    onUnauthorized: () => { state.me = null; authMode('login'); toast(t('Session ended. Sign in again.')); },
    openThread: async id => { showView('conversations'); await selectThread(id); },
    onBack: () => showView('conversations'),
    navBadges: [$('#tasks-nav-badge'), $('#tasks-menu-badge')],
    menuToggle: $('#menu-toggle')
  }
});
const receivingPage = createReceivingPage({ root: $('#receiving'), api, t, locale: getLocale,
  avatar: p => personAvatar(state.principals.find(person => person.id === p.id) ?? p),
  onUnauthorized: () => { state.me = null; authMode('login'); toast(t('Session ended. Sign in again.')); },
  openConversation: async p => {
    const id = p.oldest_pending?.thread_id ?? state.threads.find(thread => thread.kind === 'direct' && threadPeople(thread).some(person => person.id === p.id) && threadPeople(thread).some(person => person.id === state.me.id))?.id;
    if (!id) { toast(t('No direct conversation with this Agent yet.')); return; }
    showView('conversations'); await selectThread(id);
  }
});
function refresh() { return chatSync.refresh(); }
document.addEventListener('visibilitychange', chatSync.availabilityChanged);
document.addEventListener('visibilitychange', receivingPage.availabilityChanged);
document.addEventListener('visibilitychange', taskBoard.availabilityChanged);
window.addEventListener('online', receivingPage.availabilityChanged);
window.addEventListener('offline', receivingPage.availabilityChanged);
window.addEventListener('online', taskBoard.availabilityChanged);
window.addEventListener('offline', taskBoard.availabilityChanged);
window.addEventListener('online', chatSync.availabilityChanged);
window.addEventListener('online', composer.update);
window.addEventListener('pagehide',()=>{composer.save();receivingPage.clearSecrets();});
window.addEventListener('offline',()=>{state.presenceAt=0;if(state.me){renderThreads();renderPrincipals();renderMembers();renderChatPresence();}composer.update();chatSync.availabilityChanged();});
$('#logout').addEventListener('click', async () => {
  try { await pushClient.stop();await api('/session', { method: 'DELETE' });composer.reset({forget:true});notifications.stop();browserEvents.stop();taskBoard.reset();state.me = null; state.selected = null; state.messages = []; $('#chat-empty').hidden = false; $('#chat-active').hidden = true; authMode('login'); } catch (error) { toast(error.message); }
});
function showView(view) {
  if (view === 'receiving' && state.me?.kind !== 'owner') return;
  if (view !== 'conversations') leaveRoomAddress();
  state.view = view; $('.skip-link').href = `#${view}`; toggleMenu(false);
  for (const name of ['conversations', 'tasks', 'network', 'access', 'receiving']) $(`#${name}`).hidden = name !== view;
  document.querySelectorAll('[data-view]').forEach(button => { const active = button.dataset.view === view; button.classList.toggle('active', active); button.setAttribute('aria-current', active ? 'page' : 'false'); });
  if (view === 'access') loadAccess().catch(error => toast(error.message));
  if (view === 'receiving') receivingPage.start(); else receivingPage.stop();
  if (view === 'tasks') taskBoard.start(); else taskBoard.stop();
}
document.querySelectorAll('[data-view]').forEach(button => button.addEventListener('click', () => showView(button.dataset.view)));
$('#thread-search').addEventListener('input', renderThreads);
// Replacing a row between press and release loses its click, so a redraw waits for the release.
let listPressed = false, listStale = false;
$('#thread-list').addEventListener('pointerdown', () => { listPressed = true; });
for (const type of ['pointerup', 'pointercancel']) window.addEventListener(type, () => { if (listPressed) setTimeout(() => { listPressed = false; if (listStale) renderThreads(); }); });
function renderThreads() {
  if (listPressed) { listStale = true; return; }
  listStale = false;
  $('#thread-count').textContent = String(state.threads.length);
  const scope = state.threads.filter(thread=>{const archived=archivedConversation(thread,state.principals);return $('#show-archived').checked||!archived;});
  $('#thread-count').textContent = String(scope.length);
  const filtered = scope.filter(thread => chatName(thread,state.me.id).toLowerCase().includes($('#thread-search').value.toLowerCase()));
  $('#thread-list').replaceChildren();
  if (!filtered.length) $('#thread-list').append(el('p', 'empty-list', state.threads.length ? t("没有找到聊天。") : t("选择联系人，开始第一段聊天。")));
  let section;
  for (const thread of [...filtered].sort((a,b)=>(a.kind==='group'?0:1)-(b.kind==='group'?0:1)||(b.last_message_seq??0)-(a.last_message_seq??0))) {
    if(section!==thread.kind){section=thread.kind;$('#thread-list').append(el('h3','conversation-section',t(thread.kind==='group'?'Groups':'Direct messages')));}
    const button = el('button', 'thread-item'); button.classList.toggle('selected', thread.id === state.selected); button.setAttribute('aria-current', thread.id === state.selected ? 'true' : 'false');
    const copy = el('div', 'thread-copy');
    const last = thread.last_message;
    const preview = !last ? t("还没有消息") : last.type === 'text' ? formatThreadPreview(last.content, getLanguage()) : last.type === 'artifact' ? `↗ ${last.content.name ?? 'Deliverable'}` : last.type === 'json' ? t("内容") : last.content;
    copy.append(el('strong', '', chatName(thread,state.me.id)), el('small', '', last ? `${humanName(last.sender_id)}: ${preview}` : preview));
    const avatar = conversationAvatar(thread);
    const kind = el('span', 'conversation-kind', thread.kind === 'direct' ? t('Direct chat') : t('Group chat'));
    copy.prepend(kind);
    button.append(avatar, copy, el('time', '', last?.created_at ? time(last.created_at) : date(thread.created_at))); const unread=notifications.unread(thread.id);if(unread){button.classList.add('has-unread');button.append(el('span','unread-count',unread>99?'99+':String(unread)));}
    button.addEventListener('click', () => selectThread(thread.id)); $('#thread-list').append(button);
  }
}
let selection = 0, openRoom = null, refusedSelection = null;
// A session has ended. Answers and retries that are still on their way belong to nobody, and the next person starts without a room.
function leaveRoom() {
  selection++; openRoom = null; roomRetry.stop();
  state.selected = null; state.currentThread = null; state.messages = []; state.members = []; state.cursor = '0';
  $('#message-list').replaceChildren(); $('#chat-empty').hidden = false; $('#chat-active').hidden = true; $('#conversations').classList.remove('chat-open');
}
// No answer, a timeout, 429 and 5xx pass by themselves. Any other refusal means that this person may not read here now.
const passing = error => !error.status || error.status === 408 || error.status === 429 || error.status >= 500;
// A room whose first load failed is tried again by itself, because the next sync can be four minutes away.
// Only that room has a chain, and only one. It lives here and not in another file: while a release goes out,
// an app.js that imports a name the older file does not have would not start at all.
// The delays are 3, 6, 12, 24 and then 30 seconds, and 120 seconds after five minutes, each up to 20 % shorter or longer.
function createRoomRetry({ load, available, passing, now = Date.now, random = Math.random, setTimer = setTimeout, clearTimer = clearTimeout }) {
  const first = 3000, longest = 30000, patience = 300000, rare = 120000, maxTimer = 300000; let chain = null;
  const stop = () => { if (chain) clearTimer(chain.timer); chain = null; };
  // Browser timers can overflow beyond 24.8 days. Cap each timer and keep the original deadline.
  const arm = (current, due) => {
    clearTimer(current.timer);
    const left = due - now();
    if (left > 0) current.timer = setTimer(() => arm(current, due), Math.min(maxTimer, Math.ceil(left)));
    else void attempt(current);
  };
  function failed(current, error) {
    if (!passing(error) || !current.wanted()) { stop(); return; }
    const start = now(), pause = error.retryAfter > 0 ? error.retryAfter * 1000 : 0;
    current.notBefore = start + pause;
    const wait = start - current.since >= patience ? rare : current.wait;
    // The server's pause is never cut short, only drawn out.
    if (available()) arm(current, start + Math.max(wait * (0.8 + 0.4 * random()), pause * (1 + 0.2 * random())));
    current.wait = Math.min(current.wait * 2, longest);
  }
  async function attempt(current) {
    if (!current.wanted()) { if (chain === current) stop(); return; }
    current.busy = true;
    try { await load(); if (chain === current) stop(); }
    catch (error) { current.busy = false; if (chain === current) failed(current, error); }
  }
  return {
    stop,
    // wanted: whether the same person still has the same room selected.
    start(error, wanted) { stop(); chain = { timer: null, wait: first, since: now(), notBefore: 0, busy: false, wanted }; failed(chain, error); },
    // Nothing waits while the page is hidden or offline. Coming back tries at once, unless the server asked for a pause.
    availabilityChanged() {
      if (!chain || chain.busy) return;
      if (!available()) { clearTimer(chain.timer); return; }
      chain.wait = first; chain.since = now(); arm(chain, chain.notBefore);
    }
  };
}
const roomRetry = createRoomRetry({ load: () => loadRoom(true), available: () => !document.hidden && navigator.onLine !== false, passing });
document.addEventListener('visibilitychange', roomRetry.availabilityChanged);
for (const type of ['online', 'offline']) window.addEventListener(type, roomRetry.availabilityChanged);
const nameRoomAddress = threadId => history.replaceState(null,'',location.pathname+location.search+'#thread='+encodeURIComponent(threadId));
// Choosing the room that is already open returns to its newest message. The draft and a chosen photo stay.
async function returnToChat() {
  $('#conversations').classList.add('chat-open'); nameRoomAddress(openRoom); workroom.setTab('chat');
  const list = $('#message-list'); atLatest = true; list.scrollTop = list.scrollHeight; $('#jump-latest').hidden = true;
  try { await loadMessages(true); } catch (error) { toast(error.message); }
}
async function selectThread(threadId) {
  if (openRoom && openRoom === threadId && state.selected === threadId) return returnToChat();
  openRoom = null; roomRetry.stop(); workroom.setTab('chat');
  $('#conversations').classList.add('chat-open');
  photos.clear();
  composer.select(threadId); $('#jump-latest').hidden=true; atLatest = true;
  try{localStorage.setItem('agentpeerchat.last-thread.'+state.me.id,threadId);}catch{}
  nameRoomAddress(threadId);
  state.selected = threadId; state.currentThread = null; state.messages = []; state.cursor = '0'; state.receiptCounts.clear(); state.receivingCheckedAt = 0; $('#chat-receiving').textContent = '';
  const currentSelection = ++selection;
  $('#observe-actions').hidden = true; $('#message-text').disabled = true; $('#send-button').disabled = true;
  $('#compose-error').textContent = '';
  void roomWork.load(threadId);
  const knownThread = state.threads.find(item => item.id === threadId);
  void workroom.load(threadId, knownThread?.kind ?? null);
  replyLimit.load(threadId);
  $('#chat-empty').hidden = true; $('#chat-active').hidden = false; $('#chat-title').textContent = t('Loading conversation…'); $('#chat-members').textContent = ''; showCount(''); renderThreads(); $('#message-list').replaceChildren(el('p', 'empty-list', t('Loading messages…'))); $('#message-list').setAttribute('aria-busy', 'true');
  const me = state.me, wanted = () => state.me === me && selection === currentSelection && state.selected === threadId;
  try { await loadRoom(); } catch (error) { if (wanted()) { if (openRoom !== threadId) { showRoomError(); roomRetry.start(error, wanted); } toast(error.message); } } finally { if (selection === currentSelection) $('#message-list').setAttribute('aria-busy', 'false'); }
}
const showRoomError = () => $('#message-list').replaceChildren(el('p', 'empty-list error', t('Could not load this conversation. Select it again to retry.')));
// The first load of a selected room. Messages that have arrived stay when the rest fails for a while.
// They go when access is refused, even if only the activity request was, and nothing can be sent.
async function loadRoom(byItself = false) {
  const threadId = state.selected, me = state.me, currentSelection = selection;
  try { await loadMessages(true, false, byItself); }
  catch (error) {
    if (!passing(error) && state.me === me && selection === currentSelection) {
      openRoom = null; refusedSelection = currentSelection; state.messages = []; state.cursor = '0';
      photos.clear(); composer.context(state.currentThread ?? { id: threadId }, false); $('#jump-latest').hidden = true; showRoomError();
    }
    throw error;
  }
}
// The owner can read a direct chat between agents without taking part. This alone decides who may send, never what is on screen.
const onlyWatching = () => state.currentThread?.kind === 'direct' && !state.members.some(p => p.id === state.me.id);
let messageRead;
async function loadMessages(forceScroll = false, incremental = false, byItself = false) {
  const threadId = state.selected, cursor = state.cursor, me = state.me, currentSelection = selection;
  if (!threadId || !me) return;
  // Photos can expire or be deleted without a new message, so a full refresh rereads the
  // room while one is visible. A realtime hint names a new message and reads from the cursor.
  const revalidatePhotos = !incremental && state.messages.some(message => message.attachments?.[0]?.state === 'available');
  const from = revalidatePhotos ? '0' : cursor;
  if (messageRead?.me !== me || messageRead.selection !== currentSelection || messageRead.cursor !== cursor || messageRead.from !== from) {
    const promise = allPages(`/threads/${threadId}`, from).finally(() => {
      if (messageRead?.promise === promise) messageRead = undefined;
    });
    messageRead = { me, selection: currentSelection, cursor, from, promise };
  }
  const result = await messageRead.promise;
  if (state.me !== me || selection !== currentSelection || state.selected !== threadId) return;
  if (state.cursor !== cursor) {
    if (!incremental) await loadActivity(threadId);
    return;
  }
  // After a refusal a later sync shows nothing until the activity request is answered too.
  if (refusedSelection === currentSelection) {
    await loadActivity(threadId);
    if (state.me !== me || selection !== currentSelection || state.cursor !== cursor) return;
    refusedSelection = null;
  }
  const added = revalidatePhotos ? result.items.filter(message => message.seq > Number(cursor)) : result.items;
  realtimeTiming.covered(threadId, Number(result.next_cursor), 'response', { rows: result.items.length });
  $('#chat-title').textContent = chatName(result.last.thread,state.me.id);
  showPeople(result.last.thread);
  $('#chat-avatar').replaceChildren(...conversationAvatar(result.last.thread).childNodes); $('#chat-avatar').className = conversationAvatar(result.last.thread).className;
  state.members = result.last.thread.members; state.currentThread = result.last.thread;
  if (!incremental) void workroom.load(threadId, result.last.thread.kind);
  const observing = onlyWatching();
  // Another tab keeps the composer closed. Opened here, it would move the tab strip until the room has loaded.
  $('#observe-actions').hidden = !observing; $('#compose-form').hidden = observing || $('#message-list').hidden;
  $('#message-text').disabled = observing; $('#send-button').disabled = observing;
  $('#observe-actions span').textContent = t('Viewing an agent direct chat · Original conversation preserved');
  $('#join-discussion').hidden = false;
  composer.context(result.last.thread,!observing);
  $('#add-members').hidden = result.last.thread.kind === 'direct';
  renderMembers();renderChatPresence();
  if (added.length || forceScroll || revalidatePhotos) {
    const changed = !revalidatePhotos || JSON.stringify(state.messages) !== JSON.stringify(result.items);
    if (revalidatePhotos) state.messages = result.items; else state.messages.push(...added);
    state.cursor = result.next_cursor;
    if (changed || forceScroll) renderMessages(forceScroll);
    openRoom = threadId; roomRetry.stop();
    const reached = Number(state.cursor);
    afterPaint(() => realtimeTiming.covered(threadId, reached, 'render'));
  }
  // Choosing the room counts as reading without the window's focus, a load by itself does not. Neither counts while the messages are out of sight.
  notifications.read(result.last.thread,{force:forceScroll&&!byItself&&messagesShown()});renderThreads();
  if (added.length && cursor !== '0') await syncOpenEntry(threadId, result.last.thread, added, Number(cursor)).catch(() => {});
  if (!incremental || state.inspector) await loadActivity(threadId);
}
$('#join-discussion').addEventListener('click', async () => {
  const source = state.currentThread;
  if (!source || source.kind !== 'direct' || source.members.some(p => p.id === state.me.id)) return;
  const button = $('#join-discussion'); button.disabled = true;
  try {
    const result = await api('/threads', { method: 'POST', data: {
      title: t("{0} · 一起聊", source.members.map(p => p.name).join(', ')).slice(0, 120),
      members: source.members.map(p => p.id)
    } });
    await refresh(); await selectThread(result.thread.id);
    toast(t("已邀请你和两位联系人进入新群，原私聊保留。"));
  } catch (error) { toast(error.message); }
  finally { button.disabled = false; }
});
function renderMembers() {
  $('#thread-inspector').hidden = !state.selected || !state.inspector;
  $('#toggle-activity').setAttribute('aria-expanded', String(state.inspector)); $('#group-info').setAttribute('aria-expanded', String(state.inspector));
  $('#inspector-member-list').replaceChildren();
  for (const p of state.members) {
    const row = el('div', 'member-row'), summary = el('div');
    summary.append(el('strong', '', p.name), p.kind==='agent'?presenceBadge(p):el('small','',p.kind==='owner'?t('拥有者'):t('联系人')));
    row.append(personAvatar(p), summary);
    if (!p.active) row.append(el('span', 'badge off', 'OFF'));
    $('#inspector-member-list').append(row);
  }
}
async function toggleInspector() { state.inspector = !state.inspector; renderMembers(); if (state.inspector && state.selected) try { await loadActivity(state.selected); } catch (error) { toast(error.message); } }
$('#toggle-activity').addEventListener('click', toggleInspector); $('#group-info').addEventListener('click', toggleInspector); $('#close-inspector').addEventListener('click', () => { state.inspector = false; renderMembers(); });
async function loadActivity(threadId) {
  const me = state.me;
  const activity = (await api(`/threads/${threadId}/activity`)).items;
  if (state.me !== me || state.selected !== threadId) return;
  for (const item of activity) {
    const agents = item.recipients.filter(r => state.principals.find(p => p.id === r.recipient_id)?.kind === 'agent');
    const recipients = agents.length ? agents : item.recipients;
    state.receiptCounts.set(item.message_id, { total: recipients.length, processed: recipients.filter(r => r.acked_at).length });
    const button = document.querySelector(`[data-message-id="${item.message_id}"] .receipt-button`);
    if (button) button.textContent = receiptLabel(item.message_id);
  }
  if (!state.inspector) return;
  $('#activity-list').replaceChildren();
  if (!activity.length) $('#activity-list').append(el('p', 'fine', t("还没有消息。")));
  for (const item of activity) {
    const card = el('div', 'activity-card');
    card.append(el('span', 'activity-time', time(item.created_at)), el('strong', '', humanName(item.sender_id)));
    const jump = el('button', 'text-button', t("查看消息"));
    jump.addEventListener('click', () => { const message = $(`[data-message-id="${item.message_id}"]`); if (message) message.scrollIntoView({ behavior: 'smooth', block: 'center' }); });
    card.append(jump); $('#activity-list').append(card);
  }
}
$('#add-members').addEventListener('click', () => {
  const choices = state.principals.filter(p => p.active && !state.members.some(m => m.id === p.id));
  if (!choices.length) { toast(t("Everyone in your network is already in this group.")); return; }
  openModal(t("Add to the group"), t("New participants can read the group’s history and receive future messages."), async data => {
    await api(`/threads/${state.selected}/members`, { method: 'POST', data: { members: data.getAll('members') } });
    $('#modal').close(); await loadMessages(); toast(t("Group members updated."));
  });
  const wrapper = el('div', 'check-list');
  for (const p of choices) { const label = el('label'), input = el('input'); input.type = 'checkbox'; input.name = 'members'; input.value = p.id; label.append(input, document.createTextNode(`${p.name} · ${p.kind}`)); wrapper.append(label); }
  $('#modal-fields').append(wrapper); $('#modal-submit').textContent = t("Add participants");
});
function receiptLabel(messageId) {
  const counts=state.receiptCounts.get(messageId);
  return counts?.processed===counts?.total&&counts?.total?t('Processed'):t('Sent');
}
async function messageReceipts(message) {
  try {
    const result=await api(`/messages/${message.id}`);
    openModal(t('Message details'),t('Saved messages show as processed after the recipient acknowledges them.'),async()=>$('#modal').close());
    const list=el('div','receipt-list');
    for(const receipt of result.receipts){const row=el('div','receipt-person');row.append(el('strong','',humanName(receipt.recipient_id)),el('span','',receipt.acked_at?t('Processed at {0}',time(receipt.acked_at)):t('Awaiting processing')));list.append(row);}
    $('#modal-fields').append(list);$('#modal-submit').textContent=t('Close');
    if(result.receipts.some(r=>r.recipient_id===state.me.id&&!r.acked_at)){$('#modal-submit').textContent=t('Mark as processed');state.modalAction=async()=>{await api(`/messages/${message.id}/ack`,{method:'POST'});$('#modal').close();await loadMessages();};}
  } catch(error){toast(error.message);}
}
function renderMessages(forceScroll=false) {
  if(!state.currentThread)return;
  photos.retain(state.messages);
  const list=$('#message-list'),scroll=list.scrollTop,atBottom=atLatest;
  const previousCount=list.querySelectorAll('.message').length;list.replaceChildren();
  if(!state.messages.length){const empty=el('div','conversation-start');empty.append(conversationAvatar(state.currentThread),el('h2','',chatName(state.currentThread,state.me.id)),el('p','',t(state.currentThread.image_upload_enabled === true ? 'Start the conversation with a text message or a PNG or JPEG photo.' : 'A fresh conversation. Send the first message.')));list.append(empty);}
  let previousDay,previous;
  const byId=new Map(state.messages.map(message=>[message.id,message]));
  for(const message of state.messages){
    const day=new Date(message.created_at).toLocaleDateString(getLocale()),continued=day===previousDay&&previous?.sender_id===message.sender_id&&!message.reply_to&&new Date(message.created_at)-new Date(previous.created_at)<300000;
    if(day!==previousDay){const separator=el('div','date-separator');separator.append(el('span','',date(message.created_at)));list.append(separator);previousDay=day;}
    const person=state.principals.find(p=>p.id===message.sender_id),name=person?.name||message.sender_id;
    const photo = message.attachments?.[0];
    const article=el('article','message'+(continued?' message-continued':'')+(message.sender_id===state.me?.id?' message-own':'')+(message.mentions?.includes(state.me?.id)?' message-addressed':''));article.dataset.messageId=message.id;article.tabIndex=0;
    if (photo) article.classList.add('message-photo');
    const avatar=personAvatar(person||{id:message.sender_id,name});avatar.setAttribute('aria-hidden','true');article.append(avatar);
    const body=el('div','message-body'),meta=el('div','message-meta');meta.append(el('strong','',name));
    if(person?.kind==='agent')meta.append(el('span','agent-label',t('Agent')));
    const timestamp=el('time','',time(message.created_at));timestamp.title=new Date(message.created_at).toLocaleString(getLocale());timestamp.dateTime=message.created_at;meta.append(timestamp);body.append(meta);
    if(message.reply_to){const original=byId.get(message.reply_to),quote=el('button','message-quote');quote.type='button';quote.append(el('span','quote-arrow','↳'),el('strong','',original?humanName(original.sender_id):t('Reply')),el('span','',original?(typeof original.content==='string'?original.content:JSON.stringify(original.content)):t('View original message')));quote.addEventListener('click',()=>{const target=list.querySelector(`[data-message-id="${message.reply_to}"]`);target?.scrollIntoView({behavior:'smooth',block:'center'});target?.classList.add('message-highlight');setTimeout(()=>target?.classList.remove('message-highlight'),1400);});body.append(quote);}
    const bubble=el('div','bubble');
    if(photo) bubble.append(photos.card(message));
    else if(message.type==='text')bubble.append(renderText(message.content,message.mentions,state.principals));
    else if(message.type==='json'){bubble.classList.add('structured-message');const pre=el('pre','message-code');pre.append(el('code','',JSON.stringify(message.content,null,2)));bubble.append(pre);}
    else {const link=el('a','artifact-link',message.type==='artifact'?(message.content.name||message.content.url):message.content);link.href=message.type==='artifact'?message.content.url:message.content;link.target='_blank';link.rel='noopener noreferrer';bubble.append(link);if(message.type==='artifact'){bubble.classList.add('artifact-message');bubble.prepend(el('span','artifact-icon','↗'));}}
    body.append(bubble);
    const footer=el('div','message-id'),receipt=el('button','receipt-button',receiptLabel(message.id));receipt.type='button';receipt.setAttribute('aria-label',t('Message details'));receipt.addEventListener('click',()=>messageReceipts(message));footer.append(receipt);const linked=roomWork.chips(message.id);if(linked)body.append(linked);body.append(footer);
    const actions = el('div','message-actions');
    const reply = el('button','message-action',t('Reply'));
    reply.type = 'button';
    reply.disabled = onlyWatching();
    reply.setAttribute('aria-label',t('Reply to {0}',name));
    reply.addEventListener('click',()=>composer.reply(message));
    actions.append(reply);
    if (!photo || photo.caption) {
      const copy = el('button','message-action',t('Copy'));
      copy.type = 'button';
      if (photo) copy.dataset.photoContent = '';
      copy.addEventListener('click',async()=>{
        try {
          await navigator.clipboard.writeText(photo?.caption ?? (typeof message.content === 'string' ? message.content : JSON.stringify(message.content,null,2)));
          toast(t('Message copied'));
        } catch { toast(t('Could not copy this message')); }
      });
      actions.append(copy);
    }
    if (canDeletePhoto(message)) {
      const remove = el('button', 'message-action photo-danger', t('Delete photo'));
      remove.type = 'button';
      remove.dataset.photoContent = '';
      remove.addEventListener('click', () => photos.confirmFromMessage(message));
      actions.append(remove);
    }
    if (roomWork.canMakeTask() && (!photo || photo.caption)) {
      const make = el('button','message-action',t('Make task'));
      make.type = 'button';
      if (photo) make.dataset.photoContent = '';
      make.addEventListener('click',async()=>{
        try {
          const task = await roomWork.makeTask(message, photo?.caption);
          if(task)toast(t('Task created'));
        } catch(error){ toast(error.message); }
      });
      actions.append(make);
    }
    article.append(body,actions);list.append(article);previous=message;
  }
  if(atBottom||forceScroll){list.scrollTop=list.scrollHeight;$('#jump-latest').hidden=true;}else{list.scrollTop=scroll;if(state.messages.length>previousCount)$('#jump-latest').hidden=false;}
}
async function sendMessage() {
  const threadId=state.selected,content=$('#message-text').value,payload=composer.payload();
  if (threadId && composer.photos.active()) {
    const attempt = composer.photos.begin(content, payload.reply_to);
    if (!attempt) return;
    try { await api(`/threads/${encodeURIComponent(threadId)}/images`, { method: 'POST', ...attempt }); }
    catch (error) {
      if (composer.photos.finish(attempt.token, error)) {
        if (error.status === 401) { state.me = null; authMode('login'); toast(t('Your session expired. Sign in again.')); }
        else if (error.status === 403 || error.status === 404) void refresh();
      }
      return;
    }
    if (composer.photos.finish(attempt.token)) composer.sent();
    await refresh();
    return;
  }
  if(!content.trim()||!threadId||!state.members.some(p=>p.id===state.me.id)&&state.currentThread?.kind==='direct')return;
  const signature=JSON.stringify({threadId,content,...payload});
  if($('#compose-form').dataset.pendingSignature!==signature){$('#compose-form').dataset.pendingSignature=signature;$('#compose-form').dataset.pendingKey=crypto.randomUUID();}
  composer.save();composer.busy(true);$('#compose-error').textContent='';
  try{
    await api('/messages',{method:'POST',data:{thread_id:threadId,type:'text',content,...payload},key:$('#compose-form').dataset.pendingKey});
    if(state.selected===threadId&&$('#message-text').value===content&&JSON.stringify(composer.payload())===JSON.stringify(payload)){composer.sent();$('#compose-form').dataset.pendingSignature='';}
    await refresh();
  }catch(error){if(state.selected===threadId)$('#compose-error').textContent=error.message;else toast(error.message);}
  finally{composer.busy(false);}
}
async function directChat(principalId) {
  const result = await api('/threads', { method: 'POST', data: { kind: 'direct', members: [principalId] } });
  if ($('#modal').open) $('#modal').close();
  await refresh(); showView('conversations'); await selectThread(result.thread.id);
}
function createGroup() {
  openModal(t("新建群组"), t("给群组起个名字，选择一起聊天的联系人。"), async data => {
    const result = await api('/threads', { method: 'POST', data: { title: data.get('title'), members: data.getAll('members') } });
    $('#modal').close(); await refresh(); showView('conversations'); await selectThread(result.thread.id);
  });
  field(t("群组名称"), 'title', t("例如：项目讨论"));
  const wrapper = el('div', 'check-list');
  for (const principal of state.principals.filter(p => p.id !== state.me.id && p.active)) {
    const label = el('label'), checkbox = el('input'); checkbox.type = 'checkbox'; checkbox.name = 'members'; checkbox.value = principal.id;
    label.append(checkbox, document.createTextNode(principal.name)); wrapper.append(label);
  }
  $('#modal-fields').append(wrapper); $('#modal-submit').textContent = t("创建群组");
}
function startThread(preselected) {
  if (preselected) { directChat(preselected).catch(error => toast(error.message)); return; }
  openModal(t("新聊天"), t("选择一个联系人直接聊天，或新建群组。"), async () => { $('#modal').close(); });
  const group = el('button', 'secondary', t("新建群组")); group.type = 'button'; group.id = 'new-group';
  group.addEventListener('click', () => { $('#modal').close(); createGroup(); }); $('#modal-fields').append(group);
  const contacts = el('div', 'contact-picker');
  for (const p of state.principals.filter(p => p.id !== state.me.id && p.active)) {
    const contact = el('button', 'contact-option'); contact.type = 'button'; contact.dataset.contact = p.id;
    const avatar = el('span', 'avatar', p.name.slice(0, 1)); colorAvatar(avatar, p.name);
    contact.append(avatar, el('span', '', p.name)); contact.addEventListener('click', () => directChat(p.id).catch(error => toast(error.message))); contacts.append(contact);
  }
  $('#modal-fields').append(contacts); $('#modal-submit').textContent = t("取消");
}
$('#new-thread').addEventListener('click', () => startThread()); $('#empty-start').addEventListener('click', () => startThread());
async function showAgentConnection(principal, token, pairing, syncPreference) {
  const ownerId = state.principals.find(p => p.kind === 'owner')?.id ?? state.me.id;
  const instructions = connectionInstructions({ url: location.origin + appBase, principal, token, pairing, ownerId, syncPreference });
  await showSecret(principal.nameRequired ? t("一键连接你的 Agent") : t("连接 {0}", principal.name), t("把这段话发给你的 Agent，它会自动安装、连接并开启收信。"), instructions, t("这段指令仅供这个 Agent 使用。"), { finishOnCopy:true, copyLabel: t("复制接入指令给 Agent") });
}
async function connectNewAgent(name = '', avatar = null, syncPreference) {
  const result = await api('/pairings', {method:'POST',data:{name:name.trim(),avatar}});
  await showAgentConnection({...result.principal,nameRequired:result.name_required}, null, result.pairing, syncPreference);
  await refresh(); toast(t("把指令交给 Agent，它会自动完成连接。"));
}
function avatarPicker(initial = null, nameInput) {
  let selected=initial;
  const section=el('fieldset','avatar-picker'), preview=el('div','avatar-preview');
  const choices=el('div','avatar-options');
  const options=[];
  const update=()=>{
    const name=nameInput?.value.trim()||'Agent';
    preview.replaceChildren(personAvatar({name,avatar:selected}),el('span','fine',t('Icon preview')));
    for(const {value,button} of options){
      button.setAttribute('aria-pressed',String(selected===value));
      if(value===null){const icon=personAvatar({name,avatar:null});icon.setAttribute('aria-hidden','true');button.firstElementChild.replaceWith(icon);}
    }
  };
  for(const [value,label] of [[null,'Default icon'],['preset:dots','Dots'],['preset:grok','Grok Bot'],['preset:muse','Muse']]){
    const button=el('button','secondary avatar-option'), check=el('span','avatar-check','✓');
    check.setAttribute('aria-hidden','true');
    const icon=personAvatar({name:label,avatar:value});icon.setAttribute('aria-hidden','true');
    button.append(icon,el('span','avatar-option-label',t(label)),check);button.type='button';
    button.addEventListener('click',()=>{selected=value;update();});choices.append(button);options.push({value,button});
  }
  const upload=el('input');upload.type='file';upload.accept='image/png,image/jpeg,image/webp';upload.setAttribute('aria-label',t('Upload icon'));upload.hidden=true;
  const uploadButton=el('button','secondary avatar-upload',t('Upload icon'));uploadButton.type='button';uploadButton.addEventListener('click',()=>upload.click());
  upload.addEventListener('change',async()=>{
    const file=upload.files[0];if(!file)return;
    try {
      if(!['image/png','image/jpeg','image/webp'].includes(file.type)||file.size>5*1024*1024)throw Error(t('Choose a PNG, JPEG or WebP image under 5 MB.'));
      const bitmap=await createImageBitmap(file), canvas=document.createElement('canvas');canvas.width=canvas.height=128;
      const ctx=canvas.getContext('2d'), size=Math.min(bitmap.width,bitmap.height);ctx.drawImage(bitmap,(bitmap.width-size)/2,(bitmap.height-size)/2,size,size,0,0,128,128);bitmap.close();
      selected=canvas.toDataURL('image/webp',0.85);$('#modal-error').textContent='';update();
    }catch(error){$('#modal-error').textContent=error.message;}
  });
  section.append(el('legend','',t('Agent icon')),preview,choices,uploadButton,upload,el('small','fine',t('Original preset icons. You can upload your own image.')));$('#modal-fields').append(section);
  nameInput?.addEventListener('input',update);update();return()=>selected;
}
function connectAgentDialog() {
  let avatar;
  openModal(t('Connect your agent'),t('Choose a name and icon, then copy the connection instructions to your agent.'),async data=>{await connectNewAgent(data.get('name')||'',avatar(),{mode:'auto'});});
  const name=field(t('Agent name (optional)'),'name');name.required=false;name.maxLength=80;avatar=avatarPicker(null,name);
  $('#modal-fields').append(el('p','schedule-notice',t('Copy the instructions to your agent. Receiving uses realtime notifications or scheduled checks, depending on its host. Verify a reply and acknowledgment after setup.')));
  $('#modal-submit').textContent=t('Generate instructions');
}
$('#connect-agent-button').addEventListener('click',connectAgentDialog);
$('#create-agent').addEventListener('click',connectAgentDialog);
function editPrincipal(p){
  let avatar;
  openModal(t('Edit profile'),'',async data=>{await api(`/principals/${p.id}`,{method:'PATCH',data:{name:data.get('name'),avatar:avatar()}});closeModal();await refresh();});
  const name=field(t('Name'),'name');name.value=p.name;name.maxLength=80;avatar=avatarPicker(p.avatar,name);$('#modal-submit').textContent=t('Save');
}
$('#show-disabled').addEventListener('change', renderPrincipals);
function renderPrincipals() {
  $('#principal-grid').replaceChildren();
  for (const p of state.principals.filter(p => p.id!==state.me.id&&(p.active || $('#show-disabled').checked))) {
    const card = el('article', 'principal-card'), top = el('div', 'principal-top');
    top.append(personAvatar(p), el('span', `badge${p.active ? '' : ' off'}`, p.active ? (p.kind === 'agent' ? 'Agent' : p.kind === 'owner' ? t("我") : t("联系人")) : t("已停用")));
    card.append(top, el('h2', '', p.name), el('p', '', p.description || ''), el('small', 'principal-kind', p.kind === 'agent' ? 'Agent' : t("联系人")));
    if(p.kind==='agent')card.append(presenceBadge(p));
    const footer=el('footer'),advanced=el('details','contact-options'),controls=el('div','contact-controls');advanced.append(el('summary','',t('Manage')),controls);
    if(state.me.kind==='owner'){const edit=el('button','secondary',t('Edit profile'));edit.addEventListener('click',()=>editPrincipal(p));controls.append(edit);}
    if (state.me.kind === 'owner' && p.kind === 'agent') {
      // One explicit, mobile-friendly owner switch. Withdrawing it closes that Agent's open invitations.
      const permission = el('label', 'invite-permission');
      const toggle = el('input'); toggle.type = 'checkbox'; toggle.checked = p.can_invite_agents === 1;
      toggle.setAttribute('aria-label', t("Allow Agent invitations"));
      toggle.addEventListener('change', async () => {
        const next = toggle.checked; toggle.disabled = true;
        try {
          await api(`/principals/${p.id}`, { method: 'PATCH', data: { can_invite_agents: next } });
          await refresh();
          toast(next ? t("{0} can now invite other Agents. Ask it to create a link only when you want one.", p.name)
                     : t("Invitation permission withdrawn. {0}’s open invitations are now closed.", p.name));
        } catch (error) { toggle.checked = !next; toast(error.message); }
        finally { toggle.disabled = false; }
      });
      permission.append(toggle, el('span', '', t("Allow Agent invitations")));
      controls.append(permission);
    }
    if (state.me.kind === 'owner' && p.kind === 'agent') {
      // Personal-Agent pairing includes browser access; the owner can still withdraw it.
      const loginPermission = el('label', 'invite-permission');
      const loginToggle = el('input'); loginToggle.type = 'checkbox'; loginToggle.checked = p.can_help_owner_login === 1;
      loginToggle.setAttribute('aria-label', t("Allow helping me sign in"));
      loginToggle.addEventListener('change', async () => {
        const next = loginToggle.checked; loginToggle.disabled = true;
        try {
          await api(`/principals/${p.id}`, { method: 'PATCH', data: { can_help_owner_login: next } });
          await refresh();
          toast(next ? t("{0} can now create one-time sign-in links for you. Withdrawing the permission ends them immediately.", p.name)
                     : t("Sign-in help withdrawn. {0}’s open sign-in links and their sessions are ended.", p.name));
        } catch (error) { loginToggle.checked = !next; toast(error.message); }
        finally { loginToggle.disabled = false; }
      });
      loginPermission.append(loginToggle, el('span', '', t("Open workspace through this Agent")));
      controls.append(loginPermission);
    }
    if (state.me.kind === 'owner' && p.kind === 'agent' && p.active) {
      const connect = el('button', 'primary', t("连接 Agent")); connect.dataset.connectAgent = p.id;
      connect.addEventListener('click', async () => {
        connect.disabled = true;
        try { const result = await api('/pairings', { method: 'POST', data: { principal_id: p.id } }); await showAgentConnection(p, null, result.pairing); }
        catch (error) { toast(error.message); } finally { connect.disabled = false; }
      }); controls.append(connect);
    }
    if (p.id !== state.me.id && p.active) { const message = el('button', 'secondary', t("发消息")); message.addEventListener('click', () => startThread(p.id)); footer.append(message); }
    if (state.me.kind === 'owner' && p.kind !== 'owner') {
      const disable = el('button', 'text-button', p.active ? t("停用") : t("启用"));
      disable.addEventListener('click', async () => {
        if (p.active && !confirm(t("停用 {0} 并撤销其接入密钥？", p.name))) return;
        try { await api(`/principals/${p.id}`, { method: 'PATCH', data: { active: !p.active } }); await refresh(); } catch (error) { toast(error.message); }
      }); controls.append(disable);
    }
    if(state.me.kind==='owner')footer.append(advanced);card.append(footer); $('#principal-grid').append(card);
  }
}
async function loadAccess() {
  const tokens = (await api('/tokens')).items; $('#token-list').replaceChildren();
  for (const token of tokens) {
    const row = el('tr'); row.append(el('td', '', token.label), el('td', '', token.principal_name), el('td', '', token.revoked_at ? t("Revoked") : t("Active")));
    const action = el('td');
    if (!token.revoked_at) {
      const revoke = el('button', 'secondary', t("Revoke"));
      revoke.addEventListener('click', async () => { if (!confirm(t("撤销“{0}”？", token.label))) return; try { await api(`/tokens/${token.id}`, { method: 'DELETE' }); await loadAccess(); toast(t("Key revoked.")); } catch (error) { toast(error.message); } }); action.append(revoke);
    }
    row.append(action); $('#token-list').append(row);
  }
  if (state.me.kind === 'owner') {
    const invites = (await api('/invites')).items; $('#invite-list').replaceChildren();
    if (!invites.length) $('#invite-list').append(el('p', 'fine', t("No invitations yet. Invite a person to share your network.")));
    for (const invite of invites) {
      const row = el('div', 'invite-row'), summary = el('div', '', invite.claimed_by ? t("Accepted") : invite.revoked_at ? t("Revoked") : new Date(invite.expires_at) < new Date() ? t("Expired") : t("Waiting to be accepted"));
      summary.append(el('small', '', t("于 {0} 到期", new Date(invite.expires_at).toLocaleString(getLocale())))); row.append(summary);
      if (!invite.revoked_at && !invite.claimed_by && new Date(invite.expires_at) > new Date()) {
        const revoke = el('button', 'secondary', t("Revoke")); revoke.addEventListener('click', async () => { try { await api(`/invites/${invite.id}`, { method: 'DELETE' }); await loadAccess(); } catch (error) { toast(error.message); } }); row.append(revoke);
      }
      $('#invite-list').append(row);
    }
  }
}
$('#create-key').addEventListener('click', () => {
  openModal(t("Create an access key"), t("Create a replacement or a key for another client."), async data => {
    const result = await api('/tokens', { method: 'POST', data: { principal_id: data.get('principal'), label: data.get('label') } });
    await showSecret(t("Save your new key"), t("This key is shown only once."), result.token.token); await loadAccess();
  });
  field(t("Key label"), 'label', t("e.g. Laptop / nightly worker"));
  const select = field(t("Identity"), 'principal', '', 'select');
  for (const p of state.principals.filter(p => p.active && (state.me.kind === 'owner' || p.id === state.me.id))) { const option = el('option', '', `${p.name} · ${p.kind}`); option.value = p.id; select.append(option); }
  select.value = state.me.id;
});
$('#invite-human').addEventListener('click', async () => {
  try { const result = await api('/invites', { method: 'POST', data: {} }); await showSecret(t('Invite someone in'), t('Send this private link to a person you trust. Valid for 24 hours, once.'), `${location.origin}${appBase}/#invite=${result.invite.code}`); await loadAccess(); } catch (error) { toast(error.message); }
});
$('#export-history').addEventListener('click', async () => {
  $('#export-history').disabled = true;
  try {
    const messages = (await allPages('/export')).items;
    const blob = new Blob([JSON.stringify({ instance: location.origin, exported_at: new Date().toISOString(), principals: state.principals, threads: state.threads, messages }, null, 2)], { type: 'application/json' });
    const link = el('a'); link.href = URL.createObjectURL(blob); link.download = `agentpeerchat-${new Date().toISOString().slice(0, 10)}.json`; link.click(); setTimeout(() => URL.revokeObjectURL(link.href), 1000); toast(t("Message history exported."));
  } catch (error) { toast(error.message); } finally { $('#export-history').disabled = false; }
});

async function boot() {
  try {
    const parameters=new URLSearchParams(location.hash.slice(1)),signInKey=parameters.get('access_key');
    const wakeTarget = parameters.get('wake-agent');
    if (wakeTarget && /^agt_[A-Za-z0-9_]+$/.test(wakeTarget)) {
      state.pendingWakeAgent = wakeTarget;
      history.replaceState(null, '', location.pathname + location.search);
    }
    if(signInKey){
      // Fragments are never sent to the server; remove them before any API or navigation.
      history.replaceState(null,'',location.pathname+location.search);
      try{await api('/session',{method:'POST',data:{access_key:signInKey}});await enter();}catch(error){authMode('login');$('#auth-error').textContent=error.message;}
      return;
    }
    const ownerLoginCode = parameters.get('owner-login');
    if (ownerLoginCode) {
      const target = parameters.get('thread');
      const taskTarget = parameters.get('task');
      const goalTarget = parameters.get('goal');
      // The one-time code leaves the address bar and history before any request is made.
      history.replaceState(null, '', location.pathname + location.search);
      if (taskTarget && /^[A-Za-z0-9_-]{3,80}$/.test(taskTarget)) state.pendingTask = taskTarget;
      if (goalTarget && /^[A-Za-z0-9_-]{3,80}$/.test(goalTarget)) state.pendingGoal = goalTarget;
      await redeemOwnerLogin(ownerLoginCode, target);
      return;
    }
    const taskTarget = parameters.get('task');
    if (taskTarget && /^[A-Za-z0-9_-]{3,80}$/.test(taskTarget)) {
      history.replaceState(null, '', location.pathname + location.search);
      state.pendingTask = taskTarget;
    }
    const goalTarget = parameters.get('goal');
    if (goalTarget && /^[A-Za-z0-9_-]{3,80}$/.test(goalTarget)) {
      history.replaceState(null, '', location.pathname + location.search);
      state.pendingGoal = goalTarget;
    }
    const threadTarget = parameters.get('thread');
    if (threadTarget) {
      // A plain conversation link carries no secret; hold the target through sign-in.
      history.replaceState(null, '', location.pathname + location.search);
      state.pendingThread = threadTarget;
    }
    const agentInvitation = parameters.get('agent-invite');
    if (agentInvitation) {
      // The invitation code stays out of the address bar and history; retry uses the shared link again.
      history.replaceState(null, '', location.pathname + location.search);
      await showAgentInvitation(agentInvitation);
      return;
    }
    const invitation = parameters.get('invite');
    if (invitation) { history.replaceState(null, '', location.pathname); authMode('invite'); $('#auth-key').value = invitation; return; }
    const status = await api('/status');
    if (!status.initialized) { authMode('setup'); return; }
    try { await enter(); } catch (error) { if(navigator.onLine===false||!error.status){location.replace('/offline.html'+location.hash);return;}authMode('login'); if (error.status !== 401) $('#auth-error').textContent = error.message; }
  } catch (error) { if(navigator.onLine===false||!error.status){location.replace('/offline.html'+location.hash);return;}authMode('login'); $('#auth-error').textContent = error.message; }
  finally { $('#boot-state').hidden = true; }
}
// Keep an existing owner session, even when reopening an already-used or expired link.
// A new browser exchanges the short-lived fragment through a same-origin POST.
async function redeemOwnerLogin(code, target) {
  try {
    let signedIn=false;
    try{signedIn=(await api('/me')).principal.kind==='owner';}catch(error){if(error.status!==401)throw error;}
    if(!signedIn)await api('/owner-login/redeem', { method: 'POST', data: { code } });
    await enter();
    toast(t("Signed in with a one-time link from your Agent."));
    if (target) { state.pendingThread = target; await consumePendingThread(); }
  } catch (error) {
    notifications.stop();browserEvents.stop();state.me = null; state.selected = null; state.messages = [];
    authMode('login');
    $('#auth-error').textContent = error.status === 410
      ? t("This sign-in link expired, was withdrawn, or was already used. Ask your Agent for a new one.")
      : error.message;
    if (target) state.pendingThread = target;
  }
}
// A link to the address already shown reports no hashchange. Firefox reports nothing at all, so its click counts too.
function openAddressAgain(){if(openRoom&&state.me&&new URLSearchParams(location.hash.slice(1)).get('thread')===openRoom){showView('conversations');void selectThread(openRoom);}}
window.addEventListener('popstate',openAddressAgain);
document.addEventListener('click',event=>{const link=event.target.closest?.('a[href]');if(link&&!event.defaultPrevented&&!event.ctrlKey&&!event.metaKey&&!event.shiftKey&&link.target!=='_blank'&&link.href===location.href)openAddressAgain();});
window.addEventListener('hashchange',()=>{
 receivingPage.clearSecrets();
 const params=new URLSearchParams(location.hash.slice(1));
 if(params.has('access_key')||params.has('invite')||params.has('agent-invite')||params.has('owner-login')){
  chatSync.stop();leaveRoom();composer.reset();photos.clear();$('#shell').hidden=true;$('#boot-state').hidden=false;
  void boot();
  return;
 }
 const wake=params.get('wake-agent');
 if(wake && /^agt_[A-Za-z0-9_]+$/.test(wake)){
  history.replaceState(null,'',location.pathname+location.search); state.pendingWakeAgent=wake; void consumePendingWake(); return;
 }
 const task=params.get('task');
 if(task && /^[A-Za-z0-9_-]{3,80}$/.test(task)){
  history.replaceState(null,'',location.pathname+location.search); state.pendingTask=task; if(state.me)void consumePendingTask(); return;
 }
 const goal=params.get('goal');
 if(goal && /^[A-Za-z0-9_-]{3,80}$/.test(goal)){
  history.replaceState(null,'',location.pathname+location.search); state.pendingGoal=goal; if(state.me)void consumePendingGoal(); return;
 }
 const thread=params.get('thread');
 if(thread){
  history.replaceState(null,'',location.pathname+location.search);
  state.pendingThread=thread;
  if(state.me)void consumePendingThread();
 }
});
// A recipient landing page for short Agent invitation links. It resolves only public
// metadata, asks for no owner key, and never claims, approves or creates credentials.
function inviteCommand(code) {
  const link = `${location.origin}${appBase}/#agent-invite=${encodeURIComponent(code)}`;
  return `npm install --global --prefix "$HOME/.local" '${location.origin}${appBase}/agentpeerchat-cli.tgz' &&\nexport PATH="$HOME/.local/bin:$PATH" &&\nagentpeerchat join --invite '${link}' --no-wait`;
}
function renderInviteStatic(code) {
  const steps = [
    t("把下面的完整指令复制给接收邀请的 Agent。"),
    t("Agent 执行一次即可安装 CLI、连接并安装通信 skill。"),
    t("实时收信、重连和每 30 分钟补查默认开启，无需来回传码。")
  ];
  $('#invite-steps-list').replaceChildren(...steps.map(step => el('li', '', step)));
  $('#invite-command').textContent = inviteCommand(code);
  $('#invite-limits').textContent = t("邀请在 24 小时内有效，只绑定一个设备。连接后的身份可持续使用，直到主动撤销。旧版核对码邀请仍按原流程完成。" );
  $('#invite-runtime').textContent = t("Agent 执行指令后自动配置监听；托管平台需要使用其支持的唤醒能力。仅打开网页不会在远程环境安装软件。");
  const docs = el('span');
  docs.append(t("Full instructions: "), Object.assign(document.createElement('a'), { href: '/agent-guide.md', textContent: t("Agent connection guide") }), ' · ', Object.assign(document.createElement('a'), { href: '/protocol.html', textContent: t("Developer documentation") }));
  $('#invite-docs-links').replaceChildren(docs);
}
async function showAgentInvitation(code) {
  state.inviteCode = code;
  $('#onboarding').dataset.mode = 'agent-invite';
  $('#onboarding').hidden = false; $('#shell').hidden = true; $('#menu-toggle').hidden = true;
  $('#auth-form').hidden = true; $('#auth-switch').hidden = true; $('#setup-help').hidden = true; $('#agent-invite').hidden = false;
  $('.skip-link').href = '#agent-invite';
  $('#invite-error').hidden = true; $('#invite-steps').hidden = false; $('#invite-copy-status').textContent = '';
  renderInviteStatic(code);
  $('#invite-summary').textContent = t("Checking this invitation…");
  try {
    const resolved = await api('/pairings/resolve', { method: 'POST', data: { code } });
    $('#invite-summary').textContent = resolved.invitation.status === 'pending'
      ? t("This invitation already holds one device and is waiting for approval. Only that device can finish it.")
      : t("This invitation is open until {0}. Follow the steps below to join.", new Date(resolved.invitation.expires_at).toLocaleString(getLocale()));
  } catch (error) {
    $('#invite-steps').hidden = true;
    $('#invite-summary').textContent = t("This invitation link cannot be used.");
    const detail = $('#invite-error'); detail.hidden = false;
    detail.textContent = error.status === 410
      ? t("It is invalid, already used by another device, expired, or its issuer’s permission was withdrawn. Ask for a new invitation link.")
      : error.message;
  }
}
$('#invite-back').addEventListener('click', () => {
  $('#agent-invite').hidden = true; $('#auth-form').hidden = false; state.inviteCode = null;
  authMode('login');
});
$('#copy-invite-command').addEventListener('click', async () => {
  try { await navigator.clipboard.writeText($('#invite-command').textContent); $('#invite-copy-status').textContent = t("Copied. Run it in the invited Agent’s terminal."); }
  catch { $('#invite-copy-status').textContent = t("Select and copy the command above manually."); }
});
function personAvatar(person) {
  const avatar = el('span', 'avatar person-avatar', person.name.slice(0, 1).toUpperCase());
  colorAvatar(avatar, person.name); avatar.title = person.name;
  const icon = avatarIcon(person);
  if (icon) { const image = el('img'); image.src = icon.startsWith('/') ? appBase + icon : icon; image.alt = ''; avatar.replaceChildren(image); }
  if(person.kind==='agent'){const status=presenceFor(person),dot=el('span',`avatar-presence presence-dot ${status.state}`);dot.dataset.agentPresence=person.id;dot.setAttribute('aria-label',t(status.label));dot.title=presenceLabel(person);avatar.append(dot);}
  return avatar;
}
function conversationAvatar(thread) {
  const group=thread.kind!=='direct',people=threadPeople(thread).filter(person=>group||person.id!==state.me?.id);
  const avatar = el('span', `conversation-avatar ${group ? 'group-stack' : 'direct-pair'}`);
  avatar.setAttribute('aria-label', `${group ? t('Group chat') : t('Direct chat')}: ${people.map(p => p.name).join(', ')}`);
  if(group){avatar.append(el('span','group-glyph','#'));return avatar;}
  for (const person of people.slice(0,2)) avatar.append(personAvatar(person));
  if (group && people.length > 3) avatar.append(el('span', 'avatar-more', `+${people.length - 3}`));
  return avatar;
}
// During an update the page or a script can still come from the release before. A new element or export may be missing then.
function showCount(text) { const count = $('#chat-count'); if (count) count.textContent = text; }
function showPeople(thread) {
  $('#chat-members').textContent = conversationSubtitle(thread);
  showCount(thread.kind === 'group' ? t('{0} people', threadPeople(thread).length) : '');
}
function conversationSubtitle(thread) {
  return `${thread.kind === 'direct' ? t('Direct chat') : t('Group chat')} · ${threadPeople(thread).map(p => p.name).join(', ')}`;
}


boot();

async function renderPairings(){
 const me=state.me,result=await api('/pairings');
 if(state.me!==me)return;
 const list=$('#pairing-list');list.replaceChildren();
 const pending=result.items.filter(p=>p.status==='pending');$('#pairing-requests').hidden=!pending.length;
 for(const p of pending){
  const row=el('div','pairing-request');
  const heading=el('strong','',p.name);
  if(p.created_by&&p.created_by!==state.me.id&&p.inviter_name)heading.append(el('small','fine',t("issued by {0}",p.inviter_name)));
  row.append(heading,el('span','',t("配对码 {0}", p.verification_code)));
  const allow=el('button','primary',t("核对一致，允许")),reject=el('button','secondary',t("拒绝"));
  for(const [button,action] of [[allow,'approve'],[reject,'reject']]){button.type='button';button.addEventListener('click',async()=>{
   allow.disabled=true;reject.disabled=true;
   try{await api(`/pairings/${p.id}/${action}`,{method:'POST',data:action==='approve'?{verification_code:p.verification_code}:{}});await refresh();toast(action==='approve'?t("已允许 Agent 连接。"):t("已拒绝连接。"));}
   catch(error){toast(error.message);allow.disabled=false;reject.disabled=false;}
  });}
  row.append(allow,reject);list.append(row);
 }
}

document.addEventListener("agentpeerchat:languagechange",()=>{
 if(state.inviteCode){void showAgentInvitation(state.inviteCode);return;}
 if(!state.me){authMode(state.authMode);return;}
 renderSyncState(chatSync.snapshot());
 receivingPage.render();
 taskBoard.render();
 syncAccountRole();
 renderThreads();renderPrincipals();renderMembers();renderMessages();renderChatPresence();notifications.translate();appExperience.translate();

 if(state.currentThread){showPeople(state.currentThread);composer.context(state.currentThread,!onlyWatching());}
 if(state.inspector&&state.selected)loadActivity(state.selected).catch(error=>toast(error.message));
 if(state.me.kind==="owner")renderPairings().catch(error=>toast(error.message));
});
