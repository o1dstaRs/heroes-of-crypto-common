# Bot seat fixture

`live_turns.json.gz` holds one casual bot fight from the game server (heroes-of-crypto-server d72410e, common
7cbbee5c): the bot brain seed the live session sends its brain worker (`seed`), then three searched turns, each with
the restart state the session captured (`state`) and the decision the live session played itself (`live`). The fight is
the server parity test's "mixed armies on the plain map" board, played with its operation-bounded search
(`createTurnBudgetDeepeningDriver`, 240 turns, `offlineDeterministicWork`), so the same state always gives the same
decision.

`test/simulation/bot_seat_brain.test.ts` requires `BotSeatBrain` to reproduce those decisions;
`zig/ffi/wasm_brain_smoke.ts` requires the WebAssembly engine to reproduce the native one on them. Re-record it when the
restart state's format or the bot's decisions change on purpose (the server's `bot_brain_parity.test.ts` checks the
live session itself).

`live_turn.ts` runs a check inside the first recorded turn, after the bot seat's stock search of it: the tests of the
finalist pass and `scripts/record_finalist_fixture.ts` use it.
