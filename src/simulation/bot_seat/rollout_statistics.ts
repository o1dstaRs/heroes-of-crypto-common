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

import type { INativeRolloutStatistics } from "../../simulation/native_rollouts";

interface INativeStatisticsSource {
    readonly nativeRolloutStatistics?: Readonly<INativeRolloutStatistics>;
    readonly nativeRolloutSources?: readonly Readonly<INativeRolloutStatistics>[];
    readonly stock?: unknown;
    readonly deep?: unknown;
}

export function nativeStatisticsOf(driver: unknown): readonly Readonly<INativeRolloutStatistics>[] {
    if (!driver || typeof driver !== "object") return [];
    const source = driver as INativeStatisticsSource;
    const { nativeRolloutSources, nativeRolloutStatistics } = source;
    if (nativeRolloutSources) return nativeRolloutSources;
    if (nativeRolloutStatistics) return [nativeRolloutStatistics];
    // Common's deep-fit driver holds one stock and one deep SearchDriver.
    return [...nativeStatisticsOf(source.stock), ...nativeStatisticsOf(source.deep)];
}

const NATIVE_COUNTS = [
    "roots",
    "nativeRoots",
    "banks",
    "nativeBanks",
    "nativeTurns",
    "reusedPairs",
    "reusedTurns",
    "tsBanks",
    "shadowBanks",
    "shadowMismatches",
    "shadowRollouts",
    "shadowRolloutMismatches",
] as const;

export function summarizeNativeStatistics(
    sources: readonly Readonly<INativeRolloutStatistics>[],
): Record<string, number> {
    const summary: Record<string, number> = {
        drivers: sources.length,
        ...Object.fromEntries(NATIVE_COUNTS.map((key) => [key, 0])),
    };
    const add = (key: string, value: number): void => {
        summary[key] = (summary[key] ?? 0) + value;
    };
    for (const statistics of sources) {
        for (const key of NATIVE_COUNTS) add(key, statistics[key]);
        for (const [reason, count] of Object.entries(statistics.fallback)) add(`fallback:${reason}`, count);
        for (const [reason, count] of Object.entries(statistics.rootFallback)) add(`rootFallback:${reason}`, count);
    }
    return summary;
}
