//! enumerateCandidates (src/ai/candidates.ts CandidateGenerator), the part v0.8's passes run: candidate 0 is the
//! incumbent, then wait, defend, melee (target x stand pairs), shots and moves, deduplicated by the action signature;
//! a duplicate of the incumbent enriches it. Checked against the recorder's candidate lists (RECORD_CANDIDATES=1) by
//! `hoc-sim v08 candidates`. Not ported yet: shots (a list that has one is reported, not compared), mountain strikes,
//! area throws and spells (out of scope), Last Fuse / Lightning Spin / Fire Breath / Rapid Charge valuations.

const std = @import("std");
const rec = @import("../recording.zig");
const st = @import("../state.zig");
const engine = @import("../engine.zig");
const combat = @import("../combat.zig");
const path = @import("../path.zig");
const ai = @import("../ai.zig");
const util = @import("util.zig");
const fuse = @import("fuse.zig");
const firewall = @import("fire.zig");
const abilities = @import("../abilities.zig");
const artifacts = @import("../artifacts.zig");
const terrain = @import("../terrain.zig");
const spells = @import("../spells.zig");
const js = @import("../jsnum.zig");

const Cell = rec.Cell;
const AT = st.AttackType;

pub const Kind = enum { incumbent, wait, defend, melee, shot, move, mine, throw, spell };

pub fn kindName(k: Kind) []const u8 {
    return switch (k) {
        .incumbent => "incumbent",
        .wait => "wait",
        .defend => "defend",
        .melee => "melee",
        .shot => "shot",
        .move => "move",
        .mine => "mine",
        .throw => "area_throw",
        .spell => "spell",
    };
}

pub const Candidate = struct {
    kind: Kind,
    d: ai.Decision = .{},
    /// targetId as a unit index, or -1.
    target: i16 = -1,
    stand: ?Cell = null,
    tcell: ?Cell = null,
    ed: f64 = 0,
    ek: u8 = 0,
    /// spellName: a spell candidate's spell (a CastSpell raw id), or -1.
    spell: i16 = -1,
    /// shotFeatures.primaryTargetDamage: a shot's expected damage to the stack it hits first when that stack is an enemy
    /// (0 for a candidate without shot features).
    primary_dmg: f64 = 0,
    /// pressureTargetId (an area throw under preserveAttackTargetCoverage): the first enemy its splash touches, which
    /// v0.8s target pressure schedules when the engine primary is an ally; -1 when absent.
    pressure: i16 = -1,
    /// pressureExpectedKill: whether that throw kills the pressure target; null when absent.
    pressure_ek: ?u8 = null,
};

pub const Options = struct {
    max_moves: usize = 0,
    max_melee: usize = 0,
    max_shots: usize = 0,
    enrich: bool = false,
    coverage: bool = false,
    /// includeMountainAttacks: one strike on a standing scattered stone (the classic centre mountain is not ported).
    mountains: bool = false,
    /// Port-only: the incumbent and the spell candidates, nothing else. A caller that reads only the spell candidates
    /// of an uncapped list gets them in the same order (no other class shares a cast signature, and the incumbent it
    /// passes is not a cast), without the MAX overflow the uncapped moves and melee pairs could hit.
    spells_only: bool = false,
    /// Port-only: the incumbent and the shots, nothing else (the shots of an uncapped list, in order: a shot's signature
    /// is shared by no other class, and the decoy filter drops only melee).
    shots_only: bool = false,
    /// Port-only (v0.8's splash pass): the incumbent, then of the shots and area throws only the one with the highest
    /// finite expected damage so far (selectV08SplashRangedCandidate's argmax, first on ties), without storing the
    /// uncapped list a ring of throw cells or the free Through Shot lines can push past MAX. Only a shot or a throw can
    /// be a twin of a ranged incumbent, so its enrichment is the full list's, and a dropped duplicate cannot win.
    ranged_best: bool = false,
    /// preserveMeteoriteTargetCoverage (battleMageTargetsEnabled, on for a Battle Mage): a Battle Mage's Meteorite keeps
    /// every distinct visible impact after the best one.
    meteor_coverage: bool = false,
    /// maxAreaThrowCells (0: no cap).
    max_throws: usize = 0,
    /// throughShotFreeAim: a Through Shot also proposes free lines aimed at world points (v0.8's splash pass).
    through_free_aim: bool = false,
    /// retainMoveCandidateBeforeCap as lv8's Cowardice pin passes it (pinsShooter): only a move whose body touches these
    /// cells is kept, before the destination cap and the incumbent enrichment.
    pin_cells: ?[]const Cell = null,
};

pub const MAX = 64;

pub const Set = struct {
    items: [MAX]Candidate = undefined,
    n: usize = 0,
    /// A class this slice does not generate yet was needed (the caller must not trust the list).
    incomplete: bool = false,

    pub fn slice(self: *const Set) []const Candidate {
        return self.items[0..self.n];
    }
};

// ---- signature ---------------------------------------------------------------------------------------------------

inline fn sameCell(a: Cell, b: Cell) bool {
    return a.x == b.x and a.y == b.y;
}

fn lastCell(p: []const Cell) ?Cell {
    return if (p.len == 0) null else p[p.len - 1];
}

fn optCellEq(a: ?Cell, b: ?Cell) bool {
    if (a == null or b == null) return a == null and b == null;
    return sameCell(a.?, b.?);
}

/// CandidateGenerator.signature equality: per action its type and the fields the signature keeps.
pub fn sigEqual(a: []const rec.Action, b: []const rec.Action) bool {
    if (a.len != b.len) return false;
    for (a, b) |x, y| {
        if (std.meta.activeTag(x) != std.meta.activeTag(y)) return false;
        switch (x) {
            .select_attack_type => |s| if (s.attack_type != y.select_attack_type.attack_type) return false,
            .move_unit => |m| if (!optCellEq(lastCell(m.path), lastCell(y.move_unit.path))) return false,
            .melee_attack => |m| if (m.target != y.melee_attack.target or !sameCell(m.attack_from, y.melee_attack.attack_from)) return false,
            .range_attack => |r| {
                const o = y.range_attack;
                // rg:<targetId>@<aimCell>/<aimSide>, plus ~x,y for a free line (targetId "").
                if (r.free != o.free) return false;
                if (r.free) {
                    if (r.tx != o.tx or r.ty != o.ty) return false;
                } else if (r.target != o.target or !optCellEq(r.aim_cell, o.aim_cell) or r.aim_side != o.aim_side) return false;
            },
            .area_throw_attack => |t| if (!sameCell(t.target_cell, y.area_throw_attack.target_cell)) return false,
            .obstacle_attack => |o| {
                const p = y.obstacle_attack;
                if (o.target_x != p.target_x or o.target_y != p.target_y or o.has_from != p.has_from) return false;
                if (o.has_from and !sameCell(o.attack_from, p.attack_from)) return false;
            },
            // cs:<spell>><targetId or ->@<targetCell or -> (no Fire Wall orientation in scope).
            .cast_spell => |c| {
                const o = y.cast_spell;
                if (c.spell != o.spell or c.has_target != o.has_target or c.has_cell != o.has_cell) return false;
                if (c.has_target and c.target != o.target) return false;
                if (c.has_cell and !sameCell(c.cell, o.cell)) return false;
                // Fire Wall rotations at one anchor are distinct actions (normalizeFireWallOrientation); other spells
                // ignore the orientation.
                if (c.spell == @backingInt(st.CastSpell.fire_wall) and c.orientation % 4 != o.orientation % 4) return false;
            },
            else => {},
        }
    }
    return true;
}

/// thrownSpellReachesAimedTarget (the AI's gate, stricter than the engine's): a Fire Strike must reach the aimed target
/// itself (an observable edge and an unobstructed trajectory: a screening body would take it instead); Vine Throw and
/// Ring of Fire keep the engine's lane; other spells need no line.
pub fn reachesAimedTarget(s: *const st.State, ci: u8, ti: u8, spell: spells.CS) bool {
    // isInterceptedThrownSpell: Fire Strike and Fireball arc over the caster's allies and must reach the aimed body.
    if (spell == .fire_strike or spell == .fireball) {
        const t = spells.trajectory(s, ci, ti) orelse return false;
        return t.obstruction == 0;
    }
    return spells.lineOfSightClear(s, ci, ti, spell);
}

/// Unit slots in first-seen order (evaluateAffectedUnits' list).
const Slots = struct {
    items: [st.MAX_UNITS]u8 = undefined,
    len: u8 = 0,

    fn push(self: *Slots, x: u8) void {
        if (self.len < self.items.len) {
            self.items[self.len] = x;
            self.len += 1;
        }
    }
    fn slice(self: *const Slots) []const u8 {
        return self.items[0..self.len];
    }
};

/// evaluateAffectedUnits(cells, rangedAreaAttack): the holder units standing on the cells, each once, at its first
/// cell in `cells` order. A ranged area attack (Area Throw, Large Caliber; spells pass false) that catches an Arrows
/// Wingshield owner hits only the owners: they soak it and nobody beside them is splashed.
fn affectedUnits(s: *const st.State, cells: []const Cell, out: *Slots, ranged_area: bool) void {
    var seen: [st.MAX_UNITS]bool = @splat(false);
    for (cells) |cell| {
        if (!engine.cellWithinGrid(cell)) continue;
        const code = s.grid.board[@intCast(cell.x)][@intCast(cell.y)];
        if (!st.isUnitCode(code)) continue;
        const v: u8 = code - 1;
        if (!s.units[v].in_holder or seen[v]) continue;
        seen[v] = true;
        out.push(v);
    }
    if (!ranged_area) return;
    var bearers: Slots = .{};
    for (out.slice()) |v| if (combat.wingshieldOwner(&s.units[v])) bearers.push(v);
    if (bearers.len != 0) out.* = bearers;
}

// ---- generator ---------------------------------------------------------------------------------------------------

const Gen = struct {
    c: *ai.Ctx,
    opt: Options,
    out: *Set,

    fn incumbentSig(self: *const Gen) ?[]const rec.Action {
        if (self.out.n == 0 or self.out.items[0].kind != .incumbent) return null;
        return self.out.items[0].d.slice();
    }

    /// enrichIncumbentCandidate: a generated twin of candidate 0 copies its observations onto it.
    fn enrich(self: *Gen, cand: *const Candidate) void {
        const inc = self.incumbentSig() orelse return;
        if (!sigEqual(inc, cand.d.slice())) return;
        const anchor = &self.out.items[0];
        if (!self.opt.enrich) {
            if (cand.kind == .shot) {
                anchor.target = cand.target;
                anchor.primary_dmg = cand.primary_dmg;
                anchor.ed = cand.ed;
                anchor.ek = cand.ek;
            }
            return;
        }
        anchor.target = cand.target;
        if (cand.pressure >= 0) anchor.pressure = cand.pressure;
        if (cand.pressure_ek) |k| anchor.pressure_ek = k;
        anchor.stand = cand.stand;
        anchor.tcell = cand.tcell;
        anchor.ed = cand.ed;
        anchor.ek = cand.ek;
        anchor.spell = cand.spell;
        anchor.primary_dmg = cand.primary_dmg; // incumbent.shotFeatures = cand.shotFeatures
    }

    fn push(self: *Gen, cand: *const Candidate) void {
        for (self.out.slice()) |*have| {
            if (sigEqual(have.d.slice(), cand.d.slice())) {
                self.enrich(cand);
                return;
            }
        }
        if (self.opt.ranged_best and self.out.n > 0) {
            if (cand.kind != .shot and cand.kind != .throw) return;
            if (!std.math.isFinite(cand.ed)) return;
            if (self.out.n >= 2 and !(cand.ed > self.out.items[1].ed)) return;
            self.out.items[1] = cand.*;
            util.rebaseDecisionSlices(&self.out.items[1].d, &cand.d);
            self.out.n = 2;
            return;
        }
        if (self.out.n >= MAX) {
            self.out.incomplete = true;
            return;
        }
        self.out.items[self.out.n] = cand.*;
        // The decision's path slices point into its own buffers; rebase them after the copy.
        util.rebaseDecisionSlices(&self.out.items[self.out.n].d, &cand.d);
        self.out.n += 1;
    }

    fn unit(self: *const Gen) *st.Unit {
        return self.c.unit();
    }

    // ---- wait / defend ----

    fn addWait(self: *Gen) void {
        if (!util.canHourglass(self.c.s, self.c.ui)) return;
        var cand = Candidate{ .kind = .wait };
        cand.d.push(.{ .wait_turn = .{ .unit = self.c.ui } });
        self.push(&cand);
    }

    fn addDefend(self: *Gen) void {
        var cand = Candidate{ .kind = .defend };
        cand.d.push(.{ .defend_turn = .{ .unit = self.c.ui } });
        self.push(&cand);
    }

    // ---- shared move pieces ----

    fn movePath(self: *Gen) ?*const path.MovePath {
        if (!self.unit().canMove()) return null;
        return self.c.actualPath();
    }

    /// footprintForCell: getFootprintCellsForPosition at the anchor, whose 2x2 keeps the legacy getCellsAroundPosition
    /// order (x-1,y), (x,y), (x-1,y-1), (x,y-1); other shapes are footprintCellsForAnchor's.
    fn bodyAt(self: *const Gen, a: Cell) engine.Cells {
        const u = self.unit();
        if (u.fw == 2 and u.fh == 2) {
            var out: engine.Cells = .{};
            out.push(.{ .x = a.x - 1, .y = a.y });
            out.push(a);
            out.push(.{ .x = a.x - 1, .y = a.y - 1 });
            out.push(.{ .x = a.x, .y = a.y - 1 });
            return out;
        }
        return ai.footprintForAnchor(u, a);
    }

    /// moveAction(route): the route's cells and the body at its end.
    fn moveTo(self: *Gen, mp: *const path.MovePath, r: *const path.Route, d: *ai.Decision) void {
        const len = mp.routeCells(r, &d.path);
        const body = self.bodyAt(r.cell);
        const cells = body.slice();
        @memcpy(d.targets[0..cells.len], cells);
        d.push(.{ .move_unit = .{ .unit = self.c.ui, .path = d.path[0..len], .target_cells = d.targets[0..cells.len], .has_lava = r.has_lava } });
    }

    // ---- scattered stones (addMountainAttack, scattered branch) ----

    fn addMountainAttack(self: *Gen) void {
        if (!self.opt.mountains) return;
        const s = self.c.s;
        const u = self.unit();
        if (u.isDead()) return;
        if (s.grid.terrain.n_layout == 0) {
            if (s.fight.grid_type == st.GridType.BLOCK_CENTER) self.out.incomplete = true; // the classic mountain
            return;
        }
        var stones: terrain.CenterCells = .{};
        terrain.centerCells(s, &stones);
        const standing = stones.slice();
        if (standing.len == 0) return;
        if (u.target >= 0 and u.target < s.n_units and !s.units[@intCast(u.target)].isDead()) return;
        const base = engine.baseCell(u);
        if (engine.canLandRangeAttack(s, u) and (u.attack_type_selected == AT.RANGE or engine.possibleIncludes(u, AT.RANGE))) {
            // A shooter strikes the nearest stone (Manhattan, first in layout order on ties) from where it stands.
            var target = standing[0];
            var best: i32 = std.math.maxInt(i32);
            for (standing) |cell| {
                const d: i32 = @intCast(@abs(cell.x - base.x) + @abs(cell.y - base.y));
                if (d < best) {
                    best = d;
                    target = cell;
                }
            }
            var cand: Candidate = .{ .kind = .mine, .tcell = target, .stand = base };
            if (u.attack_type_selected != AT.RANGE) cand.d.push(.{ .select_attack_type = .{ .unit = self.c.ui, .attack_type = AT.RANGE } });
            const pos = engine.positionForCell(@floatFromInt(target.x), @floatFromInt(target.y));
            cand.d.push(.{ .obstacle_attack = .{ .attacker = self.c.ui, .target_x = pos[0], .target_y = pos[1], .attack_from = .{ .x = 0, .y = 0 }, .path = &.{}, .has_from = false } });
            self.push(&cand);
            return;
        }
        if (!u.canMove() or u.attack_type_selected == AT.RANGE or !self.canMelee()) return;
        // mountainMeleeStrike: the stationary strike if a stone touches the body, else the cheapest reachable stand
        // touching one (weight, stand x, y, stone x, y; one route per cell in scope).
        var sorted: [st.MAX_STONES]Cell = undefined;
        @memcpy(sorted[0..standing.len], standing);
        std.sort.insertion(Cell, sorted[0..standing.len], {}, struct {
            fn lt(_: void, a: Cell, b: Cell) bool {
                return a.x < b.x or (a.x == b.x and a.y < b.y);
            }
        }.lt);
        const targets = sorted[0..standing.len];
        const Strike = struct { from: Cell, target: Cell, route: ?u16, weight: f64 };
        var best: ?Strike = null;
        if (self.stoneNextTo(targets, base)) |t| {
            if (ai.canLandAt(s, self.c.ui, base)) best = .{ .from = base, .target = t, .route = null, .weight = 0 };
        }
        const mp = self.movePath();
        if (best == null) {
            if (mp) |m| {
                for (m.known(), 0..) |*r, ri| {
                    if (sameCell(r.cell, base) or !std.math.isFinite(r.weight) or !ai.canLandAt(s, self.c.ui, r.cell)) continue;
                    const t = self.stoneNextTo(targets, r.cell) orelse continue;
                    const cand_ = Strike{ .from = r.cell, .target = t, .route = @intCast(ri), .weight = r.weight };
                    if (best) |b| {
                        const better = if (cand_.weight != b.weight) cand_.weight < b.weight else if (cand_.from.x != b.from.x) cand_.from.x < b.from.x else if (cand_.from.y != b.from.y) cand_.from.y < b.from.y else if (cand_.target.x != b.target.x) cand_.target.x < b.target.x else cand_.target.y < b.target.y;
                        if (better) best = cand_;
                    } else best = cand_;
                }
            }
        }
        const strike = best orelse return;
        var cand: Candidate = .{ .kind = .mine, .tcell = strike.target, .stand = strike.from };
        const pos = engine.positionForCell(@floatFromInt(strike.target.x), @floatFromInt(strike.target.y));
        var route_cells: []const Cell = &.{};
        var lava = false;
        if (strike.route) |ri| {
            const r = &mp.?.known()[ri];
            const len = mp.?.routeCells(r, &cand.d.path);
            route_cells = cand.d.path[0..len];
            lava = r.has_lava;
        }
        cand.d.push(.{ .obstacle_attack = .{ .attacker = self.c.ui, .target_x = pos[0], .target_y = pos[1], .attack_from = strike.from, .path = route_cells, .has_lava = lava } });
        self.push(&cand);
    }

    /// The first stone (in x, y order) touching the body at `stand` (legacy footprint order).
    fn stoneNextTo(self: *const Gen, targets: []const Cell, stand: Cell) ?Cell {
        const body = self.bodyAt(stand);
        for (body.slice()) |fc| {
            for (targets) |t| {
                if (@abs(fc.x - t.x) <= 1 and @abs(fc.y - t.y) <= 1) return t;
            }
        }
        return null;
    }

    // ---- moves ----

    // ---- spells (addSpells) ----

    /// pushSpell: one cast_spell action with the given targetId / targetCell; a damage spell carries its valuation.
    fn pushSpell(self: *Gen, raw: u8, target: ?u8, cell: ?Cell, ed: f64, ek: u8) void {
        var cand = Candidate{ .kind = .spell, .spell = raw, .ed = ed, .ek = ek, .tcell = cell };
        if (target) |t| cand.target = t;
        cand.d.push(.{ .cast_spell = .{ .caster = self.c.ui, .spell = raw, .target = target orelse 0, .has_target = target != null, .cell = cell orelse .{ .x = 0, .y = 0 }, .has_cell = cell != null } });
        self.push(&cand);
    }

    const Damage = struct { value: f64, kill: u8 };

    /// offensiveSpellDamage: projectSpellDamageAgainstUnit's damage (util.projectSpell: the Ember Covenant blocks a hit
    /// that is not water, a Water Shield absorbs one that is not fire), capped at the target's cumulative HP, and whether
    /// it kills the stack.
    fn spellDamage(self: *const Gen, spell: spells.CS, cfg: *const st.SpellConfig, ti: u8) Damage {
        const t = &self.c.s.units[ti];
        const landed = spells.damageAgainst(spells.rawDamage(self.unit(), spell, cfg), cfg.element, t);
        const damage = util.projectSpell(self.c.s, self.unit(), t, landed, cfg.element).damage;
        const hp = util.cumulativeHp(t);
        return .{ .value = @min(damage, hp), .kill = if (damage >= hp) 1 else 0 };
    }

    /// A direct offensive cast: estimateLastFuseSpellDamage (given the cast's projection) where it prices the cast, else
    /// offensiveSpellDamage.
    fn directSpellDamage(self: *const Gen, spell: spells.CS, cfg: *const st.SpellConfig, ti: u8) Damage {
        const t = &self.c.s.units[ti];
        const landed = spells.damageAgainst(spells.rawDamage(self.unit(), spell, cfg), cfg.element, t);
        const p = util.projectSpell(self.c.s, self.unit(), t, landed, cfg.element);
        if (fuse.lastFuseSpell(self.c.s, self.unit(), ti, p.damage, p.shield)) |est| return .{ .value = est.net, .kill = if (est.secure) 1 else 0 };
        return self.spellDamage(spell, cfg, ti);
    }

    /// fireballDamage: the aimed target's offensiveSpellDamage, plus the blast over [impact, ring(impact)]
    /// (fireballBlastCells; the impact is the target-body cell the throw entered, reachesAimedTarget having excluded an
    /// interception): every other living unit there, first-seen order, the caster spared; an enemy's damage adds and its
    /// kill counts, an ally's subtracts. No Last Fuse estimate (TypeScript prices Fireball before it).
    fn fireballDamage(self: *const Gen, spell: spells.CS, cfg: *const st.SpellConfig, ti: u8) Damage {
        const s = self.c.s;
        const aimed = self.spellDamage(spell, cfg, ti);
        const t = spells.trajectory(s, self.c.ui, ti) orelse return aimed;
        var cells: spells.Cells = .{};
        cells.push(t.impact);
        var ring: spells.Cells = .{};
        spells.cellsAroundCell(t.impact, &ring);
        for (ring.slice()) |c| cells.push(c);
        var list: Slots = .{};
        affectedUnits(s, cells.slice(), &list, false);
        const opp = engine.opposite(self.unit().team);
        var value = aimed.value;
        var kill = aimed.kill;
        for (list.slice()) |v| {
            if (s.units[v].isDead() or v == self.c.ui or v == ti) continue;
            const d = self.spellDamage(spell, cfg, v);
            if (s.units[v].team == opp) {
                value += d.value;
                if (d.kill == 1) kill = 1;
            } else value -= d.value;
        }
        return .{ .value = value, .kill = kill };
    }

    /// ringOfFireDamage: every other living stack touching the target's body (the caster and the target spared), enemy
    /// damage counted for and friendly damage against; null for an empty ring.
    fn ringDamage(self: *const Gen, spell: spells.CS, cfg: *const st.SpellConfig, ti: u8) ?Damage {
        const s = self.c.s;
        const body = engine.unitCells(&s.units[ti]);
        var ring: spells.Cells = .{};
        spells.cellsAroundFootprint(body.slice(), &ring);
        var caught: Slots = .{};
        affectedUnits(s, ring.slice(), &caught, false);
        var any = false;
        var out: Damage = .{ .value = 0, .kill = 0 };
        for (caught.slice()) |v| {
            if (s.units[v].isDead() or v == self.c.ui or v == ti) continue;
            any = true;
            const d = self.spellDamage(spell, cfg, v);
            if (s.units[v].team != self.unit().team) {
                out.value += d.value;
                if (d.kill != 0) out.kill = 1;
            } else out.value -= d.value;
        }
        return if (any) out else null;
    }

    const Impact = struct { cell: Cell, value: f64, kill: u8, victims: Slots = .{} };

    /// addMeteoriteCastCandidates: every block that can catch an enemy body (Meteor Shower's 3x3 about its centre anchor,
    /// Meteorite's 2x2 up and right of its corner anchor, anchors off every enemy cell, each once) on the board, valued at
    /// the overkill-capped damage it lands on enemies (projectSpellDamageAgainstUnit; a kill flags it); the best block
    /// (first on ties) is the candidate. With the Battle Mage's coverage, Hidden stacks are ignored and every distinct
    /// visible victim list adds its first block after it, a block that lands nothing included when it breaks a Water
    /// Shield.
    /// addAlliesAreaCastCandidates (the Blacksmith's Craft): every 2x2 anchor short of the last row and column (x outer,
    /// y inner) whose cells hold a living ally of the caster, the first anchor of each distinct recipient set only, with
    /// no valuation.
    fn addAlliesArea(self: *Gen, raw: u8) void {
        const s = self.c.s;
        const team = self.unit().team;
        var sets: [256]st.UnitSet = undefined;
        var n_sets: usize = 0;
        var x: i32 = 0;
        while (x < st.GRID - 1) : (x += 1) {
            var y: i32 = 0;
            while (y < st.GRID - 1) : (y += 1) {
                const anchor = Cell{ .x = x, .y = y };
                var recipients: [st.MAX_UNITS]u8 = undefined;
                const n = craftRecipients(s, team, anchor, &recipients);
                if (n == 0) continue;
                var set: st.UnitSet = 0;
                for (recipients[0..n]) |v| set |= engine.unitBit(v);
                var dup = false;
                for (sets[0..n_sets]) |have| {
                    if (have == set) dup = true;
                }
                if (dup) continue;
                if (n_sets == sets.len) {
                    self.out.incomplete = true;
                    return;
                }
                sets[n_sets] = set;
                n_sets += 1;
                self.pushSpell(raw, null, anchor, 0, 0);
            }
        }
    }

    /// addFireWallCastCandidates: a wall worth casting is one an enemy must walk into. For each living, visible enemy
    /// (holder order) at least one cell from the rounded centroid of our living base cells (the caster first), anchors at
    /// 0.25, 0.35 and 0.5 of its approach score threat (max(1, alive) x max(1, max damage)) / frac, each at its first
    /// legal orientation, closest to perpendicular first (index order on ties); strict improvement keeps the first best.
    /// When no sample is legal, a full-grid fallback scores every cell by threat / (1 + its distance to the nearest
    /// sample), plan by plan. A wall is legal when no living unit stands under it and at least one cell lights; it is
    /// offered unvalued at its orientation.
    fn addFireWall(self: *Gen, raw: u8) void {
        const s = self.c.s;
        const team = self.unit().team;
        const opp = engine.opposite(team);
        var sum_x: f64 = 0;
        var sum_y: f64 = 0;
        var na: f64 = 0;
        for ([_]bool{ true, false }) |caster_pass| {
            for (s.holderOrder()) |k| {
                if ((k == self.c.ui) != caster_pass or !util.livingOf(s, k, team)) continue;
                const b = engine.baseCell(&s.units[k]);
                sum_x += @floatFromInt(b.x);
                sum_y += @floatFromInt(b.y);
                na += 1;
            }
        }
        if (na == 0) return;
        const ax = js.round(sum_x / na);
        const ay = js.round(sum_y / na);
        const Plan = struct { threat: f64, orient: [4]u8, samples: [3]Cell };
        var plans: [st.MAX_UNITS]Plan = undefined;
        var np: usize = 0;
        var best: ?struct { cell: Cell, orientation: u8, score: f64 } = null;
        const fracs = [3]f64{ 0.25, 0.35, 0.5 };
        for (s.holderOrder()) |k| {
            if (!util.livingOf(s, k, opp) or s.units[k].isHidden()) continue;
            const e = &s.units[k];
            const ec = engine.baseCell(e);
            const dx = ax - @as(f64, @floatFromInt(ec.x));
            const dy = ay - @as(f64, @floatFromInt(ec.y));
            const approach = hypotInt(dx, dy);
            if (approach < 1) continue;
            const threat = @max(1, e.amount_alive) * @max(1, e.attack_damage_max);
            var plan = Plan{ .threat = threat, .orient = .{ 0, 1, 2, 3 }, .samples = undefined };
            var alignment: [4]f64 = undefined;
            for (0..4) |o| {
                const step = fireWallStep(@intCast(o));
                const wx: f64 = @floatFromInt(step[0]);
                const wy: f64 = @floatFromInt(step[1]);
                alignment[o] = @abs((wx * dx + wy * dy) / (hypotInt(wx, wy) * approach));
            }
            std.sort.insertion(u8, &plan.orient, &alignment, struct {
                fn lt(al: *const [4]f64, a: u8, b: u8) bool {
                    return al[a] < al[b] or (al[a] == al[b] and a < b);
                }
            }.lt);
            for (fracs, 0..) |frac, i| {
                plan.samples[i] = .{
                    .x = @intFromFloat(js.round(@as(f64, @floatFromInt(ec.x)) + dx * frac)),
                    .y = @intFromFloat(js.round(@as(f64, @floatFromInt(ec.y)) + dy * frac)),
                };
            }
            plans[np] = plan;
            np += 1;
            for (plan.samples, fracs) |anchor, frac| {
                const score = threat / @max(frac, 0.01);
                for (plan.orient) |o| {
                    if (!legalFireWall(s, anchor, o)) continue;
                    if (best == null or score > best.?.score) best = .{ .cell = anchor, .orientation = o, .score = score };
                    break;
                }
            }
        }
        if (best == null) {
            for (plans[0..np]) |*plan| {
                var x: i32 = 0;
                while (x < st.GRID) : (x += 1) {
                    var y: i32 = 0;
                    while (y < st.GRID) : (y += 1) {
                        var distance = std.math.inf(f64);
                        for (plan.samples) |sm| distance = @min(distance, hypotInt(@floatFromInt(x - sm.x), @floatFromInt(y - sm.y)));
                        const score = plan.threat / (1 + distance);
                        for (plan.orient) |o| {
                            if (!legalFireWall(s, .{ .x = x, .y = y }, o)) continue;
                            if (best == null or score > best.?.score) best = .{ .cell = .{ .x = x, .y = y }, .orientation = o, .score = score };
                            break;
                        }
                    }
                }
            }
        }
        if (best) |b| {
            var cand = Candidate{ .kind = .spell, .spell = raw, .tcell = b.cell };
            cand.d.push(.{ .cast_spell = .{ .caster = self.c.ui, .spell = raw, .cell = b.cell, .has_cell = true, .orientation = b.orientation } });
            self.push(&cand);
        }
    }

    /// addSmokeCastCandidates: Smoke halves a shot whose ray crosses its 3x3 cloud. Nothing to do without a living enemy
    /// that can shoot. Anchors lie on each enemy shooter's segment (in holder order) to the rounded centroid of the base
    /// cells of our living stacks (the caster first), at 0.45, 0.5, 0.55 and 0.66 of the way, each probed with its
    /// neighbours (0, -1, 1 per axis; every cell once). A cloud whose nine cells are all smokeable scores the enemy damage
    /// it prevents minus the friendly damage it prevents: per shooter, max(0, its best stationary shot before - after),
    /// so a cloud the shooter can bypass by retargeting earns nothing. The best cloud (the first on ties) is offered when
    /// it scores above 0, valued at its score.
    fn addSmoke(self: *Gen, raw: u8) void {
        const s = self.c.s;
        const team = self.unit().team;
        const opp = engine.opposite(team);
        // The enemy shooters, then the allied ones.
        var shooters: [st.MAX_UNITS]u8 = undefined;
        var n_enemy: usize = 0;
        for (s.holderOrder()) |k| {
            if (!util.livingOf(s, k, opp)) continue;
            if (canShootNow(&s.units[k])) {
                shooters[n_enemy] = k;
                n_enemy += 1;
            }
        }
        if (n_enemy == 0) return;
        var allies: [st.MAX_UNITS]u8 = undefined;
        allies[0] = self.c.ui;
        var na: usize = 1;
        for (s.holderOrder()) |k| {
            if (k == self.c.ui or !util.livingOf(s, k, team)) continue;
            allies[na] = k;
            na += 1;
        }
        var sum_x: f64 = 0;
        var sum_y: f64 = 0;
        for (allies[0..na]) |k| {
            const b = engine.baseCell(&s.units[k]);
            sum_x += @floatFromInt(b.x);
            sum_y += @floatFromInt(b.y);
        }
        const count: f64 = @floatFromInt(na);
        const ax = js.round(sum_x / count);
        const ay = js.round(sum_y / count);
        var n = n_enemy;
        for (allies[0..na]) |k| {
            if (canShootNow(&s.units[k])) {
                shooters[n] = k;
                n += 1;
            }
        }
        var before: [st.MAX_UNITS]f64 = undefined;
        for (shooters[0..n], 0..) |k, i| before[i] = self.shooterBest(k);
        var seen: [st.GRID + 2][st.GRID + 2]bool = @splat(@splat(false));
        var best: ?Cell = null;
        var best_score: f64 = 0;
        for (shooters[0..n_enemy]) |k| {
            const ec = engine.baseCell(&s.units[k]);
            const ex: f64 = @floatFromInt(ec.x);
            const ey: f64 = @floatFromInt(ec.y);
            for ([_]f64{ 0.45, 0.5, 0.55, 0.66 }) |frac| {
                const anchor_x: i32 = @intFromFloat(js.round(ex + (ax - ex) * frac));
                const anchor_y: i32 = @intFromFloat(js.round(ey + (ay - ey) * frac));
                for ([_]i32{ 0, -1, 1 }) |ox| for ([_]i32{ 0, -1, 1 }) |oy| {
                    const c = Cell{ .x = anchor_x + ox, .y = anchor_y + oy };
                    // Anchors lie between two board cells, so a probe is at most one cell off the board.
                    if (c.x < -1 or c.y < -1 or c.x > st.GRID or c.y > st.GRID) continue;
                    const sx: usize = @intCast(c.x + 1);
                    const sy: usize = @intCast(c.y + 1);
                    if (seen[sx][sy]) continue;
                    seen[sx][sy] = true;
                    var cloud: [9]Cell = undefined;
                    if (!smokeableCloud(s, c, &cloud)) continue;
                    const score = self.cloudScore(&cloud, shooters[0..n], n_enemy, before[0..n]);
                    if (best == null or score > best_score) {
                        best = c;
                        best_score = score;
                    }
                };
            }
        }
        if (best) |c| {
            if (best_score > 0) self.pushSpell(raw, null, c, best_score, 0);
        }
    }

    /// Math.hypot(x, y) for integer-valued x and y: Bun's hypot equals sqrt(x * x + y * y) on every integer pair of the board
    /// (checked over [-40, 40]^2), and every caller passes integers.
    inline fn hypotInt(x: f64, y: f64) f64 {
        return @sqrt(x * x + y * y);
    }

    /// FireWallOrientation's step (ORIENTATION_STEPS): horizontal, diagonal down, vertical, diagonal up.
    fn fireWallStep(orientation: u8) [2]i32 {
        return switch (orientation % 4) {
            0 => .{ 1, 0 },
            1 => .{ 1, -1 },
            2 => .{ 0, 1 },
            else => .{ 1, 1 },
        };
    }

    /// addFireWallCastCandidates' isLegalWall over fireWallCells (the anchor third of four, -2..+1 along the step): a cell
    /// lights when it is on the board and empty or lava (isFireWallableCell); a living unit under any cell refuses the wall
    /// (a gap the enemy walks round); a stone, a hole, a barrel or the edge just stays unlit. At least one cell must light.
    fn legalFireWall(s: *const st.State, anchor: Cell, orientation: u8) bool {
        const step = fireWallStep(orientation);
        var lit: usize = 0;
        var i: i32 = -2;
        while (i < 2) : (i += 1) {
            const c = Cell{ .x = anchor.x + step[0] * i, .y = anchor.y + step[1] * i };
            if (!engine.cellWithinGrid(c)) continue;
            const o = s.grid.board[@intCast(c.x)][@intCast(c.y)];
            if (o == st.EMPTY or o == st.LAVA) {
                lit += 1;
                continue;
            }
            if (st.isUnitCode(o) and s.units[o - 1].in_holder) return false;
        }
        return lit > 0;
    }

    /// isRangeCapable() && getRangeShots() > 0
    fn canShootNow(x: *const st.Unit) bool {
        return engine.isRangeCapable(x) and engine.getRangeShots(x) > 0;
    }

    /// cellTargetedSpellBlockCells("Smoke", c) (the 3x3 centred on `c`) when every cell passes isSmokeableCell: on the
    /// board and empty or lava (smokeCast's own test).
    fn smokeableCloud(s: *const st.State, c: Cell, out: *[9]Cell) bool {
        var i: usize = 0;
        for ([_]i32{ -1, 0, 1 }) |dx| for ([_]i32{ -1, 0, 1 }) |dy| {
            const x = Cell{ .x = c.x + dx, .y = c.y + dy };
            if (!engine.cellWithinGrid(x)) return false;
            const o = s.grid.board[@intCast(x.x)][@intCast(x.y)];
            if (o != st.EMPTY and o != st.LAVA) return false;
            out[i] = x;
            i += 1;
        };
        return true;
    }

    /// preventedDamage(enemy shooters, cloud) - preventedDamage(allied shooters, cloud): the cloud is laid on the board's
    /// smoke for the evaluation (a hypothetical supplements the live smoke) and lifted again exactly.
    fn cloudScore(self: *const Gen, cloud: *const [9]Cell, shooters: []const u8, n_enemy: usize, before: []const f64) f64 {
        const f = &self.c.s.fight;
        const saved_cells = f.smoke_cells;
        const saved_n = f.n_smoke;
        defer {
            f.smoke_cells = saved_cells;
            f.n_smoke = saved_n;
        }
        for (cloud) |x| {
            if (f.hasSmoke(x.x, x.y)) continue;
            if (f.n_smoke < st.MAX_SMOKE) {
                f.smoke[f.n_smoke] = .{ .x = @intCast(x.x), .y = @intCast(x.y), .laps = 1 };
                f.n_smoke += 1;
            }
            f.smoke_cells[@intCast(x.x)] |= @as(u16, 1) << @intCast(x.y);
        }
        var enemy: f64 = 0;
        var friendly: f64 = 0;
        for (shooters, 0..) |k, i| {
            if (before[i] <= 0) continue;
            const prevented = @max(0, before[i] - self.shooterBest(k));
            if (i < n_enemy) enemy += prevented else friendly += prevented;
        }
        return enemy - friendly;
    }

    /// findBestLegalStationaryRangeAttack(shooter)?.expectedDamage ?? 0, in a generator for the shooter.
    fn shooterBest(self: *const Gen, k: u8) f64 {
        var tc: ai.Ctx = undefined;
        ai.initCtxInto(&tc, self.c.s, k);
        const g = Gen{ .c = &tc, .opt = self.opt, .out = self.out };
        return g.bestStationaryShot();
    }

    /// findBestLegalStationaryRangeAttack: the largest positive value (evaluatePreparedRangeCandidateDamage, stationary)
    /// over addShots' aims (every visible edge of every enemy cell; not the free Through Shot lines), under the board's
    /// smoke as it is now; 0 when no shot scores. addShots' line deduping changes no maximum.
    fn bestStationaryShot(self: *const Gen) f64 {
        const s = self.c.s;
        const u = self.unit();
        if (!engine.canLandRangeAttack(s, u)) return 0;
        if (u.attack_type_selected != AT.RANGE and !engine.possibleIncludes(u, AT.RANGE)) return 0;
        const team = u.team;
        const opp = engine.opposite(team);
        const from = [2]f64{ u.pos_x, u.pos_y };
        const small = engine.isSmall(u);
        const aoe = combat.isSplashShooter(u);
        const through = u.has(.through_shot);
        const shots: u8 = if (combat.doubleShotAbility(u) != null) 2 else 1;
        const prep = self.prepareShot(shots, aoe);
        const forced: i32 = if (u.target >= 0 and u.target < s.n_units and !s.units[@intCast(u.target)].isDead()) @as(i32, u.target) else -1;
        var best: f64 = 0;
        var g: combat.Groups = undefined;
        for (s.holderOrder()) |i_slot| {
            const e = &s.units[i_slot];
            if (!util.livingOf(s, i_slot, opp)) continue;
            if (e.isHidden() or u.cannotAttack(e.uid)) continue;
            const to = [2]f64{ e.pos_x, e.pos_y };
            const e_small = engine.isSmall(e);
            const cells = engine.unitCells(e);
            for (cells.slice()) |cell| {
                for ([_]u8{ 0, 1, 2, 3 }) |side| {
                    if (!combat.sideObservableEx(s, cell, side, team, through, aoe)) continue;
                    if (!through and !util.sideSelectableEx(s, cell, side, from, to, small, e_small, team, through, aoe)) continue;
                    const aim = combat.sideCenter(cell, side, from[0], from[1]);
                    combat.evaluateGroups(&g, s, self.c.ui, from[0], from[1], aim[0], aim[1], through, aoe);
                    if (g.n == 0) continue;
                    const primary = g.first(0);
                    const pu = &s.units[primary];
                    if (pu.isDead() or pu.team != opp or pu.isHidden() or u.cannotAttack(pu.uid)) continue;
                    if (forced >= 0 and forced != @as(i32, primary)) continue;
                    if (!through and engine.cowardBarred(s, u, pu)) continue;
                    if (!through and !aoe and primary != i_slot) continue;
                    const value = self.shotValue(&prep, &g, primary).ed;
                    if (value > 0 and value > best) best = value;
                }
            }
        }
        return best;
    }

    fn addMeteors(self: *Gen, spell: spells.CS, raw: u8, cfg: *const st.SpellConfig) void {
        const s = self.c.s;
        const u = self.unit();
        const raw_damage = spells.rawDamage(u, spell, cfg);
        if (raw_damage <= 0) return;
        const shower = spell == .meteor_shower;
        const spread: []const i32 = if (shower) &.{ -1, 0, 1 } else &.{ 0, 1 };
        const offsets: []const i32 = if (shower) &.{ -1, 0, 1 } else &.{ 0, -1 };
        const preserve = self.opt.meteor_coverage and spell == .meteorite and util.creature(s, self.c.ui) == .battle_mage;
        const opp = engine.opposite(u.team);
        var seen: [st.GRID + 2][st.GRID + 2]bool = @splat(@splat(false));
        var impacts: [64]Impact = undefined;
        var n_impacts: usize = 0;
        var best: ?Impact = null;
        for (s.holderOrder()) |k| {
            if (!util.livingOf(s, k, opp)) continue;
            if (preserve and s.units[k].isHidden()) continue;
            const ec = engine.unitCells(&s.units[k]);
            for (ec.slice()) |cell| for (offsets) |ox| for (offsets) |oy| {
                const anchor = Cell{ .x = cell.x + ox, .y = cell.y + oy };
                const sx: usize = @intCast(anchor.x + 1);
                const sy: usize = @intCast(anchor.y + 1);
                if (seen[sx][sy]) continue;
                seen[sx][sy] = true;
                var cells: spells.Cells = .{};
                var inside = true;
                for (spread) |dx| for (spread) |dy| {
                    const c = Cell{ .x = anchor.x + dx, .y = anchor.y + dy };
                    if (!engine.cellWithinGrid(c)) inside = false;
                    cells.push(c);
                };
                if (!inside) continue;
                var caught: Slots = .{};
                affectedUnits(s, cells.slice(), &caught, false);
                var impact = Impact{ .cell = anchor, .value = 0, .kill = 0 };
                var breaks_shield = false;
                for (caught.slice()) |v| {
                    const t = &s.units[v];
                    if (t.team == u.team or t.isDead()) continue;
                    if (preserve and t.isHidden()) continue;
                    impact.victims.push(v);
                    const p = util.projectSpell(s, u, t, spells.damageAgainst(raw_damage, cfg.element, t), cfg.element);
                    if (p.shield) breaks_shield = true;
                    const hp = util.cumulativeHp(t);
                    impact.value += @min(p.damage, hp);
                    if (p.damage >= hp) impact.kill = 1;
                }
                if (impact.value <= 0 and !(preserve and breaks_shield)) continue;
                if (best == null or impact.value > best.?.value) best = impact;
                if (preserve) {
                    var dup = false;
                    for (impacts[0..n_impacts]) |*have| {
                        if (std.mem.eql(u8, have.victims.slice(), impact.victims.slice())) dup = true;
                    }
                    if (!dup) {
                        if (n_impacts == impacts.len) {
                            self.out.incomplete = true;
                        } else {
                            impacts[n_impacts] = impact;
                            n_impacts += 1;
                        }
                    }
                }
            };
        }
        const b = best orelse return;
        self.pushSpell(raw, null, b.cell, b.value, b.kill);
        for (impacts[0..n_impacts]) |*impact| {
            if (sameCell(impact.cell, b.cell)) continue;
            self.pushSpell(raw, null, impact.cell, impact.value, impact.kill);
        }
    }

    /// The summon branch of addSpells (Summon Wolves): with a body to summon, the first anchor around the caster that
    /// fits (summonableAnchors), and, with no Wolf of the team on the board yet, the fitting anchor whose whole body lies
    /// ahead of every caster cell and nearest the caster's lane (strictly; side boards read y) when it differs; with no
    /// fitting anchor, an existing Wolf is reinforced by an anchorless cast.
    fn addSummon(self: *Gen, raw: u8, cfg: *const st.SpellConfig) void {
        const s = self.c.s;
        const u = self.unit();
        const amount = @floor(u.amount_alive * cfg.power);
        if (amount <= 0) return;
        const sm = s.summons orelse {
            self.out.incomplete = true;
            return;
        };
        if (!sm.present[st.Summons.WOLF]) {
            self.out.incomplete = true;
            return;
        }
        const fw = sm.units[st.Summons.WOLF].fw;
        const fh = sm.units[st.Summons.WOLF].fh;
        const caster = engine.unitCells(u);
        var ring: spells.Cells = .{};
        spells.cellsAroundFootprint(caster.slice(), &ring);
        var anchors: [96]Cell = undefined;
        var n: usize = 0;
        var tried: [96]Cell = undefined;
        var nt: usize = 0;
        for (0..fw) |dx| for (0..fh) |dy| for (ring.slice()) |r| {
            const a = Cell{ .x = r.x + @as(i32, @intCast(dx)), .y = r.y + @as(i32, @intCast(dy)) };
            var dup = false;
            for (tried[0..nt]) |t| {
                if (sameCell(t, a)) dup = true;
            }
            if (dup) continue;
            if (nt < tried.len) {
                tried[nt] = a;
                nt += 1;
            }
            if (spells.seatFree(s, a, fw, fh) and n < anchors.len) {
                anchors[n] = a;
                n += 1;
            }
        };
        var existing = false;
        for (s.holderOrder()) |k| {
            const w = &s.units[k];
            if (w.summoned and w.name_id == s.summon_name_id[st.Summons.WOLF] and w.team == u.team) existing = true;
        }
        if (n == 0) {
            if (existing) self.pushSpell(raw, null, null, 0, 0);
            return;
        }
        self.pushSpell(raw, null, anchors[0], 0, 0);
        if (existing) return;
        const side = s.fight.side_oriented;
        var lane: f64 = 0;
        for (caster.slice()) |cc| lane += @floatFromInt(if (side) cc.y else cc.x);
        lane /= @floatFromInt(caster.len);
        var forward: ?Cell = null;
        var lane_distance = std.math.inf(f64);
        for (anchors[0..n]) |a| {
            const body = engine.cellsForAnchor(a, fw, fh);
            var ahead = true;
            for (body.slice()) |bc| for (caster.slice()) |from| {
                const delta: i32 = if (side) bc.x - from.x else bc.y - from.y;
                const adv = if (u.team == st.Team.LEFT) delta else -delta;
                if (!(adv > 0)) ahead = false;
            };
            if (!ahead) continue;
            var sum: f64 = 0;
            for (body.slice()) |bc| sum += @floatFromInt(if (side) bc.y else bc.x);
            const distance = @abs(sum / @as(f64, @floatFromInt(body.len)) - lane);
            if (distance < lane_distance) {
                forward = a;
                lane_distance = distance;
            }
        }
        if (forward) |f| {
            if (!sameCell(f, anchors[0])) self.pushSpell(raw, null, f, 0, 0);
        }
    }

    /// addSpells: every usable spell in book order. Mass casts (canMassCastSpell), ally spells over the caster then its
    /// living allies (the Wild Regeneration gift only to an ally it is worth more to: no Wild Regeneration of its own,
    /// more max HP; Holy Cross is not in scope), and enemy spells over the living enemies that are not Hidden, through
    /// canCastSpell and the thrown line; a damage spell is valued (Ring of Fire by its ring, empty rings dropped; no
    /// Last Fuse or Fireball in scope). Summons and cell-targeted spells are not ported yet: the list is incomplete.
    fn addSpells(self: *Gen) void {
        const s = self.c.s;
        const u = self.unit();
        const team = u.team;
        const opp = engine.opposite(team);
        for (u.spells[0..u.n_spells]) |*b| {
            const spell = std.enums.fromInt(spells.CS, b.spell) orelse {
                self.out.incomplete = true;
                continue;
            };
            const cfg = &s.spell_cfg[b.spell];
            if (!cfg.loaded) {
                self.out.incomplete = true;
                continue;
            }
            if (!spells.usable(u, b, cfg)) continue;
            if (spell == .summon_wolves and cfg.target == st.SpellTarget.RANDOM_CLOSE_TO_CASTER) {
                self.addSummon(b.spell, cfg);
                continue;
            }
            switch (cfg.target) {
                st.SpellTarget.FREE_CELL => {
                    if (spell == .smoke) {
                        self.addSmoke(b.spell);
                    } else if (spell == .fire_wall) {
                        self.addFireWall(b.spell);
                    } else if (spell == .meteorite or spell == .meteor_shower) self.addMeteors(spell, b.spell, cfg) else self.out.incomplete = true;
                },
                st.SpellTarget.ALLIES_AREA => self.addAlliesArea(b.spell),
                st.SpellTarget.RANDOM_CLOSE_TO_CASTER => self.out.incomplete = true,
                // Castling: the living enemies that are not Hidden, in holder order, through canCastSpell (the same
                // footprint and castlingReach: the swap's anchor in the caster's movement range), aimed at the base cell.
                st.SpellTarget.ENEMY_WITHIN_MOVEMENT_RANGE => {
                    for (s.holderOrder()) |k| {
                        if (!util.livingOf(s, k, opp) or s.units[k].isHidden()) continue;
                        if (spells.canCastSpell(s, self.c.ui, k, spell, cfg)) self.pushSpell(b.spell, k, engine.baseCell(&s.units[k]), 0, 0);
                    }
                },
                st.SpellTarget.ALL_ALLIES, st.SpellTarget.ALL_ENEMIES, st.SpellTarget.ALL_FLYING => {
                    if (spells.canMassCastSpell(s, self.c.ui, spell, cfg)) self.pushSpell(b.spell, null, null, 0, 0);
                },
                st.SpellTarget.ANY_ALLY => {
                    var order: [st.MAX_UNITS + 1]u8 = undefined;
                    var n: usize = 0;
                    order[0] = self.c.ui;
                    n = 1;
                    for (s.holderOrder()) |k| {
                        if (k != self.c.ui and util.livingOf(s, k, team)) {
                            order[n] = k;
                            n += 1;
                        }
                    }
                    for (order[0..n]) |k| {
                        const a = &s.units[k];
                        if (spell == .helping_hand and !util.isHelpingHandRecipient(a)) continue;
                        // a19-wild-regen-gift-v1 (util.Switches.wild_regen_gift): the gift only to an ally it is worth more to.
                        if (spell == .wild_regeneration and util.battle.switches[team].wild_regen_gift and (a.has(.wild_regeneration) or !(a.max_hp > u.max_hp))) continue;
                        if (spells.canCastSpell(s, self.c.ui, k, spell, cfg)) self.pushSpell(b.spell, k, null, 0, 0);
                    }
                },
                st.SpellTarget.ANY_ENEMY => {
                    for (s.holderOrder()) |k| {
                        if (!util.livingOf(s, k, opp) or s.units[k].isHidden()) continue;
                        if (!spells.canCastSpell(s, self.c.ui, k, spell, cfg)) continue;
                        if (!reachesAimedTarget(s, self.c.ui, k, spell)) continue;
                        if (cfg.multiplier == st.SpellMultiplier.UNIT_AMOUNT_DAMAGE) {
                            const d = if (spell == .ring_of_fire)
                                (self.ringDamage(spell, cfg, k) orelse continue)
                            else if (spell == .fireball)
                                self.fireballDamage(spell, cfg, k)
                            else
                                self.directSpellDamage(spell, cfg, k);
                            self.pushSpell(b.spell, k, null, d.value, d.kill);
                        } else self.pushSpell(b.spell, k, null, 0, 0);
                    }
                },
                else => {}, // AUTO and other target types are not cast through cast_spell
            }
        }
    }

    fn addMoves(self: *Gen) void {
        const mp = self.movePath() orelse return;
        const u = self.unit();
        const base = engine.baseCell(u);
        var routes: [path.MAX_ROUTES]u16 = undefined;
        var n: usize = 0;
        for (mp.known(), 0..) |*r, i| {
            if (sameCell(r.cell, base)) continue;
            if (!ai.canLandAt(self.c.s, self.c.ui, r.cell)) continue;
            // retainMoveCandidateBeforeCap: the move's targetCells (its body at the route's cell) must touch the cells.
            if (self.opt.pin_cells) |pin| {
                const body = self.bodyAt(r.cell);
                if (!ai.adjacent(body.slice(), pin)) continue;
            }
            routes[n] = @intCast(i);
            n += 1;
        }
        var kept: [path.MAX_ROUTES]u16 = undefined;
        var kn: usize = n;
        @memcpy(kept[0..n], routes[0..n]);
        if (self.opt.max_moves > 0 and n > self.opt.max_moves) {
            // Nearest-to-an-enemy destinations first (Manhattan to an enemy base cell), equally near ones in the routes'
            // order: every route's place follows from how many are nearer.
            const enemies = self.enemyCells();
            var dist: [path.MAX_ROUTES]u8 = undefined;
            var places: [2 * st.GRID + 1]u16 = @splat(0);
            for (routes[0..n], dist[0..n]) |ri, *d| {
                d.* = enemies.distance(mp.known()[ri].cell);
                places[@as(usize, d.*) + 1] += 1;
            }
            for (1..places.len) |d| places[d] += places[d - 1];
            kn = self.opt.max_moves;
            for (routes[0..n], dist[0..n]) |ri, d| {
                if (places[d] < kn) kept[places[d]] = ri;
                places[d] += 1;
            }
        }
        var cand: Candidate = undefined;
        if (self.opt.enrich) {
            for (routes[0..n]) |ri| {
                self.moveCandidate(mp, &mp.known()[ri], &cand);
                self.enrich(&cand);
            }
        }
        for (kept[0..kn]) |ri| {
            self.moveCandidate(mp, &mp.known()[ri], &cand);
            self.push(&cand);
        }
    }

    /// Built in place: a Decision's path slices point into its own buffers, so a candidate is never returned by value.
    fn moveCandidate(self: *Gen, mp: *const path.MovePath, r: *const path.Route, cand: *Candidate) void {
        cand.* = .{ .kind = .move, .tcell = r.cell };
        self.moveTo(mp, r, &cand.d);
    }

    const Enemies = struct {
        cells: [st.MAX_UNITS]Cell = undefined,
        n: usize = 0,
        /// Manhattan steps to the nearest one's base cell, 0 without any.
        fn distance(self: *const Enemies, cell: Cell) u8 {
            if (self.n == 0) return 0;
            var best: u32 = std.math.maxInt(u8);
            for (self.cells[0..self.n]) |b| best = @min(best, @abs(cell.x - b.x) + @abs(cell.y - b.y));
            return @intCast(best);
        }
    };
    fn enemyCells(self: *const Gen) Enemies {
        const s = self.c.s;
        const team = self.unit().team;
        var out = Enemies{};
        for (s.holderOrder()) |e_slot| {
            const e = &s.units[e_slot];
            if (!e.in_holder or e.isDead() or e.team == team) continue;
            out.cells[out.n] = engine.baseCell(e);
            out.n += 1;
        }
        return out;
    }

    // ---- melee ----

    fn canMelee(self: *const Gen) bool {
        const u = self.unit();
        if (u.has(.no_melee)) return false;
        const sel = u.attack_type_selected;
        if (sel == AT.MELEE or sel == AT.MELEE_MAGIC) return true;
        return engine.possibleIncludes(u, AT.MELEE) or engine.possibleIncludes(u, AT.MELEE_MAGIC);
    }

    /// The candidate's value and kill, and (shots) the expected damage to the primary when it is an enemy.
    const Dmg = struct { ed: f64, ek: u8, primary: f64 = 0 };

    /// meleeDamage: the mean of the melee roll's bounds (native shooters strike at half unless Handyman), capped at the
    /// target's health.
    fn meleeDamage(self: *const Gen, ti: u8) Dmg {
        const u = self.unit();
        const t = &self.c.s.units[ti];
        const atk_mul: f64 = if (u.ability(.double_punch) != null) 2 else 1;
        // Native shooters deal half melee damage unless Handyman removes the penalty.
        const ranged_mul: f64 = if (u.attack_type == AT.RANGE and !u.has(.handyman)) 0.5 else 1;
        // calculateAttackDamageMin/Max(getAttack(), target, false, 0, 1): no synergy power (Piercing Spear).
        const lo = atk_mul * @floor(combat.damageBoundSyn(u, t, u.attack_damage_min, false, 1, 0) * ranged_mul);
        const hi = atk_mul * @floor(combat.damageBoundSyn(u, t, u.attack_damage_max, false, 1, 0) * ranged_mul);
        const hp = util.cumulativeHp(t);
        const effective = @min((lo + hi) / 2, hp);
        return .{ .ed = effective, .ek = if (effective >= hp) 1 else 0 };
    }

    const Pair = struct {
        target: u8,
        cell: Cell,
        route: ?u16,
        ed: f64,
        ek: u8,
        index: u16,
        fn stationary(self: Pair) bool {
            return self.route == null;
        }
        fn coverTarget(self: Pair) u8 {
            return self.target;
        }
    };

    /// One distinct shot (addShots): the resolved first hit, the aim anchor (the aimed enemy, or the first hit of a free
    /// Through Shot line), the edge or free point, its value and its line signature.
    const Shot = struct {
        target: u8,
        aim: u8,
        cell: Cell = .{ .x = 0, .y = 0 },
        side: u8 = 0,
        free: bool = false,
        tx: f64 = 0,
        ty: f64 = 0,
        ed: f64,
        ek: u8,
        /// shotFeatures.primaryTargetDamage
        primary_dmg: f64 = 0,
        index: u16,
        line: u64,
        fn stationary(_: Shot) bool {
            return true;
        }
        /// Coverage preserves every declared aim anchor (special lines may aim through a rear stack).
        fn coverTarget(self: Shot) u8 {
            return self.aim;
        }
    };

    fn shotCandidate(self: *Gen, sh: *const Shot, cand: *Candidate) void {
        cand.* = .{ .kind = .shot, .target = sh.target, .ed = sh.ed, .ek = sh.ek, .primary_dmg = sh.primary_dmg };
        if (self.unit().attack_type_selected != AT.RANGE) cand.d.push(.{ .select_attack_type = .{ .unit = self.c.ui, .attack_type = AT.RANGE } });
        if (sh.free) {
            // A free line names no stack: the engine resolves its victims from the ray.
            cand.d.push(.{ .range_attack = .{ .attacker = self.c.ui, .target = 0, .free = true, .tx = sh.tx, .ty = sh.ty } });
        } else cand.d.push(.{ .range_attack = .{ .attacker = self.c.ui, .target = sh.aim, .aim_cell = sh.cell, .aim_side = sh.side } });
    }

    /// prepareRangeCandidateDamage: the attacker-only terms of every aim of one decision (the team's synergy power;
    /// Through Shot's, else a splash's ability multiplier; the second volley's multiplier with the Dual Strike Charm;
    /// a physical AOE's Giant's Maul; Quiver of Echoes' bonus volley chance; whether ordinary arrows spend only on a
    /// hit; Deep Wounds per landed hit; Paralysis' cut in the shared multiplier). Broken Aegis is not in the engine.
    const Prepared = struct {
        syn: f64,
        physical_aoe: bool,
        through: bool,
        shared: f64,
        second: f64,
        on_hit_only: bool,
        wounds_per_hit: f64,
        /// Giant's Maul's power on a physical AOE, else null.
        maul: ?f64,
        /// getBonusRangedAttackChance / 100.
        echo: f64,
    };

    fn prepareShot(self: *const Gen, shots: u8, aoe: bool) Prepared {
        const u = self.unit();
        const syn = u.syn_power;
        const through_ab = u.ability(.through_shot);
        const aoe_ab: ?*const st.Ability = if (through_ab == null and aoe) (u.ability(.area_throw) orelse u.ability(.large_caliber)) else null;
        const special = through_ab orelse aoe_ab;
        var second: f64 = 0;
        if (shots > 1) {
            // An area second volley repeats the first at full power; each takes the Dual Strike Charm on top.
            if (combat.doubleShotAbility(u)) |ds| second = artifacts.dualStrike(u, if (aoe_ab != null) 1 else abilities.abilityMultiplierSyn(u, ds, syn));
        }
        const physical_aoe = special != null;
        return .{
            .syn = syn,
            .physical_aoe = physical_aoe,
            .through = through_ab != null,
            // the special ability's multiplier, then a Paralysis effect's cut ((100 - power) / 100)
            .shared = (if (special) |a| abilities.abilityMultiplierSyn(u, a, syn) else 1) * (abilities.paralysisFactor(u) orelse 1),
            .second = second,
            .on_hit_only = special == null and !u.has(.chakram),
            .wounds_per_hit = woundsPerHit(u, syn),
            .maul = if (physical_aoe) (if (u.buffs.get(.giants_maul)) |gm| gm.power else null) else null,
            .echo = artifacts.echoChance(self.c.s, u) / 100,
        };
    }

    /// deepWoundsPowerPerHit: calculateDeepWoundsCount over the held Deep Wounds cards, Made of Fire's term included.
    fn woundsPerHit(u: *const st.Unit, syn: f64) f64 {
        if (u.ability_mask & st.AbilityId.DEEP_WOUNDS_MASK == 0) return 0;
        var stacked: f64 = 0;
        var held = false;
        const mof = artifacts.madeOfFire(u);
        inline for (st.AbilityId.DEEP_WOUNDS) |id| {
            if (u.ability(id)) |a| {
                stacked += (a.power / abilities.MAX_UNIT_STACK_POWER) * engine.getStackPower(u) + artifacts.fireTerm(mof, a.power);
                held = true;
            }
        }
        if (!held) return 0;
        return js.toFixed(@max(0, stacked + engine.getLuck(u) + syn), 1);
    }

    const Mods = struct {
        raw_min: f64,
        raw_max: f64,
        wounds: f64,
        prep: *const Prepared,
        aoe_mult: f64,

        /// applyEngineVolleyModifiers: the shared and volley multipliers with the target's Deep Wounds after
        /// `landed` prior hits, under one floor, then a physical AOE's Giant's Maul and victim multiplier (status
        /// resist, Mechanism), each floored.
        fn apply(self: *const Mods, raw: f64, volley: f64, landed: f64) f64 {
            const wounds = js.toFixed(self.wounds + self.prep.wounds_per_hit * landed, 1);
            var adjusted = @floor(raw * self.prep.shared * volley * (1 + wounds / 100));
            if (self.prep.physical_aoe) {
                if (self.prep.maul) |power| adjusted = @floor(adjusted * (1 + power / 100));
                adjusted = @floor(adjusted * self.aoe_mult);
            }
            return adjusted;
        }
        fn mean(self: *const Mods, second_volley: bool, landed: f64) f64 {
            const m: f64 = if (second_volley) self.prep.second else 1;
            return (self.apply(self.raw_min, m, landed) + self.apply(self.raw_max, m, landed)) / 2;
        }
    };

    /// estimateShieldedRangedDamage: the volley outcomes in order (a miss, then a hit), an absorbing shield taking the
    /// first positive hit, a hit spending an arrow (an ordinary miss only when arrows spend on any shot) at the cost of
    /// a volley at `ammo`, Deep Wounds repricing later hits, and Quiver of Echoes' bonus volley (the first volley again,
    /// at its chance).
    fn shieldedDamage(u: *const st.Unit, ammo: ?*const st.Unit, hp: f64, hit: f64, first: f64, second: f64, prep: *const Prepared, shield: bool, mods: ?*const Mods) f64 {
        const State = struct { damage: f64, shield: bool, spent: f64, p: f64, landed: f64 };
        var states: [32]State = undefined;
        var n: usize = 1;
        states[0] = .{ .damage = 0, .shield = shield, .spent = 0, .p = 1, .landed = 0 };
        const Volley = struct {
            fn run(st_: *[32]State, n_: *usize, uu: *const st.Unit, ammo_: ?*const st.Unit, hp_: f64, hit_: f64, base: f64, second_volley: bool, chance: f64, spends: bool, on_hit_only: bool, m: ?*const Mods) void {
                var next: [32]State = undefined;
                var k: usize = 0;
                for (st_[0..n_.*]) |state| {
                    if (state.damage >= hp_ or fuse.shotsAfter(uu, ammo_, state.spent) <= 0) {
                        next[k] = state;
                        k += 1;
                        continue;
                    }
                    if (chance < 1) {
                        next[k] = state;
                        next[k].p = state.p * (1 - chance);
                        k += 1;
                    }
                    const damage = if (m) |mm| mm.mean(second_volley, state.landed) else base;
                    for ([_]bool{ false, true }) |h| {
                        const w = state.p * chance * (if (h) hit_ else 1 - hit_);
                        if (w <= 0) continue;
                        const positive = h and damage > 0;
                        next[k] = .{
                            .damage = @min(hp_, state.damage + (if (positive and !state.shield) damage else 0)),
                            .shield = state.shield and !positive,
                            .spent = state.spent + @as(f64, if (spends and (h or !on_hit_only)) 1 else 0),
                            .p = w,
                            .landed = state.landed + @as(f64, if (h and !(positive and state.shield)) 1 else 0),
                        };
                        k += 1;
                    }
                }
                st_.* = next;
                n_.* = k;
            }
        };
        Volley.run(&states, &n, u, ammo, hp, hit, first, false, 1, true, prep.on_hit_only, mods);
        if (prep.second > 0) Volley.run(&states, &n, u, ammo, hp, hit, second, true, 1, !prep.through, prep.on_hit_only, mods);
        if (prep.echo > 0) Volley.run(&states, &n, u, ammo, hp, hit, first, false, prep.echo, true, prep.on_hit_only, mods);
        var sum: f64 = 0;
        for (states[0..n]) |state| sum += state.p * state.damage;
        return sum;
    }

    /// evaluatePreparedRangeCandidateDamage (stationary, no Last Fuse in scope): over the shot's groups (every group
    /// of a Through Shot, else the first, whose splash ring it holds), each unit once at its group's divisor: the
    /// hit chance's expected damage of the first and (when the arrows allow) second volley capped at the stack's
    /// health, the arrow-on-hit outcome tree for an ordinary Double Shot, the shielded estimate when the target absorbs
    /// a hit or Deep Wounds grow per hit; enemies add, every other unit subtracts; a kill only on the primary.
    fn shotValue(self: *const Gen, prep: *const Prepared, g: *const combat.Groups, primary: u8) Dmg {
        const s = self.c.s;
        const u = self.unit();
        const opp = engine.opposite(u.team);
        // A stationary ordinary shot whose ray holds one enemy stack: estimateLastFuseRangedDamage, when it prices it.
        if (!prep.physical_aoe and g.n == 1 and g.group(0).len == 1) {
            const only = g.group(0)[0];
            if (s.units[only].team == opp) {
                if (fuse.lastFuseRanged(s, u, only, g.divisors[0])) |f| {
                    // directDamage: the primary estimate, else the blow and blasts before friendly losses.
                    const direct = f.primary orelse f.net + f.friendly;
                    return .{ .ed = f.net, .ek = if (only == primary and f.secure) 1 else 0, .primary = if (only == primary) direct else 0 };
                }
            }
        }
        // The arrows spend against the first impact (Through Shot's one arrow pays for the line): Dense Flesh's cost.
        const ammo: ?*const st.Unit = if (prep.through or g.n == 0 or g.group(0).len == 0) null else &s.units[g.first(0)];
        const second_mul: f64 = if (fuse.shotsAfter(u, ammo, 1) > 0) prep.second else 0;
        const spent_volleys: f64 = if (prep.through or second_mul == 0) 1 else 2;
        const bonus_available = fuse.shotsAfter(u, ammo, spent_volleys) > 0;
        const groups: usize = if (prep.through) g.n else @min(1, g.n);
        var value: f64 = 0;
        var kill: u8 = 0;
        var primary_dmg: f64 = 0;
        var counted: st.UnitSet = 0;
        for (0..groups) |k| for (g.group(k)) |ti| {
            if (counted & engine.unitBit(ti) != 0) continue;
            counted |= engine.unitBit(ti);
            const t = &s.units[ti];
            const divisor = g.divisors[k];
            const mods = Mods{
                .raw_min = combat.damageBoundSyn(u, t, u.attack_damage_min, true, divisor, prep.syn),
                .raw_max = combat.damageBoundSyn(u, t, u.attack_damage_max, true, divisor, prep.syn),
                .wounds = abilities.activeDeepWounds(u, t),
                .prep = prep,
                .aoe_mult = combat.physicalAoeMultiplier(s, t),
            };
            const first_min = mods.apply(mods.raw_min, 1, 0);
            const first_max = mods.apply(mods.raw_max, 1, 0);
            const second_min = if (prep.second != 0) mods.apply(mods.raw_min, prep.second, 0) else 0;
            const second_max = if (prep.second != 0) mods.apply(mods.raw_max, prep.second, 0) else 0;
            const hp = util.cumulativeHp(t);
            const first_c = (first_min + first_max) / 2;
            const second_c = (second_min + second_max) / 2;
            const hit = 1 - @min(100, @max(0, abilities.missChance(u, t))) / 100;
            const miss = 1 - hit;
            var effective = if (second_mul > 0)
                hit * miss * @min(first_c, hp) + miss * hit * @min(second_c, hp) + hit * hit * @min(first_c + second_c, hp)
            else
                hit * @min(first_c, hp);
            if (prep.on_hit_only and (prep.second > 0 or prep.echo > 0)) {
                // Ordinary missed arrows spend nothing: each outcome keeps its own budget for a second shot or Echo.
                effective = 0;
                for ([_][3]f64{ .{ 0, miss, 0 }, .{ first_c, hit, 1 } }) |o1| {
                    if (o1[1] == 0) continue;
                    const follow = prep.second > 0 and fuse.shotsAfter(u, ammo, o1[2]) > 0;
                    const seconds: []const [3]f64 = if (follow) &[_][3]f64{ .{ 0, miss, o1[2] }, .{ second_c, hit, o1[2] + 1 } } else &[_][3]f64{.{ 0, 1, o1[2] }};
                    for (seconds) |o2| {
                        if (o2[1] == 0) continue;
                        const native = @min(o1[0] + o2[0], hp);
                        const echo_damage = if (prep.echo > 0 and fuse.shotsAfter(u, ammo, o2[2]) > 0)
                            prep.echo * hit * (@min(o1[0] + o2[0] + first_c, hp) - native)
                        else
                            0;
                        effective += o1[1] * o2[1] * (native + echo_damage);
                    }
                }
            } else if (prep.echo > 0 and bonus_available) {
                for ([_][2]f64{ .{ 0, miss }, .{ first_c, hit } }) |o1| {
                    const seconds: []const [2]f64 = if (second_mul > 0) &[_][2]f64{ .{ 0, miss }, .{ second_c, hit } } else &[_][2]f64{.{ 0, 1 }};
                    for (seconds) |o2| {
                        effective += o1[1] * o2[1] * prep.echo * hit * (@min(o1[0] + o2[0] + first_c, hp) - @min(o1[0] + o2[0], hp));
                    }
                }
            }
            // target.willAbsorbIncomingHit(unit): the covenant or the Water Shield.
            const shield = abilities.absorbsBy(s, t, u);
            if (shield or prep.wounds_per_hit > 0) {
                effective = shieldedDamage(u, ammo, hp, hit, first_c, second_c, prep, shield, if (prep.wounds_per_hit > 0) &mods else null);
            }
            if (t.team == opp) {
                value += effective;
                if (ti == primary and effective >= hp) kill = 1;
                if (ti == primary) primary_dmg = effective;
            } else value -= effective;
        };
        return .{ .ed = value, .ek = kill, .primary = primary_dmg };
    }

    /// lineSignatureOf: (divisor, stack ids) per group in ray order, hashed.
    fn lineHash(s: *const st.State, g: *const combat.Groups) u64 {
        var h = std.hash.Wyhash.init(0);
        for (0..g.n) |k| {
            h.update(std.mem.asBytes(&g.divisors[k]));
            const members = g.group(k);
            h.update(&[_]u8{@intCast(members.len)});
            for (members) |m| h.update(&[_]u8{s.units[m].uid});
        }
        return h.final();
    }

    /// addShots: every enemy (not Hidden, not the gazer) x observable edge (selectable, unless Through Shot), through the
    /// engine's evaluation (Through Shot's line to the field edge, a splash shooter's rings); the first hit must be a
    /// living enemy that is not Hidden or the gazer, the forced target when one lives, and not Cowardice-barred (unless
    /// Through Shot); a plain shot's first hit must be the aimed enemy. Aims are deduped per aimed enemy by their line.
    /// With throughShotFreeAim, a Through Shot also samples a 3x3 grid inside every enemy cell and keeps the free lines
    /// no earlier line reached. Then the cap, enrichment and the challengers.
    fn addShots(self: *Gen) void {
        const s = self.c.s;
        const u = self.unit();
        if (!engine.canLandRangeAttack(s, u)) return;
        if (u.attack_type_selected != AT.RANGE and !engine.possibleIncludes(u, AT.RANGE)) return;
        const team = u.team;
        const opp = engine.opposite(team);
        const from = [2]f64{ u.pos_x, u.pos_y };
        const small = engine.isSmall(u);
        const aoe = combat.isSplashShooter(u);
        const through = u.has(.through_shot);
        const shots: u8 = if (combat.doubleShotAbility(u) != null) 2 else 1;
        const prep = self.prepareShot(shots, aoe);
        const forced: i32 = if (u.target >= 0 and u.target < s.n_units and !s.units[@intCast(u.target)].isDead()) @as(i32, u.target) else -1;
        var found: [160]Shot = undefined;
        var nf: usize = 0;
        var g: combat.Groups = undefined;
        for (s.holderOrder()) |i_slot| {
            const i: usize = i_slot;
            const e = &s.units[i_slot];
            if (!util.livingOf(s, i, opp)) continue;
            if (e.isHidden() or u.cannotAttack(e.uid)) continue;
            const ei: u8 = @intCast(i);
            const to = [2]f64{ e.pos_x, e.pos_y };
            const e_small = engine.isSmall(e);
            const cells = engine.unitCells(e);
            for (cells.slice()) |cell| {
                for ([_]u8{ 0, 1, 2, 3 }) |side| {
                    if (!combat.sideObservableEx(s, cell, side, team, through, aoe)) continue;
                    if (!through and !util.sideSelectableEx(s, cell, side, from, to, small, e_small, team, through, aoe)) continue;
                    const aim = combat.sideCenter(cell, side, from[0], from[1]);
                    combat.evaluateGroups(&g, s, self.c.ui, from[0], from[1], aim[0], aim[1], through, aoe);
                    if (g.n == 0) continue;
                    const primary = g.first(0);
                    const pu = &s.units[primary];
                    if (pu.isDead() or pu.team != opp or pu.isHidden() or u.cannotAttack(pu.uid)) continue;
                    if (forced >= 0 and forced != @as(i32, primary)) continue;
                    if (!through and engine.cowardBarred(s, u, pu)) continue;
                    if (!through and !aoe and primary != ei) continue;
                    const line = lineHash(s, &g);
                    var dup = false;
                    for (found[0..nf]) |*f| if (!f.free and f.aim == ei and f.line == line) {
                        dup = true;
                    };
                    if (dup) continue;
                    if (nf >= found.len) {
                        self.out.incomplete = true;
                        continue;
                    }
                    const dmg = self.shotValue(&prep, &g, primary);
                    found[nf] = .{ .target = primary, .aim = ei, .cell = cell, .side = side, .ed = dmg.ed, .ek = dmg.ek, .primary_dmg = dmg.primary, .index = @intCast(nf), .line = line };
                    nf += 1;
                }
            }
        }
        if (through and self.opt.through_free_aim) {
            const inset = engine.HALF - 1;
            for (s.holderOrder()) |i_slot| {
                const i: usize = i_slot;
                const e = &s.units[i_slot];
                if (!util.livingOf(s, i, opp)) continue;
                if (e.isHidden() or u.cannotAttack(e.uid)) continue;
                const cells = engine.unitCells(e);
                for (cells.slice()) |cell| {
                    const centre = engine.positionForCell(@floatFromInt(cell.x), @floatFromInt(cell.y));
                    for ([_]f64{ -inset, 0, inset }) |dx| for ([_]f64{ -inset, 0, inset }) |dy| {
                        const tx = js.round(centre[0] + dx);
                        const ty = js.round(centre[1] + dy);
                        if (!engine.positionWithinGrid(tx, ty)) continue;
                        combat.evaluateGroups(&g, s, self.c.ui, from[0], from[1], tx, ty, true, aoe);
                        if (g.n == 0) continue;
                        const primary = g.first(0);
                        const pu = &s.units[primary];
                        if (pu.isDead() or pu.team != opp or pu.isHidden() or u.cannotAttack(pu.uid)) continue;
                        if (forced >= 0 and forced != @as(i32, primary)) continue;
                        const line = lineHash(s, &g);
                        var seen = false;
                        for (found[0..nf]) |*f| if (f.line == line) {
                            seen = true;
                        };
                        if (seen) continue;
                        if (nf >= found.len) {
                            self.out.incomplete = true;
                            continue;
                        }
                        const dmg = self.shotValue(&prep, &g, primary);
                        found[nf] = .{ .target = primary, .aim = primary, .free = true, .tx = tx, .ty = ty, .ed = dmg.ed, .ek = dmg.ek, .primary_dmg = dmg.primary, .index = @intCast(nf), .line = line };
                        nf += 1;
                    };
                }
            }
        }
        var kept: [1024]u16 = undefined;
        var kn: usize = nf;
        for (0..nf) |i| kept[i] = @intCast(i);
        if (self.opt.max_shots > 0 and nf > self.opt.max_shots) kn = capAttack(found[0..nf], self.opt.max_shots, self.opt.coverage, &kept);
        var cand: Candidate = undefined;
        // Shot enrichment is unconditional (it predates the opt-in metadata enrichment).
        for (found[0..nf]) |*sh| {
            self.shotCandidate(sh, &cand);
            self.enrich(&cand);
        }
        for (kept[0..kn]) |i| {
            self.shotCandidate(&found[i], &cand);
            self.push(&cand);
        }
    }

    /// One area-throw aim (addAreaThrows): the aimed cell, the engine's first affected unit, the first affected enemy
    /// (the pressure target), the value and kill, and the kill the cap reads.
    const Throw = struct {
        cell: Cell,
        primary: u8,
        pressure: u8,
        ed: f64,
        ek: u8,
        kill: u8,
        index: u16,
        fn stationary(_: Throw) bool {
            return true;
        }
        fn coverTarget(self: Throw) u8 {
            return self.pressure;
        }
    };

    /// addAreaThrows (an active Area Throw with arrows and RANGE selectable): every free (or lava) cell on the ring of
    /// a living enemy's cells, deduped in enemy/cell order; the throw lands where the splash ray to it first enters an
    /// enemy (projectAreaThrowTargetCell), else on it; its 3x3 (ring order, the centre last) lists every unit once, as
    /// two identical groups at the divisor to the impact; the first listed unit must not be the gazer and must be the
    /// forced target when one lives, and some listed unit must be an enemy. Valued as a splash shot.
    fn addAreaThrows(self: *Gen) void {
        const s = self.c.s;
        const u = self.unit();
        if (!u.has(.area_throw) or engine.getRangeShots(u) <= 0) return;
        if (u.attack_type_selected != AT.RANGE and !engine.possibleIncludes(u, AT.RANGE)) return;
        const opp = engine.opposite(u.team);
        const shots: u8 = if (combat.doubleShotAbility(u) != null) 2 else 1;
        const prep = self.prepareShot(shots, true);
        const forced: i32 = if (u.target >= 0 and u.target < s.n_units and !s.units[@intCast(u.target)].isDead()) @as(i32, u.target) else -1;
        var seen: [st.GRID + 2][st.GRID + 2]bool = @splat(@splat(false));
        var pool: [256]Cell = undefined;
        var np: usize = 0;
        for (s.holderOrder()) |k| {
            if (!util.livingOf(s, k, opp)) continue;
            const ec = engine.unitCells(&s.units[k]);
            for (ec.slice()) |cell| {
                var ring: spells.Cells = .{};
                spells.cellsAroundCell(cell, &ring);
                for (ring.slice()) |c| {
                    if (c.x < -1 or c.y < -1 or c.x > st.GRID or c.y > st.GRID) continue;
                    const sx: usize = @intCast(c.x + 1);
                    const sy: usize = @intCast(c.y + 1);
                    if (seen[sx][sy]) continue;
                    seen[sx][sy] = true;
                    if (!engine.cellWithinGrid(c)) continue;
                    const o = s.grid.board[@intCast(c.x)][@intCast(c.y)];
                    if (o != st.EMPTY and o != st.LAVA) continue; // a unit, a stone or a hole refuses the aim
                    if (np < pool.len) {
                        pool[np] = c;
                        np += 1;
                    }
                }
            }
        }
        var found: [256]Throw = undefined;
        var nf: usize = 0;
        var g: combat.Groups = undefined;
        for (pool[0..np]) |aim| {
            const aim_pos = engine.positionForCell(@floatFromInt(aim.x), @floatFromInt(aim.y));
            combat.evaluateGroups(&g, s, self.c.ui, u.pos_x, u.pos_y, aim_pos[0], aim_pos[1], false, true);
            const target = if (g.n > 0) g.entry[0] else aim;
            const pos = engine.positionForCell(@floatFromInt(target.x), @floatFromInt(target.y));
            var ring: spells.Cells = .{};
            spells.cellsAroundCell(target, &ring);
            ring.push(target);
            var list: Slots = .{};
            affectedUnits(s, ring.slice(), &list, true);
            if (list.len == 0) continue;
            const primary = list.items[0];
            if (u.cannotAttack(s.units[primary].uid) or (forced >= 0 and forced != @as(i32, primary))) continue;
            var pressure: ?u8 = null;
            for (list.slice()) |v| {
                if (s.units[v].team == opp) {
                    pressure = v;
                    break;
                }
            }
            const pt = pressure orelse continue;
            const divisor = util.rangeDivisorAt(u, pos[0], pos[1], u.pos_x, u.pos_y);
            var tg: combat.Groups = undefined;
            tg.reset();
            for (0..2) |_| {
                for (list.slice()) |v| {
                    tg.members[tg.n_members] = v;
                    tg.n_members += 1;
                }
                tg.divisors[tg.n] = divisor;
                tg.entry[tg.n] = target;
                tg.n += 1;
                tg.start[tg.n] = tg.n_members;
            }
            const dmg = self.shotValue(&prep, &tg, primary);
            const pressure_kill = if (self.opt.coverage and pt != primary) self.shotValue(&prep, &tg, pt).ek else dmg.ek;
            if (nf >= found.len) {
                self.out.incomplete = true;
                continue;
            }
            found[nf] = .{ .cell = aim, .primary = primary, .pressure = pt, .ed = dmg.ed, .ek = if (self.opt.coverage) pressure_kill else dmg.ek, .kill = dmg.ek, .index = @intCast(nf) };
            nf += 1;
        }
        var kept: [1024]u16 = undefined;
        var kn: usize = nf;
        for (0..nf) |i| kept[i] = @intCast(i);
        if (self.opt.max_throws > 0 and nf > self.opt.max_throws) kn = capAttack(found[0..nf], self.opt.max_throws, self.opt.coverage, &kept);
        var cand: Candidate = undefined;
        if (self.opt.enrich) {
            for (found[0..nf]) |*t| {
                self.throwCandidate(t, &cand);
                self.enrich(&cand);
            }
        }
        for (kept[0..kn]) |i| {
            self.throwCandidate(&found[i], &cand);
            self.push(&cand);
        }
    }

    fn throwCandidate(self: *Gen, t: *const Throw, cand: *Candidate) void {
        cand.* = .{ .kind = .throw, .target = t.primary, .tcell = t.cell, .ed = t.ed, .ek = t.kill };
        if (self.opt.coverage) {
            cand.pressure = t.pressure;
            cand.pressure_ek = t.ek; // the pressure target's kill under coverage
        }
        if (self.unit().attack_type_selected != AT.RANGE) cand.d.push(.{ .select_attack_type = .{ .unit = self.c.ui, .attack_type = AT.RANGE } });
        cand.d.push(.{ .area_throw_attack = .{ .attacker = self.c.ui, .target_cell = t.cell } });
    }

    fn meleeCandidate(self: *Gen, mp: ?*const path.MovePath, p: *const Pair, cand: *Candidate) void {
        cand.* = .{ .kind = .melee, .target = p.target, .stand = p.cell, .ed = p.ed, .ek = p.ek };
        const u = self.unit();
        // meleeAttackTypeSelectionPrefix
        if (u.attack_type_selected != AT.MELEE and u.attack_type_selected != AT.MELEE_MAGIC) {
            if (engine.possibleIncludes(u, AT.MELEE)) {
                cand.d.push(.{ .select_attack_type = .{ .unit = self.c.ui, .attack_type = AT.MELEE } });
            } else if (engine.possibleIncludes(u, AT.MELEE_MAGIC)) {
                cand.d.push(.{ .select_attack_type = .{ .unit = self.c.ui, .attack_type = AT.MELEE_MAGIC } });
            }
        }
        const base = engine.baseCell(u);
        if (p.route) |ri| {
            if (!sameCell(p.cell, base)) self.moveTo(mp.?, &mp.?.known()[ri], &cand.d);
        }
        cand.d.push(.{ .melee_attack = .{ .attacker = self.c.ui, .target = p.target, .attack_from = p.cell, .path = &.{} } });
    }

    fn addMelee(self: *Gen) void {
        if (!self.canMelee()) return;
        const s = self.c.s;
        const u = self.unit();
        const team = u.team;
        var targets: [st.MAX_UNITS]u8 = undefined;
        var target_cells: [st.MAX_UNITS]engine.Cells = undefined;
        var nt: usize = 0;
        const forced: i32 = if (u.target >= 0 and u.target < s.n_units and !s.units[@intCast(u.target)].isDead()) @as(i32, u.target) else -1;
        for (s.holderOrder()) |i_slot| {
            const i: usize = i_slot;
            const e = &s.units[i_slot];
            if (!e.in_holder or e.isDead() or e.team == team) continue;
            // meleeTargets: not Hidden (Disguise), not a stack Cowardice bars, the forced target only, not the Terrifying
            // Gaze gazer.
            if (e.isHidden() or engine.cowardBarred(s, u, e) or u.cannotAttack(e.uid)) continue;
            if (forced >= 0 and forced != @as(i32, @intCast(i))) continue;
            targets[nt] = @intCast(i);
            target_cells[nt] = engine.unitCells(e);
            nt += 1;
        }
        if (nt == 0) return;
        var damage: [st.MAX_UNITS]?Dmg = @splat(null);
        const base = engine.baseCell(u);
        const mine = engine.unitCells(u);
        var pairs: [1024]Pair = undefined;
        var np: usize = 0;
        const add = struct {
            fn f(g: *Gen, dmg: *[st.MAX_UNITS]?Dmg, ps: *[1024]Pair, n: *usize, ti: u8, cell: Cell, route: ?u16) void {
                if (n.* >= ps.len) {
                    g.out.incomplete = true;
                    return;
                }
                if (dmg[ti] == null) dmg[ti] = g.meleeDamage(ti);
                var v = dmg[ti].?;
                // A Last Fuse army: estimateLastFuseMeleeDamage replaces the plain estimate where it prices the strike.
                if (g.unit().buffs.find(.last_fuse) != null) {
                    const own = engine.baseCell(g.unit());
                    var shape: fuse.MeleeShape = .{};
                    if (route) |ri| {
                        if (cell.x != own.x or cell.y != own.y) {
                            const mp = g.movePath().?;
                            const r = &mp.known()[ri];
                            // the move's path: the route's cells from the start (MovePath.routeCells)
                            var len: usize = 0;
                            var cur: ?*const path.Route = r;
                            while (cur) |x| : (len += 1) cur = if (x.parent < 0) null else &mp.routes[@intCast(x.parent)];
                            shape = .{ .moved = true, .charge = @floatFromInt(len), .lava = r.has_lava };
                        }
                    }
                    if (fuse.lastFuseMelee(g.c.s, g.c.ui, ti, shape, cell)) |est| v = .{ .ed = est.net, .ek = if (est.secure) 1 else 0 };
                }
                ps[n.*] = .{ .target = ti, .cell = cell, .route = route, .ed = v.ed, .ek = v.ek, .index = @intCast(n.*) };
                n.* += 1;
            }
        }.f;
        // In-place strikes: enemies already adjacent to the current footprint.
        for (targets[0..nt], target_cells[0..nt]) |ti, cells| {
            if (ai.adjacent(cells.slice(), mine.slice())) add(self, &damage, &pairs, &np, ti, base, null);
        }
        // Move-and-strike: every reachable stand whose footprint touches a target. meleeCumulativeHpAfterMove: with a Fire
        // Wall on the board, or Cowardice on a lava route (Made of Fire's max hp), a moving stand takes the projected walk's
        // hp (a walk that ends the actor's turn drops the stand) and Cowardice is checked at it.
        const coward = engine.cowardly(s, u);
        const current = util.cumulativeHp(u);
        if (self.movePath()) |mp| {
            for (mp.known(), 0..) |*r, ri| {
                if (!ai.canLandAt(s, self.c.ui, r.cell)) continue;
                const body = ai.footprintForAnchor(u, r.cell);
                var post_hp = current;
                if (!ai.sameCell(r.cell, base)) {
                    if (s.fight.n_fire == 0 and (!coward or !r.has_lava)) {
                        if (!(u.amount_alive > 0)) continue;
                    } else {
                        var route_buf: [64]Cell = undefined;
                        const len = mp.routeCells(r, &route_buf);
                        const projected = firewall.projectPostMove(s, self.c.ui, route_buf[0..len], body.slice(), r.has_lava);
                        if (!projected.available) continue;
                        post_hp = firewall.stackHp(projected);
                    }
                }
                for (targets[0..nt], target_cells[0..nt]) |ti, cells| {
                    if (coward and post_hp < util.cumulativeHp(&s.units[ti])) continue;
                    if (ai.adjacent(body.slice(), cells.slice())) add(self, &damage, &pairs, &np, ti, r.cell, @intCast(ri));
                }
            }
        }
        const mp = self.movePath();
        var kept: [1024]u16 = undefined;
        var kn: usize = np;
        for (0..np) |i| kept[i] = @intCast(i);
        if (self.opt.max_melee > 0 and np > self.opt.max_melee) {
            kn = capAttack(pairs[0..np], self.opt.max_melee, self.opt.coverage, &kept);
        }
        var cand: Candidate = undefined;
        if (self.opt.enrich) {
            // Only a matching melee target can share the incumbent's action signature.
            const target = meleeTargetOf(&self.out.items[0].d);
            for (pairs[0..np]) |*p| {
                if (p.target != target) continue;
                self.meleeCandidate(mp, p, &cand);
                self.enrich(&cand);
            }
        }
        for (kept[0..kn]) |i| {
            self.meleeCandidate(mp, &pairs[i], &cand);
            self.push(&cand);
        }
    }
};

/// capAttackCandidates on melee pairs or shots (anything with target, ed, ek, a stationary flag and its source index):
/// by expected damage (stable), or with target coverage first.
fn capAttack(pairs: anytype, cap: usize, coverage: bool, out: *[1024]u16) usize {
    const P = @TypeOf(pairs);
    const n = pairs.len;
    var order: [1024]u16 = undefined;
    for (0..n) |i| order[i] = @intCast(i);
    if (!coverage) {
        std.sort.insertion(u16, order[0..n], pairs, struct {
            fn lt(ps: P, a: u16, b: u16) bool {
                return ps[b].ed < ps[a].ed;
            }
        }.lt);
        for (0..cap) |i| out[i] = order[i];
        return cap;
    }
    const precedes = struct {
        fn f(ps: P, a: u16, b: u16) bool {
            const l = ps[a];
            const r = ps[b];
            if (l.ek != r.ek) return l.ek > r.ek;
            if (l.ed != r.ed) return l.ed > r.ed;
            const ls = l.stationary();
            const rs = r.stationary();
            if (ls != rs) return ls;
            return l.index < r.index;
        }
    }.f;
    // Best delivery per distinct target, in first-seen order of the target.
    var best: [st.MAX_UNITS]i32 = @splat(-1);
    var first_seen: [st.MAX_UNITS]u8 = undefined;
    var nt: usize = 0;
    for (0..n) |i| {
        const t = pairs[i].coverTarget();
        if (best[t] < 0) {
            best[t] = @intCast(i);
            first_seen[nt] = t;
            nt += 1;
        } else if (precedes(pairs, @intCast(i), @intCast(best[t]))) best[t] = @intCast(i);
    }
    var used: [1024]bool = @splat(false);
    var k: usize = 0;
    for (first_seen[0..nt]) |t| {
        out[k] = @intCast(best[t]);
        used[@intCast(best[t])] = true;
        k += 1;
    }
    var fill: [1024]u16 = undefined;
    var nf: usize = 0;
    for (0..n) |i| if (!used[i]) {
        fill[nf] = @intCast(i);
        nf += 1;
    };
    std.sort.insertion(u16, fill[0..nf], pairs, precedes);
    const budget = @max(cap, nt);
    for (fill[0..nf]) |i| {
        if (k >= budget) break;
        out[k] = i;
        k += 1;
    }
    return @min(k, budget);
}

/// isOneModelDecoy: a one-creature stack whose creature has a bigger living stack in its army.
fn isOneModelDecoy(s: *const st.State, ti: i16) bool {
    if (ti < 0) return false;
    const t = &s.units[@intCast(ti)];
    if (t.isDead() or t.amount_alive > 1) return false;
    for (s.holderOrder()) |i_slot| {
        const i: usize = i_slot;
        const o = &s.units[i_slot];
        if (i == @as(usize, @intCast(ti)) or !o.in_holder or o.isDead() or o.team != t.team) continue;
        if (o.creature_id == t.creature_id and o.amount_alive > 1) return true;
    }
    return false;
}

fn meleeTargetOf(d: *const ai.Decision) i16 {
    for (d.slice()) |a| if (a == .melee_attack) return a.melee_attack.target;
    return -1;
}

/// enumerateCandidates for unit `c.ui` with `incumbent` as candidate 0.
pub fn enumerate(c: *ai.Ctx, incumbent: *const ai.Decision, opt: Options, out: *Set) void {
    out.* = .{};
    var g = Gen{ .c = c, .opt = opt, .out = out };
    var inc = Candidate{ .kind = .incumbent };
    util.copyDecision(&inc.d, incumbent);
    g.push(&inc);
    if (opt.spells_only) {
        g.addSpells();
        if (out.incomplete) util.unsupported = true;
        return;
    }
    if (opt.shots_only) {
        g.addShots();
        if (out.incomplete) util.unsupported = true;
        return;
    }
    if (opt.ranged_best) {
        g.addShots();
        g.addAreaThrows();
        if (out.incomplete) util.unsupported = true;
        return;
    }
    g.addWait();
    g.addDefend();
    g.addMelee();
    g.addMountainAttack();
    g.addShots();
    g.addAreaThrows();
    g.addSpells();
    g.addMoves();
    // a19-decoy-aware-v1 (on unless A19_DECOY_AWARE_<SIDE>=0: util.Switches.decoy_aware): no challenger strikes a
    // one-model decoy while another candidate strikes a real stack. Candidate 0 always stays.
    var real = false;
    if (util.battle.switches[c.unit().team].decoy_aware) for (out.slice()) |*cand| {
        const t = meleeTargetOf(&cand.d);
        if (t >= 0 and !isOneModelDecoy(c.s, t)) real = true;
    };
    if (real) {
        var k: usize = 1;
        for (1..out.n) |i| {
            if (isOneModelDecoy(c.s, meleeTargetOf(&out.items[i].d))) continue;
            if (k != i) {
                out.items[k] = out.items[i];
                util.rebaseDecisionSlices(&out.items[k].d, &out.items[i].d);
            }
            k += 1;
        }
        out.n = k;
    }
    // A list this port cannot complete (a class not generated yet, or more than MAX candidates; TypeScript has no cap)
    // makes the decision unsupported: decideV08 refuses it.
    if (out.incomplete) util.unsupported = true;
}

/// v08BlacksmithCraftRecipientsAt: the living units of `team` on the Craft block at `anchor` (the anchor, +x, +y and
/// +x+y; evaluateAffectedUnits' first-seen order, each once), sorted by id. Returns how many it wrote.
pub fn craftRecipients(s: *const st.State, team: u8, anchor: Cell, out: *[st.MAX_UNITS]u8) usize {
    const cells = [4]Cell{
        anchor,
        .{ .x = anchor.x + 1, .y = anchor.y },
        .{ .x = anchor.x, .y = anchor.y + 1 },
        .{ .x = anchor.x + 1, .y = anchor.y + 1 },
    };
    var list: Slots = .{};
    affectedUnits(s, &cells, &list, false);
    var n: usize = 0;
    for (list.slice()) |v| {
        const x = &s.units[v];
        if (x.team != team or x.isDead()) continue;
        out[n] = v;
        n += 1;
    }
    std.sort.insertion(u8, out[0..n], s, struct {
        fn lt(st_: *const st.State, a: u8, b: u8) bool {
            return util.idLess(st_, a, b);
        }
    }.lt);
    return n;
}

/// prioritizeV08BlacksmithCraft's catalog (maxMoveDestinations 1, maxMeleePairs 6, maxShotAims 4, maxAreaThrowCells 2).
pub const CRAFT = Options{ .max_moves = 1, .max_melee = 6, .max_shots = 4, .max_throws = 2, .enrich = true };
/// The boundary options (enumerateV08BoundaryCandidates without mountain strikes).
pub const BOUNDARY = Options{ .max_moves = 1, .max_melee = 8, .max_shots = 6, .max_throws = 4, .enrich = true, .meteor_coverage = true };
/// The boundary census without the Battle Mage's Meteorite coverage: repairV07ForbiddenTargetDecision's options and
/// v0.8's support roles' (enumerateSupportCandidates).
pub const REPAIR_V07 = Options{ .max_moves = 1, .max_melee = 8, .max_shots = 6, .max_throws = 4, .enrich = true };
pub const SUPPORT = REPAIR_V07;
/// enumerateV08BoundaryCandidates with mountain strikes (the cemetery pass).
pub const BOUNDARY_MOUNTAINS = Options{ .max_moves = 1, .max_melee = 8, .max_shots = 6, .max_throws = 4, .enrich = true, .mountains = true, .meteor_coverage = true };
/// prioritizeV08A13FinishDecision's options.
pub const FINISH = Options{ .max_moves = 1, .max_melee = 8, .max_shots = 6, .max_throws = 4, .enrich = true, .coverage = true };
