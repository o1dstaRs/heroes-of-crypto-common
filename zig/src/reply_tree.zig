//! The reply tree (the server's docs/ai_reply_tree_research.md): how a bot seat's search spends its rollouts. The
//! candidates share a number of them, and each goes to the candidate that looks best so far, with a bonus for the ones
//! tried little. In the first unit-turns after the candidate the unit to move, of either side, chooses its move the same
//! way: by the net's word on every option (fight_net.zig `prefer`) and by the rollouts that took it. The script plays the
//! rest, and the net judges the game (rollout.zig `NetLeaf`).
//!
//! Dice differ from rollout to rollout, so a node stands for the moves that led to it, not for one position, and an option
//! is known by what it does (rollout.zig `optionKey`).

const std = @import("std");

pub const Settings = struct {
    /// Rollouts the candidates share, and the most one of them gets.
    games: u32,
    most: u32,
    /// The candidates' estimates from an earlier pass: each counts as `faith` rollouts. That pass played a candidate's
    /// first `from` chance indexes, so its rollouts here begin after them.
    priors: []const f64,
    faith: f64,
    from: u32 = 0,
    /// How much a candidate's uncertainty speaks for it.
    explore: f64,
    /// Unit-turns after the candidate that belong to the tree.
    depth: u32,
    /// How many rollouts the net's word on an option counts for there, and how much an option's uncertainty speaks for it.
    option_faith: f64,
    option_explore: f64,
};
pub const MOST_CANDIDATES = 64;
pub const MOST_DEPTH = 8;
/// Options of one turn (v08/cand.zig MAX), and spare room for those other dice bring.
const MOST_OPTIONS = 64;
const SPARE = 4;
const MAX_NODES = 8192;
const MAX_EDGES = 131_072;
const NONE = std.math.maxInt(u32);

/// A move of one turn.
const Edge = struct { key: u64, sum: f64, visits: u32, child: u32 };
/// A unit's turn after the moves above it; which unit is up may depend on the dice, so its siblings are other units'.
const Node = struct {
    unit: u32,
    sibling: u32,
    first: u32,
    count: u32,
    room: u32,
    visits: u32,
    /// What the rollouts gave beyond the words of the moves they took, each word against the best one.
    beyond: f64,
};
const Step = struct { node: u32, edge: u32, turn: u32, ours: bool, word: f64 };
const Root = struct { sum: f64 = 0, visits: u32 = 0, child: u32 = NONE, illegal: bool = false };

inline fn number(n: u32) f64 {
    return @floatFromInt(n);
}

pub const Tree = struct {
    settings: *const Settings,
    roots: [MOST_CANDIDATES]Root,
    /// Rollouts so far, the best estimate the candidates came with, and what the rollouts gave beyond the estimates, each
    /// against that best one.
    played: u32,
    top: f64,
    beyond: f64,
    nodes: [MAX_NODES]Node,
    n_nodes: u32,
    edges: [MAX_EDGES]Edge,
    n_edges: u32,
    /// The rollout being played: its candidate, its moves in the tree, and the net's answers with their unit-turns.
    candidate: u32,
    path: [MOST_DEPTH]Step,
    steps: u32,
    said: [32]f64,
    turns: [32]u32,
    answers: u32,

    pub fn begin(t: *Tree, s: *const Settings) void {
        t.settings = s;
        t.roots = @splat(.{});
        t.played = 0;
        t.top = std.mem.max(f64, s.priors);
        t.beyond = 0;
        t.n_nodes = 0;
        t.n_edges = 0;
        t.steps = 0;
        t.answers = 0;
    }
    /// The candidate of the next rollout; null when each is illegal or has had its most.
    pub fn next(t: *Tree) ?u32 {
        t.steps = 0;
        t.answers = 0;
        const s = t.settings;
        const base = t.level();
        const spread = @log(1 + number(t.played));
        var best: ?u32 = null;
        var best_score: f64 = 0;
        for (s.priors, t.roots[0..s.priors.len], 0..) |prior, root, k| {
            if (root.illegal or root.visits >= s.most) continue;
            const weight = s.faith + number(root.visits);
            const score = (s.faith * (base + prior - t.top) + root.sum) / weight + s.explore * @sqrt(spread / weight);
            if (best == null or score > best_score) {
                best = @intCast(k);
                best_score = score;
            }
        }
        t.candidate = best orelse return null;
        return best;
    }
    /// What the best estimate is worth in these rollouts: they need not play like the ones it came from, and what they give
    /// beyond the estimates lifts every candidate alike.
    fn level(t: *const Tree) f64 {
        return (t.settings.faith * t.top + t.beyond) / (t.settings.faith + number(t.played));
    }
    /// The rollout gave its candidate `value`; -infinity: the candidate is illegal.
    pub fn credit(t: *Tree, value: f64) void {
        const root = &t.roots[t.candidate];
        if (value == -std.math.inf(f64)) {
            root.illegal = true;
            return;
        }
        t.played += 1;
        root.visits += 1;
        root.sum += value;
        t.beyond += value - (t.settings.priors[t.candidate] - t.top);
    }
    /// A candidate's worth, its estimate counted with its rollouts, and how many those were.
    pub fn worth(t: *const Tree, k: usize) struct { f64, u32 } {
        const root = &t.roots[k];
        if (root.illegal) return .{ -std.math.inf(f64), root.visits };
        const faith = t.settings.faith;
        return .{ (faith * (t.level() + t.settings.priors[k] - t.top) + root.sum) / (faith + number(root.visits)), root.visits };
    }

    /// The net's answer before unit-turn `turn` (0 is the first after the candidate), for the root's side.
    pub fn say(t: *Tree, turn: u32, chance: f64) void {
        if (t.answers == t.said.len) return;
        t.said[t.answers] = chance;
        t.turns[t.answers] = turn;
        t.answers += 1;
    }
    /// The node of `unit`'s turn after the rollout's moves so far; null when there is no room for a new one.
    fn node(t: *Tree, unit: u32, options: u32) ?u32 {
        const from = if (t.steps == 0) &t.roots[t.candidate].child else &t.edges[t.path[t.steps - 1].edge].child;
        var at = from.*;
        while (at != NONE) : (at = t.nodes[at].sibling) if (t.nodes[at].unit == unit) return at;
        const room = @min(options + SPARE, MOST_OPTIONS);
        if (t.n_nodes == MAX_NODES or t.n_edges + room > MAX_EDGES) return null;
        at = t.n_nodes;
        t.nodes[at] = .{ .unit = unit, .sibling = from.*, .first = t.n_edges, .count = 0, .room = room, .visits = 0, .beyond = 0 };
        t.n_nodes += 1;
        t.n_edges += room;
        from.* = at;
        return at;
    }
    /// The option `unit` takes in unit-turn `turn`. `keys` say what the options do, `words` are win chances against each
    /// other, `chance` is the unit's side's; `ours`: that is the root's side. Null when the tree is full or this deep: the
    /// caller plays on without it.
    pub fn choose(t: *Tree, unit: u32, ours: bool, turn: u32, keys: []const u64, words: []const f64, chance: f64) ?usize {
        const s = t.settings;
        if (t.steps == @min(s.depth, MOST_DEPTH)) return null;
        const at = t.node(unit, @intCast(keys.len)) orelse return null;
        const here = &t.nodes[at];
        const top = std.mem.max(f64, words);
        const base = (s.option_faith * chance + here.beyond) / (s.option_faith + number(here.visits));
        const spread = @log(1 + number(here.visits));
        var best: ?usize = null;
        var best_edge: u32 = 0;
        var best_score: f64 = 0;
        for (keys, words, 0..) |key, word, i| {
            const e = t.edge(here, key, i) orelse continue;
            const weight = s.option_faith + number(t.edges[e].visits);
            const value = (s.option_faith * (base + word - top) + t.edges[e].sum) / weight + s.option_explore * @sqrt(spread / weight);
            if (best == null or value > best_score) {
                best = i;
                best_edge = e;
                best_score = value;
            }
        }
        const i = best orelse return null;
        t.path[t.steps] = .{ .node = at, .edge = best_edge, .turn = turn, .ours = ours, .word = words[i] - top };
        t.steps += 1;
        return i;
    }
    /// The edge of the option `key`, which mostly lies where its list has it; null when the node has no room for it.
    fn edge(t: *Tree, here: *Node, key: u64, place: usize) ?u32 {
        if (place < here.count and t.edges[here.first + place].key == key) return @intCast(here.first + place);
        for (t.edges[here.first..][0..here.count], 0..) |*e, i| if (e.key == key) return @intCast(here.first + i);
        if (here.count == here.room) return null;
        const e = here.first + here.count;
        t.edges[e] = .{ .key = key, .sum = 0, .visits = 0, .child = NONE };
        here.count += 1;
        return e;
    }
    /// The rollout's end: each move is worth the mean of the answers after it. `rest` answers were never reached because the
    /// game ended with `result`.
    pub fn finish(t: *Tree, rest: u32, result: f64) void {
        for (t.path[0..t.steps]) |step| {
            var sum = result * number(rest);
            var count = rest;
            for (t.said[0..t.answers], t.turns[0..t.answers]) |chance, turn| if (turn > step.turn) {
                sum += chance;
                count += 1;
            };
            if (count == 0) continue;
            const mean = sum / number(count);
            const value = if (step.ours) mean else 1 - mean;
            const here = &t.nodes[step.node];
            here.visits += 1;
            here.beyond += value - step.word;
            t.edges[step.edge].visits += 1;
            t.edges[step.edge].sum += value;
        }
    }
};
threadlocal var trees: [1]Tree = undefined;
/// The thread's tree.
pub fn own() *Tree {
    return &trees[0];
}

const TEST = Settings{ .games = 200, .most = 200, .priors = &.{ 0.5, 0.52, 0.3 }, .faith = 4, .explore = 0.05, .depth = 2, .option_faith = 4, .option_explore = 0.05 };

test "the candidates share the rollouts: the best gets most, an illegal one none" {
    const t = try std.testing.allocator.create(Tree);
    defer std.testing.allocator.destroy(t);
    t.begin(&TEST);
    // The estimates favour the second; the rollouts, which all give more than the estimates did, the first.
    for (0..200) |r| {
        const k = t.next().?;
        if (r == 0) try std.testing.expectEqual(@as(u32, 1), k);
        t.credit(([_]f64{ 0.8, 0.7, 0.5 })[k]);
    }
    const first = t.worth(0);
    try std.testing.expect(first[1] > 120 and t.worth(1)[1] > 5 and t.worth(2)[1] < 40);
    try std.testing.expect(first[0] > t.worth(1)[0] and t.worth(1)[0] > t.worth(2)[0] and @abs(first[0] - 0.8) < 0.02);
    try std.testing.expectEqual(@as(u32, 200), first[1] + t.worth(1)[1] + t.worth(2)[1]);

    const few = Settings{ .games = 9, .most = 2, .priors = &.{ 0.5, 0.52, 0.3 }, .faith = 4, .explore = 0.05, .depth = 0, .option_faith = 4, .option_explore = 0 };
    t.begin(&few);
    while (t.next()) |k| t.credit(if (k == 1) -std.math.inf(f64) else 0.5);
    try std.testing.expectEqual(@as(u32, 2), t.worth(0)[1]);
    try std.testing.expectEqual(@as(u32, 2), t.worth(2)[1]);
    try std.testing.expect(t.worth(1)[0] == -std.math.inf(f64) and t.worth(1)[1] == 0 and std.math.isFinite(t.worth(0)[0]));
}

test "a turn starts with the net's favourite and leaves it when the rollouts are against it" {
    const t = try std.testing.allocator.create(Tree);
    defer std.testing.allocator.destroy(t);
    t.begin(&TEST);
    const keys = [_]u64{ 11, 12, 13 };
    const words = [_]f64{ 0, 0.03, -0.2 };
    var taken: [3]u32 = @splat(0);
    for (0..200) |r| {
        t.candidate = 0;
        t.steps = 0;
        t.answers = 0;
        t.say(0, 0.5);
        const i = t.choose(7, true, 0, &keys, &words, 0.5).?;
        if (r == 0) try std.testing.expectEqual(@as(usize, 1), i);
        taken[i] += 1;
        t.say(2, if (i == 0) 0.6 else 0.5);
        t.finish(0, 0);
    }
    try std.testing.expect(taken[0] > 150 and taken[1] > 5 and taken[2] < 20);
    // The other side's unit wants the root's chance low; the game's result stands for the answers it never reached.
    t.begin(&TEST);
    taken = @splat(0);
    for (0..200) |_| {
        t.candidate = 0;
        t.steps = 0;
        const i = t.choose(7, false, 0, &keys, &words, 0.5).?;
        taken[i] += 1;
        t.finish(1, if (i == 0) 0.6 else 0.5);
    }
    try std.testing.expect(taken[1] > 150);
    // Another unit up after the same moves has a turn of its own, an option that is new gets a place, and depth ends it.
    t.steps = 0;
    try std.testing.expectEqual(@as(usize, 0), t.choose(8, true, 0, &.{99}, &.{0}, 0.5).?);
    try std.testing.expectEqual(@as(usize, 1), t.choose(8, true, 1, &.{ 99, 11 }, &.{ 0, 0.5 }, 0.5).?);
    try std.testing.expect(t.choose(8, true, 2, &keys, &words, 0.5) == null);
    try std.testing.expectEqual(@as(u32, 3), t.n_nodes);
}
