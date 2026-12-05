# AUTOFLIP battle/duel dispatcher audit

Date: 2026-12-05
Branch: `feature/autoflip-cloudflare-webhook`
Scope: read-only audit of current callback routing. No gameplay or provider settings changed.

## Confirmed callback routing

The Telegram dispatcher creates a trusted `updateContext` when update journaling is enabled and passes it into `autonomousGame.handleCallback(..., callbackId, updateContext)`.

However, the battle and duel callback branches currently do not pass that context into their transaction-owning service functions:

- `duel_create` calls `createStreetDuel(chat, firstName, id, callbackId)`.
- `duel_cancel` calls `cancelStreetDuel(chat, id)`.
- `duel_join` calls `joinStreetDuel(chat, firstName, id)`.
- `battle_create` calls `createContainerBattle(chat, firstName, callbackId)`.
- `battle_join` calls `joinContainerBattle(chat, firstName, id)`.
- `battle_start` calls `startContainerBattle(chat, id)`.

Therefore, the current update journal does not protect these transaction paths against Telegram webhook redelivery. The existing callback-ID dedupe on create operations is narrower than Telegram update dedupe and is not sufficient for webhook rollout.

## Response delivery gap

Each branch sends its player-facing response directly through `sendFn` after the service transaction has committed. This leaves a crash window: the game action can commit while its response is lost. For a multi-player duel or battle finish, the other participant(s) also need durable result messages.

The Outbox sender currently supports text `sendMessage` with a restricted set of options. It does not support photo delivery, edit-message, or callback-query acknowledgement. Battle/duel keyboards can be represented as `reply_markup`, but their exact content must be generated from the committed result and persisted transactionally.

## Safe migration sequence

1. Refactor each service function to accept an optional trusted update context and use the same transaction client to claim the update. Keep existing callers compatible when no context is supplied.
2. Refactor each callback branch to build response payloads from the committed operation result and enqueue them before commit; never send Telegram from inside a DB transaction.
3. For `duel_join` and `battle_start`, enqueue one deterministic message per affected recipient, with stable recipient-specific message keys.
4. Ensure duplicate updates return without direct sending or any second mutation.
5. Add isolated PostgreSQL integration tests for duplicate delivery, concurrent duplicate updates, rollback, and all recipient outbox rows.
6. Only after every state-changing path is covered should webhook rollout blockers be reconsidered.

## Current safety status

Webhook mode remains disabled in provider configuration. Cloudflare relay and Outbox worker are not deployed or enabled. The production bot/database remain untouched. This audit makes no claim that battle/duel webhook delivery is ready.
