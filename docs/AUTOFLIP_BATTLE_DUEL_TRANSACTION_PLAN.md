# AUTOFLIP battle and duel webhook migration plan

Status: audit only; no battle/duel behavior or provider configuration changed.

## Verified transaction boundaries

The current container-battle service functions open their own PostgreSQL transactions:

- `createContainerBattle(chat, name, callbackId)`: charges the creator 100,000 virtual ₽, writes the economy ledger and player state, then inserts the open battle.
- `joinContainerBattle(chat, name, battleId)`: locks the battle and joining player's state, charges the battle entry fee, and appends the player to the battle.
- `startContainerBattle(chat, battleId)`: locks the open battle, calculates ranked rewards, updates multiple players' balances/ledgers, and marks the battle finished.

Street-duel service functions also own transactions:

- `createStreetDuel(chat, name, carId, callbackId)`: charges the challenger the 50,000 virtual ₽ stake and inserts the open duel.
- `cancelStreetDuel(chat, duelId)`: refunds the challenger and marks the duel cancelled.
- `joinStreetDuel(chat, name, duelId)`: locks both player states in sorted chat-id order, charges the opponent, computes the result, updates both ledgers/states, and finishes the duel.

The current service signatures do not accept Telegram update context. Callback-ID deduplication exists only on the two create operations; it is not a substitute for the enclosing Telegram `update_id`.

## Required migration contract

1. Add an optional trusted command context to every Telegram-invoked battle/duel mutation. Keep non-Telegram callers compatible.
2. Claim `(bot_key, update_id)` using the exact same PostgreSQL client/transaction as the battle/duel row changes and all affected player-state/ledger changes.
3. Enqueue deterministic Outbox message keys in that same transaction. For multi-player duel/battle results, enqueue one message per recipient with recipient-scoped stable keys.
4. Do not send Telegram messages from inside the SQL transaction. Return the committed result and let the existing Outbox sender deliver messages.
5. For duplicate updates, do not charge, refund, award, or enqueue a second result. The duplicate path must not emit a misleading direct-send success notice.
6. Preserve current authorization checks, virtual-currency amounts, fee/payout calculations, lock ordering, and existing non-Telegram service APIs.
7. Test duplicate update IDs, concurrent duplicate deliveries, rollback after each mutation stage, and multi-recipient Outbox atomicity against the isolated test database.

## Implementation order

- First migrate create/cancel operations (single-player state mutation plus one battle/duel row).
- Then migrate join operations (two-player duel state or one joining battle player).
- Migrate battle start last because it updates multiple player balances and creates several recipient messages.
- Keep webhook rollout blocked until all these paths and their dispatcher calls are covered by PostgreSQL integration tests.

## Safety boundary

This document does not enable webhook mode, Outbox delivery, Cloudflare resources, Render variables, or Telegram webhook registration. The production bot and production database must remain untouched.
