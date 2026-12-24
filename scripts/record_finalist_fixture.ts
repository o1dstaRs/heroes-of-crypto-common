/*
 * Records zig/src/selftest/finalist: one bank of the bot seat's finalist pass on the recorded live turn
 * (test/fixtures/bot_seat), as the request the library gets and the rollouts TypeScript plays for it. ffi.zig's test
 * replays them in the library, bot_seat_finalist_pass.test.ts in TypeScript. Record it again when an engine rule, a
 * creature or the pass changes on purpose; the library must be built from the tree first:
 *
 *   cd zig && zig build lib -Drelease=true && cd .. && bun scripts/record_finalist_fixture.ts
 */
import { FINALIST_PASS } from "../src/simulation/bot_seat/finalist_pass";
import { SERVER_NATIVE_HARNESS } from "../src/simulation/bot_seat/search_profile";
import { NATIVE_FIXTURE_DIR_ENV, NATIVE_ROLLOUTS_ENV, nativeFixtureWritten } from "../src/simulation/native_rollouts";
import { atLiveTurn } from "../test/fixtures/bot_seat/live_turn";

process.env[NATIVE_ROLLOUTS_ENV] = "shadow";
process.env[NATIVE_FIXTURE_DIR_ENV] = new URL("../zig/src/selftest/finalist", import.meta.url).pathname;
atLiveTurn(({ driver, unit, version, scored }) => {
    driver.scoreFinalists(unit, version, scored.candidates.slice(0, 1), FINALIST_PASS);
}, SERVER_NATIVE_HARNESS);
const written = nativeFixtureWritten();
if (!written) throw new Error("nothing was recorded: no library, or its rollouts differ from TypeScript's");
console.log(`recorded ${written}`);
