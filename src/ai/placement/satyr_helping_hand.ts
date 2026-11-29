import type { TeamType } from "../../generated/protobuf/v1/types_gen";
import { advanceDepthOfCell, getFootprintCellsForAnchor } from "../../grid/grid_math";
import type { Unit } from "../../units/unit";
import type { XY } from "../../utils/math";
import { isSatyrHelpingHandRecipient } from "../satyr_helping_hand";

/** Put the donor behind the main recipient using own units and the public placement zone. */
export function protectSatyrHelpingHandPlacement(
    units: readonly Unit[],
    context: { team: TeamType; sideOrientedPlacement: boolean; legalCellHashes: ReadonlySet<number> },
    incumbent: Map<string, XY>,
): Map<string, XY> {
    const satyr = units
        .filter((unit) => unit.getName() === "Satyr" && !unit.isSummoned() && !unit.isDead())
        .sort((a, b) => b.getAmountAlive() - a.getAmountAlive())[0];
    if (!satyr || !satyr.isSmallSize() || incumbent.size !== units.length) return incumbent;
    const screen = units.filter(isSatyrHelpingHandRecipient).sort((a, b) => b.getAmountAlive() - a.getAmountAlive())[0];
    if (!screen) return incumbent;
    const from = incumbent.get(satyr.getId());
    const screenAnchor = incumbent.get(screen.getId());
    if (!from || !screenAnchor) return incumbent;

    const { team, sideOrientedPlacement: side, legalCellHashes: legal } = context;
    const depth = (cell: XY) => advanceDepthOfCell(team, cell, side);
    const lateral = (cell: XY) => (side ? cell.y : cell.x);
    const key = (cell: XY) => (cell.x << 4) | cell.y;
    const footprint = (unit: Unit, cell: XY) =>
        getFootprintCellsForAnchor(cell, unit.getFootprintWidth(), unit.getFootprintHeight());
    const screenCells = footprint(screen, screenAnchor);
    const screenDepth = Math.min(...screenCells.map(depth));
    const lateralGap = (cell: XY) => Math.min(...screenCells.map((part) => Math.abs(lateral(cell) - lateral(part))));
    // Rear cells with a gap keep both stacks out of the same adjacent splash or chain.
    const crowded = (cell: XY) => screenDepth - depth(cell) <= 1 && lateralGap(cell) <= 1;
    if (depth(from) < screenDepth && lateralGap(from) <= 2 && !crowded(from)) return incumbent;

    const occupied = new Set<number>();
    for (const unit of units) {
        const anchor = incumbent.get(unit.getId());
        if (!anchor) return incumbent;
        for (const part of footprint(unit, anchor)) {
            const hash = key(part);
            if (!legal.has(hash) || occupied.has(hash)) return incumbent;
            occupied.add(hash);
        }
    }
    occupied.delete(key(from));
    const destination = [...legal]
        .filter((hash) => !occupied.has(hash))
        .map((hash) => ({ x: hash >> 4, y: hash & 15 }))
        .filter((cell) => depth(cell) < screenDepth)
        .sort(
            (a, b) =>
                Math.max(0, lateralGap(a) - 2) - Math.max(0, lateralGap(b) - 2) ||
                Number(crowded(a)) - Number(crowded(b)) ||
                depth(a) - depth(b) ||
                lateralGap(a) - lateralGap(b) ||
                Math.abs(lateral(a) - lateral(from)) - Math.abs(lateral(b) - lateral(from)),
        )[0];
    if (destination) {
        if (destination.x === from.x && destination.y === from.y) return incumbent;
        return new Map(incumbent).set(satyr.getId(), destination);
    }
    // A packed zone still allows a safe exchange when the two one-cell stacks are reversed.
    if (screen.isSmallSize() && depth(from) > screenDepth && lateralGap(from) <= 1) {
        return new Map(incumbent).set(satyr.getId(), screenAnchor).set(screen.getId(), from);
    }
    return incumbent;
}
