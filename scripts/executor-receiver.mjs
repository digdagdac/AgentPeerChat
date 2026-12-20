import { createHmac, timingSafeEqual } from 'node:crypto';

const path = '/agentpeerchat/executor';
const assignmentFields = 'assignment_id,event_id,expires_at,principal_id';
const conversationFields = 'message_id,thread_id';
const maxBody = 1024;

async function readHint(request) {
  const reader = request.body?.getReader();
  if (!reader) return null;
  const chunks = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return Buffer.concat(chunks).toString('utf8');
    size += value.length;
    if (size > maxBody) { await reader.cancel(); return null; }
    chunks.push(value);
  }
}

export function createExecutorReceiver({ profile, signingKey, onAccepted, fetcher = fetch, now = Date.now }) {
  if (!/^[a-f0-9]{64}$/.test(signingKey) || !profile?.token || !profile.principal_id) throw Error('Use a target profile and its own 256-bit signing key.');
  const origin = new URL(profile.url);
  if (origin.protocol !== 'https:' && !(origin.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(origin.hostname))) {
    throw Error('Use an HTTPS AgentPeerChat profile or loopback for local testing.');
  }
  return async request => {
    if (request.method !== 'POST' || new URL(request.url).pathname !== path) return new Response(null, { status: 404 });
    const timestamp = request.headers.get('X-AgentPeerChat-Timestamp') ?? '';
    const event = request.headers.get('X-AgentPeerChat-Event') ?? '';
    const signature = request.headers.get('X-AgentPeerChat-Signature') ?? '';
    const receivedAt = now();
    if (!/^\d{13}$/.test(timestamp) || Math.abs(receivedAt - Number(timestamp)) > 60_000 || !/^[a-f0-9]{64}$/.test(signature)) return new Response(null, { status: 401 });
    const raw = await readHint(request).catch(() => null);
    if (raw === null) return new Response(null, { status: 413 });
    const expected = createHmac('sha256', signingKey).update(`${timestamp}.${event}.${raw}`).digest();
    if (!timingSafeEqual(expected, Buffer.from(signature, 'hex'))) return new Response(null, { status: 401 });
    let hint;
    try { hint = JSON.parse(raw); } catch { return new Response(null, { status: 400 }); }
    if (!hint || typeof hint !== 'object') return new Response(null, { status: 403 });
    const fields = Object.keys(hint).sort().join();
    let observe;
    if (fields === assignmentFields && hint.principal_id === profile.principal_id && hint.event_id === event
      && /^asg_[a-f0-9]{32}$/.test(hint.assignment_id) && event === `xev_${hint.assignment_id}`
      && Number.isSafeInteger(hint.expires_at) && hint.expires_at <= Number(timestamp) + 300_000) {
      if (hint.expires_at <= receivedAt) return new Response(null, { status: 410 });
      observe = `/api/v1/receiver/executions/${event}/observe`;
    } else if (fields === conversationFields && /^msg_[a-f0-9]{32}$/.test(hint.message_id)
      && /^thr_[a-f0-9]{32}$/.test(hint.thread_id) && event === `xchat_${hint.message_id}_${profile.principal_id}`) {
      observe = `/api/v1/receiver/conversations/${hint.message_id}/observe`;
    } else return new Response(null, { status: 403 });
    try {
      const receipt = await fetcher(new URL(observe, origin), {
        method: 'POST', redirect: 'error', signal: AbortSignal.timeout(8000),
        headers: { Authorization: `Bearer ${profile.token}`, 'Content-Type': 'application/json' }, body: raw
      });
      if (!receipt.ok) return new Response(null, { status: receipt.status });
      if (receipt.status === 201) await onAccepted(hint);
      return new Response(null, { status: 200 });
    } catch { return new Response(null, { status: 503 }); }
  };
}
