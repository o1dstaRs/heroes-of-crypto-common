# A second search pass over the best three moves — adopted as A19 profile v62

Adopted on December 25, 2026 under the owner's standing instruction ("continue making AI stronger"). The rule was
registered and measured in the server repository; its
[research record](../../../../heroes-of-crypto-server/docs/ai_finalist_pass_research.md) holds the plans, every gate and
the exploration before them. The search revision of a seat that plays it ends in `-finalist-pass-v1`.

Since profile v67 (December 26, 2026) the bot seats search with the
[reply tree](../../../../heroes-of-crypto-server/docs/ai_reply_tree_research.md) instead. The ladder and its pass, as
described here, still play the boards the tree's library refuses, and every turn of a host that switches the tree off.

## The rule

The ladder plays every candidate move 2, then 8, 16 and 32 times, each rung only when time and work allow it
(`src/simulation/bot_seat/deepening_search.ts`). In ranked games on the production host it took a median of 0.15 to
0.55 s of the 4 s a move may take. The finalist pass uses the rest and leaves the ladder as it was:

- The finalists are the ladder's choice and its two best other candidates.
- Each is played 16 more times on the ladder's own chance streams, so all finalists meet the same dice. In these games
  the opponent looks ahead: in the first 6 unit-turns, an enemy that is no shooter plays its script's move and its five
  best others twice, 4 further unit-turns each, before it moves (`src/simulation/search_reply_model.ts`).
- A finalist that scores at least 0.01 above the ladder's choice replaces it. At exactly the best score the one that
  leaves more material wins, as in the ladder, and the ladder's rule about pinning shooters still holds.
- The pass may simulate 25,000 rollout turns, look-aheads included, inside the decision's own 3,900 ms. It takes about
  7,000. **A pass that does not complete changes nothing.**

The numbers are `FINALIST_PASS` (`src/simulation/bot_seat/finalist_pass.ts`) and the `REPLY_*` constants. They are what
the study measured: change one only with a new study. `selectFinalists` in the same file alone decides who plays the
pass. The rest takes the finalists as they come, so a rule that adds one (also a move the ladder never scored) belongs
there.

## Where it runs

`createHostBotSeatSearchDriver` plays the pass after the Zig ladder when the host's `finalistPass` is on, native
rollouts are on and the library plays a reply model (`buildInfo.replyModel`; an older library logs one line and the seat
searches without the pass). A live seat never plays it in TypeScript, which is more than ten times slower. Premium's
search, the standard A19 schedule and a host's explicit think time do not use it.

`BotSeatBrain.finalistPass` tells how the last decision's pass ended (`FINALIST_PASS_OUTCOMES`):

| Outcome   | Meaning                                                           | Move played  |
| --------- | ----------------------------------------------------------------- | ------------ |
| `changed` | played to its end, a finalist won                                 | the finalist |
| `kept`    | played to its end                                                 | the ladder's |
| `queued`  | not started: another decision waited for this process             | the ladder's |
| `waiting` | dropped before a finalist: another decision arrived               | the ladder's |
| `clock`   | the ladder left no time, or the pass ran out of it                | the ladder's |
| `turns`   | dropped at 25,000 rollout turns                                   | the ladder's |
| `refused` | the library refused the board                                     | the ladder's |
| none      | fewer than two finalists, or a search that compared no candidates | the ladder's |

A host whose process serves many fights passes `anotherDecisionWaits`; the server's brain workers do. A browser plays
the same pass for its casual fight on the WebAssembly engine (`zig/ffi/wasm_brain.ts`).

## TypeScript and Zig

`SearchDriver.scoreFinalists` plays the finalists' banks, `SearchDriver.replyLookahead` the look-ahead in TypeScript and
`replyLookahead` in `zig/src/rollout.zig` in the library, asked for by a request's `reply` field (`zig/BRIDGE.md`). They
must stay in step:

- `test/simulation/search_reply_model.test.ts` compares the constants of both.
- `zig/src/selftest/finalist/` holds one recorded bank. `zig build test` replays it in the library,
  `test/simulation/bot_seat_finalist_pass.test.ts` in TypeScript. `scripts/record_finalist_fixture.ts` records it again
  after a deliberate change of an engine rule, a creature or the pass.
- `SEAT=1 LIVE=1 NATIVE_MODES=shadow bun scripts/native_rollouts_identity.ts` compares every rollout of the whole ladder
  and its pass over random battles. A bank it logs as `TypeScript threw` ran into the stock search's live deadline, as
  the first ones of a process do on a busy host.

A search that is not asked to keep what it scored (`ISearchDecisionBudget.keepScored`) decides exactly as before.

## Evidence

All against profile v61, registered before their games. The harness and the plans are in the server's
`src/simulation/finalist_pass/`.

| Study                                               | Result                                                    |
| --------------------------------------------------- | --------------------------------------------------------- |
| FN1, development screen, 2,000 fresh draft families | +2.40 points a family (95% +1.11 to +3.65), passed        |
| FNG, floor on 59 human games                        | +1.30 points a game (−0.48 to +3.34), gate −2, passed     |
| FNT, live clock at the production host's speed      | longest of 2,204 decisions 3.7 s, no pass stopped, passed |
| FN2, confirmation, 4,000 other fresh draft families | **+1.61 points a family (95% +0.74 to +2.49)**, passed    |

FN2's +1.61 is the number to quote for the size of the gain. FN1, the screen that decided whether to go on, gave more.
The gain comes from mirror fights (+2.46 in FN2) and from maps 1 and 3 (+2.12 and +3.26). FN2 shows none on map 4
(−0.56, 95% −2.01 to +0.94) or against the fort persona (−0.65, −2.95 to +1.60; FN1 had +0.10). Over all four personas
it is +0.75, and that interval includes 0 (−0.59 to +2.08).

## What the estimate is and is not

- Points per draft family between AI seats (win 100, draw 50, loss 0), at fixed work without a clock. Not a win rate
  against people.
- The gain is smaller on slower or busier hosts, where some passes are dropped. FNT measured how many at the production
  host's speed.
- The size of the pass, its three finalists and its look-ahead were chosen on exposed development banks. Only FN1 and
  FN2 are evidence for the gain, and FN2 for its size.
