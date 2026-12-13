/*
 * -----------------------------------------------------------------------------
 * This file is part of the common code of the Heroes of Crypto.
 *
 * Heroes of Crypto and Heroes of Crypto AI are registered trademarks.
 *
 * This source code is licensed under the MIT license found in the
 * LICENSE file in the root directory of this source tree.
 * -----------------------------------------------------------------------------
 */

/*
 * A live game's battle state as the server keeps it: its restart-state codec, the rebuild of its battle from that state,
 * and what the game supplies the engine about its battle. Shared so a bot seat's brain outside the game process (a
 * server worker, or a browser) rebuilds and resolves the same battle.
 */
export * from "./battle_host";
export * from "./battle_restore";
export * from "./creature_lookup";
export * from "./damage_statistic_holder";
export * from "./state_codec";
