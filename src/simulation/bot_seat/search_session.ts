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

import type { IDecisionContext } from "../../ai";
import { decoyAwareIncumbent } from "../../ai/decoy_aware_redirect";
import type { GameAction } from "../../engine/actions";
import type { TeamType } from "../../generated/protobuf/v1/types_gen";
import { withUnitDescriptionRefreshSuppressed } from "../../units/description_refresh";
import type { Unit } from "../../units/unit";
import type { ILookaheadDeps } from "../lookahead";
import { SearchRollbackError, type ISearchMatchInfo } from "../search_driver";

import type { IBotSearchDriver } from "./deepening_search";
import {
    BOT_SEARCH_AI_VERSION,
    botSearchProfileRevision,
    withBotSearchEnvironment,
    type BotSearchProfile,
    type IBotSearchDriverOptions,
} from "./search_profile";

/*
 * A bot seat's rollout search over one match (moved from the server's PlaySession, so a browser deciding a server bot's
 * turn searches the same way): the driver's lifecycle, the circuit that stops searching when it fails or runs long, and
 * the searched decision. The game keeps its own state; the host hooks reach it.
 */

/** closed: search; timing_open: the driver's own bounded delegation after a slow turn; hard_open: no more search. */
export type BotSearchCircuitState = "closed" | "timing_open" | "hard_open";

export type BotSearchDriverFactory = (
    deps: ILookaheadDeps,
    match: ISearchMatchInfo,
    version: string,
    profile: BotSearchProfile,
    options?: IBotSearchDriverOptions,
) => IBotSearchDriver;

export interface IBotSearchDecisionResult {
    actions: GameAction[];
    searched: boolean;
}

export interface IBotSearchLog {
    info(message: string): void;
    warn(message: string): void;
    error(message: string, cause?: unknown): void;
}

export interface IBotSeatSearchSessionHost {
    /** The game's id, shortened, for log lines. */
    readonly gameTag: string;
    readonly driverFactory: BotSearchDriverFactory;
    readonly log: IBotSearchLog;
    createDeps(): ILookaheadDeps;
    matchInfo(): ISearchMatchInfo;
    /** The bot team that widens its lava route, if any. */
    lavaRouteTeam(): TeamType | undefined;
    /** The fight is under way: the driver may ready itself on it. */
    fightStarted(): boolean;
    nowMillis(): number;
    /** A turn longer than this opens the timing circuit. */
    circuitBreakerMs(): number;
    /** A host think time to report beside the profile, if it set one. */
    thinkMs(profile: BotSearchProfile): number | undefined;
    /** Save the game's own state a search may disturb; each returned function puts one part back. */
    saveGameState(): Array<() => void>;
    /** Stop the game on a battle state the search could not roll back. Never returns. */
    quarantine(reason: string, cause: unknown): never;
}

export class BotSeatSearchSession {
    public circuitState: BotSearchCircuitState = "closed";
    public driver?: IBotSearchDriver;
    public driverVersion?: string;
    public driverProfile?: BotSearchProfile;
    public fightReady = false;
    public matchEnded = false;
    /** Every searched decision's time this match, for the end-of-match timing line. */
    public readonly decisionMs: number[] = [];
    public constructor(private readonly host: IBotSeatSearchSessionHost) {}
    /**
     * The bot's decision after search. The policy's `nativeIncumbent` stands when the circuit is open or the search
     * fails; the result says whether a search decided.
     */
    public search(
        activeUnit: Unit,
        strategyVersion: string,
        nativeIncumbent: GameAction[],
        rootDecisionContext: IDecisionContext | undefined,
        profile: BotSearchProfile,
    ): IBotSearchDecisionResult {
        const { host } = this;
        // a19-decoy-aware-v1 (profile v25): a native strike on a one-model decoy becomes the best real-stack strike when
        // one exists (the owner's checkerboard decoy wall, game 9a1003ec).
        const incumbent =
            (rootDecisionContext && decoyAwareIncumbent(activeUnit, rootDecisionContext, nativeIncumbent)) ||
            nativeIncumbent;
        const timingCircuitOpen = this.circuitState === "timing_open";
        if (timingCircuitOpen) {
            // The driver owns the bounded timing policy: once its circuit opens it fails closed for unbounded work,
            // repairs hard passives, and gives every operation-bounded v0.8 wait a finite scored arbitration. Keep
            // delegating to that same match driver; suppressing later waits here would reintroduce the global quality
            // cutoff that common deliberately removed.
            if (this.driverVersion !== strategyVersion) {
                this.circuitState = "hard_open";
                host.log.error(
                    `[server-ai] game=${host.gameTag} bot-seat search version changed ` +
                        `${this.driverVersion ?? "unknown"} -> ${strategyVersion}; opening the hard circuit`,
                );
                return { actions: incumbent, searched: false };
            }
            if (this.driverProfile !== profile) {
                this.circuitState = "hard_open";
                host.log.error(
                    `[server-ai] game=${host.gameTag} bot-seat search profile changed ` +
                        `${this.driverProfile ?? "unknown"} -> ${profile}; opening the hard circuit`,
                );
                return { actions: incumbent, searched: false };
            }
            if (strategyVersion !== BOT_SEARCH_AI_VERSION) {
                this.circuitState = "hard_open";
                return { actions: incumbent, searched: false };
            }
        } else if (this.circuitState === "hard_open") {
            return { actions: incumbent, searched: false };
        }
        const restorers = host.saveGameState();
        const startedAt = host.nowMillis();
        try {
            const driver = timingCircuitOpen ? this.driver : this.ensureDriver(strategyVersion, profile);
            if (!driver) {
                this.circuitState = "hard_open";
                return { actions: incumbent, searched: false };
            }
            const chosen = withBotSearchEnvironment(profile, () =>
                withUnitDescriptionRefreshSuppressed(() =>
                    driver.chooseDecision(activeUnit, strategyVersion, incumbent, rootDecisionContext),
                ),
            );
            const elapsedMs = host.nowMillis() - startedAt;
            this.decisionMs.push(elapsedMs);
            if (!timingCircuitOpen && elapsedMs > host.circuitBreakerMs()) {
                this.circuitState = "timing_open";
                host.log.warn(
                    `[server-ai] game=${host.gameTag} bot-seat search took ${elapsedMs}ms; ` +
                        "opening bounded timing-circuit delegation",
                );
            }
            // chooseDecision returns the incumbent by reference unless the rollout gate fired, so a reference change is
            // exactly "the search overrode the policy".
            if (chosen !== incumbent) {
                host.log.info(
                    `[server-ai] game=${host.gameTag} search override: unit=${activeUnit.getName()} ` +
                        `${incumbent.map((a) => a.type).join("+") || "idle"} -> ` +
                        `${chosen.map((a) => a.type).join("+")} (${elapsedMs}ms)`,
                );
            }
            return { actions: chosen, searched: true };
        } catch (err) {
            if (err instanceof SearchRollbackError) {
                host.quarantine("bot_search_rollback_failed", err);
            }
            this.circuitState = "hard_open";
            host.log.error(
                `[server-ai] game=${host.gameTag} bot-seat search failed — keeping the ` +
                    "policy decision and opening the hard circuit:",
                err,
            );
            return { actions: incumbent, searched: false };
        } finally {
            const cleanupErrors: unknown[] = [];
            for (const restore of restorers) {
                try {
                    restore();
                } catch (error) {
                    cleanupErrors.push(error);
                }
            }
            if (cleanupErrors.length) {
                host.quarantine(
                    "bot_search_wrapper_cleanup_failed",
                    new AggregateError(cleanupErrors, "server-side bot search cleanup failed"),
                );
            }
        }
    }
    /** The match's driver, created on first use and readied on the fight once it starts; undefined opens no search. */
    public ensureDriver(strategyVersion: string, profile: BotSearchProfile): IBotSearchDriver | undefined {
        const { host } = this;
        if (this.matchEnded || this.circuitState !== "closed") {
            return undefined;
        }
        if (this.driver) {
            if (this.driverVersion !== strategyVersion) {
                this.circuitState = "hard_open";
                host.log.error(
                    `[server-ai] game=${host.gameTag} bot-seat search version changed ` +
                        `${this.driverVersion ?? "unknown"} -> ${strategyVersion}; opening the hard circuit`,
                );
                return undefined;
            }
            if (this.driverProfile !== profile) {
                this.circuitState = "hard_open";
                host.log.error(
                    `[server-ai] game=${host.gameTag} bot-seat search profile changed ` +
                        `${this.driverProfile ?? "unknown"} -> ${profile}; opening the hard circuit`,
                );
                return undefined;
            }
        } else {
            try {
                this.driver = host.driverFactory(host.createDeps(), host.matchInfo(), strategyVersion, profile, {
                    deepFit: true,
                    lavaRouteTeam: host.lavaRouteTeam(),
                });
                this.driverVersion = strategyVersion;
                this.driverProfile = profile;
                const thinkMs = host.thinkMs(profile);
                const revision = this.driver.searchProfileRevision ?? botSearchProfileRevision(profile);
                host.log.info(
                    `[server-ai] game=${host.gameTag} search_profile=${revision} ` +
                        `ai_version=${strategyVersion}` +
                        (thinkMs === undefined ? "" : ` think_ms=${thinkMs}`),
                );
            } catch (err) {
                this.circuitState = "hard_open";
                host.log.error(
                    `[server-ai] game=${host.gameTag} bot-seat search initialization failed; ` +
                        "opening the hard circuit:",
                    err,
                );
                return undefined;
            }
        }
        if (host.fightStarted() && !this.fightReady) {
            try {
                this.driver.onFightReady();
                this.fightReady = true;
            } catch (err) {
                this.circuitState = "hard_open";
                host.log.error(
                    `[server-ai] game=${host.gameTag} bot-seat search fight setup failed; opening the hard circuit:`,
                    err,
                );
                return undefined;
            }
        }
        return this.driver;
    }
    /** The match is over: the driver closes it and goes. Returns the closed driver (for its statistics), if any. */
    public endMatch(): IBotSearchDriver | undefined {
        this.matchEnded = true;
        const driver = this.driver;
        this.driver = undefined;
        this.driverVersion = undefined;
        this.driverProfile = undefined;
        return driver;
    }
}
