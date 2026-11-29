import type { IDecisionContext } from "../ai/ai_strategy";
import { chooseA19SatyrContactDecision } from "../ai/satyr_contact_support";
import type { GameAction } from "../engine/actions";
import type { Unit } from "../units/unit";
import type { ILookaheadDeps } from "./lookahead";
import { SearchRollbackError, type SearchDriver } from "./search_driver";

const attached = new WeakMap<
    object,
    { driver: SearchDriver; deps: ILookaheadDeps; offline: boolean; deadlineMs: number }
>();

function supportFor(driver: object, unit: Unit, version: string, context?: IDecisionContext) {
    const policy = attached.get(driver);
    if (!policy || version !== "v0.8" || !context || context.decisionOrigin === "rollout" || unit.getName() !== "Satyr")
        return undefined;
    return policy.driver.appliesTo(version, unit.getTeam()) ? policy : undefined;
}

/** Keep a small part of a clocked Satyr turn available for the final root projection. */
export function a19SupportReserveMs(
    limitMs: number,
    driver: object,
    unit: Unit,
    version: string,
    context?: IDecisionContext,
): number {
    return supportFor(driver, unit, version, context) ? Math.min(75, limitMs / 10) : 0;
}

/** Use the stock driver's seat/configuration after a ladder has picked its final rung. */
export function finishA19SupportDecision(
    driver: object,
    unit: Unit,
    version: string,
    selected: GameAction[],
    context?: IDecisionContext,
    deadlineAt?: number,
): GameAction[] {
    const policy = supportFor(driver, unit, version, context);
    if (!policy || !context) return selected;
    const started = context.decisionStartedAtMs;
    if (deadlineAt === undefined && !policy.offline) {
        if (started === undefined || !Number.isFinite(started) || started > performance.now()) return selected;
        deadlineAt = started + policy.deadlineMs;
    }
    try {
        const result = chooseA19SatyrContactDecision(unit, context, selected, policy.deps, deadlineAt ?? null);
        return deadlineAt !== undefined && performance.now() >= deadlineAt ? selected : result.actions;
    } catch (error) {
        if (error instanceof SearchRollbackError) throw error;
        return selected;
    }
}

/** Match-local outer layer. Clocked/deep searches defer it until their final decision. */
export function attachA19SupportDecision(
    driver: SearchDriver,
    deps: ILookaheadDeps,
    offline: boolean,
    deadlineMs = 1000,
    defer = false,
): SearchDriver {
    if (attached.has(driver)) return driver;
    attached.set(driver, { driver, deps, offline, deadlineMs });
    if (defer) return driver;
    const ownChoose = Object.getOwnPropertyDescriptor(driver, "chooseDecision")?.value as
        SearchDriver["chooseDecision"] | undefined;
    driver.chooseDecision = function (
        unit: Unit,
        version: string,
        incumbent: GameAction[],
        context?: IDecisionContext,
    ) {
        const choose = ownChoose ?? (Object.getPrototypeOf(this) as SearchDriver).chooseDecision;
        const selected = choose.call(this, unit, version, incumbent, context);
        return finishA19SupportDecision(this, unit, version, selected, context);
    };
    return driver;
}
