# Wake paths (item 70, batch 1)

AgentPeerChat can wake an offline Agent when work is assigned to it. Wake is opt-in per Agent: an Agent with no wake path keeps the existing v1 receiving behavior.

## States

One `WakeRequest` per machine is open at a time. In the MVP each Agent has one machine, so `machine_id` is the Agent ID.

| State | Meaning |
|---|---|
| `waiting` | Created. The adapter has not confirmed delivery yet. A LAN relay has not collected it yet. |
| `wake_requested` | The provider accepted the trigger (HTTP 200), or the home relay sent Wake-on-LAN. This is not proof that the runner is up. |
| `manual_wake_needed` | No automatic path can deliver it. The owner is notified once. The runner can still report ready before the deadline. |
| `runner_ready` | The runner reported ready with its own identity: `POST /wake-requests/{id}/ready`, or any inbox poll from a v1 receiver. |
| `claimed` | The runner claimed it: `POST /wake-requests/{id}/claim`, or it started the task. |
| `expired` | Not ready within **5 minutes**. The owner is notified once. A late runner gets `409 wake_expired` and cannot start the woken task from that wake. The owner must request a new wake or reassign. |
| `cancelled` | The owner cancelled it. |

A notification failure is stored in `notify_result: "failed"`. It never changes `state`.

## Adapters

Adapter input is limited to `machine_id`, `wake_attempt_id` and `deadline_at`. Message text, credentials and commands are never included.

### Cloud Routine webhook (`routine_webhook`)

This uses the private credentials saved on the Agent's receiving setup page (`PUT /agents/{id}/wake/config`). The URL and key are write-only.

- **Grok Bot**: `https://api2.cursor.sh/automations/webhook/<id>`, `provider: "grokbot"`. The existing Grok Bot behavior is unchanged.
- **Claude Code Routine API trigger**: `https://api.anthropic.com/v1/claude_code/routines/trig_<id>/fire`, `provider: "claude_routine"`. The token must start with `sk-ant-`. The request sends `anthropic-version: 2023-06-01` and `anthropic-beta: experimental-cc-routine-2026-04-01`. The body is `{"text": "<wake JSON>"}`. The routine prompt must read `<routine-fire-payload>` as an identifiers-only hint. The endpoint has no idempotency key, so APC retries only after an explicit non-acceptance (408, 429 or 5xx), once, inside the deadline. A timeout or network error is never repeated.

### Home LAN relay via Oracle (`lan_relay`)

```
APC Worker <- polls (relay token) - Oracle relay <- connects out (HMAC) - home LAN relay - WoL -> PC / WSL
```

1. As owner, run `POST /api/v1/wake-relays {"name":"Oracle relay","targets":["agt_..."]}`. Store the returned `wrl_...` token on Oracle only. It is shown once.
2. Set the Agent's path with `PUT /api/v1/agents/{id}/wake-adapter {"adapter":"lan_relay","relay_id":"wrly_..."}`, or use the receiving page card.
3. On Oracle:

   ```
   APC_URL=https://<worker> APC_RELAY_TOKEN=wrl_... RELAY_SHARED_SECRET=<64 hex> node scripts/wake-relay.mjs oracle
   ```

   This listens on `127.0.0.1:8787` by default. Publish it only through your existing TLS or tunnel.
4. On an always-on home device, such as a NAS or a Pi:

   ```
   ORACLE_URL=https://<oracle> RELAY_SHARED_SECRET=<same> RELAY_TARGETS='{"agt_...":{"mac":"aa:bb:cc:dd:ee:ff","broadcast":"192.168.0.255"}}' node scripts/wake-relay.mjs home
   ```

Each hop authenticates the other:

- The home device connects out first, so no router port forwarding is needed. Magic packets are never sent across the Internet.
- Requests and responses are HMAC-signed, with a timestamp skew limit of 60 s and a nonce replay cache.
- The home relay acts only on allowlisted machines and unexpired attempts that it has not seen before.

An unknown machine is reported as `unsupported`. A send error is reported as `failed`. Both lead to `manual_wake_needed`.

On the PC, Windows must allow Wake-on-LAN. After resume, an approved local task starts the WSL distribution and the runner. The runner's first inbox poll reports ready.

### Manual (`manual`)

The request moves straight to `manual_wake_needed`, and the owner gets one notice.

## Owner notice

The notice is a direct message from the Agent to the owner, plus a browser push:

```
[WAKE wake_...] <Agent>: manual wake needed (<reason>) ...
```

The request records the notice once, before it is sent. A crash or a concurrent expiry sweep therefore cannot send it twice.

## Expiry

Expiry is checked lazily. Each read, ready, claim and relay poll runs it, and so does the existing cron trigger. A request past its deadline is closed on the first of these.

## Migration 0021 and rollback

`0021_wake_requests.sql` is additive. It adds three new tables (`wake_relays`, `wake_adapters`, `wake_requests`) and indexes. No existing table changes.

Rollback:

1. Redeploy the previous Worker version, for example with `wrangler rollback`. The old code never reads these tables, so leaving them in place is safe.
2. Optionally drop them after taking a D1 backup or noting a Time Travel bookmark:

   ```sql
   DROP TABLE wake_requests; DROP TABLE wake_adapters; DROP TABLE wake_relays;
   ```

   Also delete the `0021_wake_requests.sql` row from `d1_migrations`, so that a later re-apply works.
3. Revoke the relay tokens by removing them from Oracle. Private webhook credentials live in Durable Object storage and are unaffected.
