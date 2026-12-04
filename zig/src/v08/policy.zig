//! The v0.8 policy (src/ai/versions/v0_8.ts StrategyV0_8.decideTurn), flattened: the inheritance chain v0.1 ... v0.7
//! with v0.8's overrides baked in, then v0.8's passes. Only the code v0.8 runs is ported (owner scope, 2026-11-25:
//! v0.1 and v0.8 only). Each level reports its output to an optional layer hook, which the layer check compares
//! with the recorder's layer log (zig/parity/v08/layers.ts) inside real v0.8 battles.

const std = @import("std");
const rec = @import("../recording.zig");
const st = @import("../state.zig");
const ai = @import("../ai.zig");
const lv2 = @import("lv2.zig");
const lv3 = @import("lv3.zig");
const lv4 = @import("lv4.zig");
const lv5 = @import("lv5.zig");
const lv6 = @import("lv6.zig");
const lv7 = @import("lv7.zig");
const lv8 = @import("lv8.zig");

/// The A19 source ledger pins (src/ai/versions/v0_8_a19_profile.ts V08_A19_SOURCE_LEDGER) of the TypeScript this port
/// mirrors, at the version it mirrors. test/simulation/native_v08_mirrors.test.ts fails when one of these pins moves
/// without this table: port the TypeScript change into src/v08 (or confirm it does not change what a rollout plays),
/// then copy the new sha256 here. Only that test reads it, so nothing changes at runtime. It exists because common
/// f7dac365 changed v0_8.ts's Cemetery pass without the port, and native rollouts silently left TypeScript's from
/// 2026-11-28 until the port caught up.
pub const MirroredPin = struct { role: []const u8, sha256: []const u8 };
pub const MIRRORED_LEDGER = [_]MirroredPin{
    .{ .role = "native-v08-combat", .sha256 = "40cc306de66f13184a9da73dda79040d2604839bc9ed4b7a33986d02a282909a" }, // src/ai/versions/v0_8.ts
    .{ .role = "last-fuse-catalog", .sha256 = "feceda7ef44f7ba356c015247b40f3cec61e1231c8821a94a10a43b46fb8e7f4" }, // src/ai/candidates.ts
    .{ .role = "ranged-target-selection", .sha256 = "f47adcd3f056d8b834d49e95b60aa5d701355206c310ed6613725341f4471302" }, // src/ai/versions/v0_2.ts
    .{ .role = "ranged-action-validation", .sha256 = "171ef6adfa1c4efb14b89caed09c0e3701829fe3ed957be9d618906003116a8f" }, // src/ai/versions/v0_4.ts
    .{ .role = "last-fuse-estimates", .sha256 = "c30b7fefd4174b5e9062e4fec0e608da9ef42d7e61d7f342cb651e499a8926f0" }, // src/ai/last_fuse_estimate.ts
    .{ .role = "player-ranged-aim", .sha256 = "c2032e7689700e930e90f890bd9e8dc1cb3835945dbcb9817470ac455a2947c9" }, // src/grid/grid_math.ts
};

/// Observes each level's output: its name (the recorder's layer names: "v0.1" ... "v0.7", then the v0.8 passes),
/// its actions and the random state on entry and return.
pub const LayerHook = struct {
    ctx: *anyopaque,
    f: *const fn (ctx: *anyopaque, name: []const u8, actions: []const rec.Action, rin: u32, rout: u32) void,
};

pub threadlocal var hook: ?LayerHook = null;

pub inline fn note(name: []const u8, out: *const ai.Decision, s: *const st.State, rin: u32) void {
    if (hook) |h| h.f(h.ctx, name, out.slice(), rin, s.rng.state);
}

/// The top of the chain a run stops at (`hoc-sim v08 layers --top`), for checking a partial port.
pub const Level = enum { v01, v02, v03, v04, v05, v06, v07, v08 };

pub fn levelFromName(n: []const u8) ?Level {
    if (std.mem.eql(u8, n, "v0.1")) return .v01;
    if (std.mem.eql(u8, n, "v0.2")) return .v02;
    if (std.mem.eql(u8, n, "v0.3")) return .v03;
    if (std.mem.eql(u8, n, "v0.4")) return .v04;
    if (std.mem.eql(u8, n, "v0.5")) return .v05;
    if (std.mem.eql(u8, n, "v0.6")) return .v06;
    if (std.mem.eql(u8, n, "v0.7")) return .v07;
    if (std.mem.eql(u8, n, "v0.8")) return .v08;
    return null;
}

/// StrategyV0_1.decideTurn on the decision's context, as a later version runs it (no responded-victim preference).
pub fn v01(c: *ai.Ctx, out: *ai.Decision) void {
    const rin = c.s.rng.state;
    c.prefer_responded = false;
    ai.decideWith(c, out);
    note("v0.1", out, c.s, rin);
}

/// The production v0.8 policy for native rollouts: decides unit `ui` on `s` with the whole chain and every v0.8 pass
/// (production switches; util.battle must hold this battle's table). False when a pass this board needs is not
/// ported, so the caller fails the call instead of guessing.
pub fn decideV08(s: *st.State, ui: u8, out: *ai.Decision) bool {
    var c: ai.Ctx = undefined;
    ai.initCtxInto(&c, s, ui);
    out.* = .{};
    return lv8.decide(&c, out);
}

/// Runs the chain up to `top` for unit `ui`; false when the v0.8 top refuses the board (a pass or term not ported).
pub fn decideTo(s: *st.State, ui: u8, out: *ai.Decision, top: Level) bool {
    var c: ai.Ctx = undefined;
    ai.initCtxInto(&c, s, ui);
    out.* = .{};
    switch (top) {
        .v01 => v01(&c, out),
        .v02 => lv2.decide(&c, out),
        .v03 => lv3.decide(&c, out),
        .v04 => lv4.decide(&c, out),
        .v05 => lv5.decide(&c, out),
        .v06 => lv6.decide(&c, out),
        .v07 => lv7.decide(&c, out),
        .v08 => return lv8.decide(&c, out),
    }
    return true;
}
