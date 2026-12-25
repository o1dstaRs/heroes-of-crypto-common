const std = @import("std");

pub fn build(b: *std.Build) void {
    const target = b.standardTargetOptions(.{});
    const optimize = b.standardOptimizeOption(.{ .preferred_optimize_mode = .ReleaseFast });

    // The common commit the artifacts are built from: hoc_build_info reports it, and the bridge refuses a library built
    // from another revision than the TypeScript it runs beside (src/simulation/native_rollouts.ts checks it by default).
    // `-Dcommon-sha` names it; otherwise `git rev-parse HEAD`, with "-dirty" for local changes under zig/, or "unknown".
    const options = b.addOptions();
    options.addOption([]const u8, "common_sha", b.option([]const u8, "common-sha", "Common commit embedded in hoc_build_info (default: git HEAD, \"-dirty\" with local changes under zig/)") orelse gitCommonSha(b));

    // libc: the learned leaves' sigmoid calls the C library's `exp` (src/v08/util.zig, src/rollout.zig), as Bun's
    // Math.exp does. On Linux build for the system glibc (x86_64-linux-gnu, dynamic), not static musl: musl's exp can
    // differ from glibc's in the last bit, which flips exact ties against the TypeScript search.
    const mod = b.createModule(.{
        .root_source_file = b.path("src/main.zig"),
        .target = target,
        .optimize = optimize,
        .link_libc = true,
    });
    mod.addOptions("build_options", options);
    const exe = b.addExecutable(.{ .name = "hoc-sim", .root_module = mod });
    b.installArtifact(exe);

    const run = b.addRunArtifact(exe);
    run.addPassthruArgs();
    b.step("run", "Run hoc-sim (parity | bench) <recording.jsonl>").dependOn(&run.step);

    // The bridge's shared library (zig/BRIDGE.md): zig-out/lib/libhocsim.dylib on macOS, libhocsim.so on Linux.
    const lib_mod = b.createModule(.{
        .root_source_file = b.path("src/ffi.zig"),
        .target = target,
        .optimize = optimize,
        .link_libc = true,
    });
    lib_mod.addOptions("build_options", options);
    const lib = b.addLibrary(.{ .linkage = .dynamic, .name = "hocsim", .root_module = lib_mod });
    b.step("lib", "Build the bridge's shared library (zig-out/lib/libhocsim)").dependOn(&b.addInstallArtifact(lib, .{}).step);

    // The browser's module (zig/BRIDGE.md, "WebAssembly"): the same C ABI as the shared library, as a wasm32-wasi
    // reactor with every hoc_* export. `zig build wasm -Drelease=true` writes zig-out/bin/hocsim.wasm.
    const wasm_mod = b.createModule(.{
        .root_source_file = b.path("src/ffi.zig"),
        // Zig's baseline WebAssembly CPU (lime1) and SIMD, which evaluates the fight net 2.7 times as fast (2026-12-25).
        // Every current browser has both; one without refuses the module, and its bots search on the server.
        .target = b.resolveTargetQuery(.{
            .cpu_arch = .wasm32,
            .os_tag = .wasi,
            .cpu_features_add = std.Target.wasm.featureSet(&.{.simd128}),
        }),
        .optimize = optimize,
        .link_libc = true,
        .strip = true,
    });
    wasm_mod.addOptions("build_options", options);
    const wasm = b.addExecutable(.{ .name = "hocsim", .root_module = wasm_mod });
    wasm.entry = .disabled;
    wasm.rdynamic = true;
    wasm.wasi_exec_model = .reactor;
    b.step("wasm", "Build the browser's WebAssembly module (zig-out/bin/hocsim.wasm)").dependOn(&b.addInstallArtifact(wasm, .{}).step);

    const test_mod = b.createModule(.{
        .root_source_file = b.path("src/tests.zig"),
        .target = target,
        .optimize = optimize,
        .link_libc = true,
    });
    test_mod.addOptions("build_options", options);
    const tests = b.addTest(.{ .root_module = test_mod });
    b.step("test", "Run unit tests").dependOn(&b.addRunArtifact(tests).step);
}

/// The common commit this zig/ tree is at (`git rev-parse HEAD`), with "-dirty" when zig/ has local changes to tracked
/// files; "unknown" without git.
fn gitCommonSha(b: *std.Build) []const u8 {
    // Git state is invisible to the build cache, so a configuration that read it must not be reused.
    b.graph.poisonCache();
    const root = b.root.toString(b.allocator) catch return "unknown";
    const head = std.process.run(b.allocator, b.graph.io, .{ .argv = &.{ "git", "-C", root, "rev-parse", "HEAD" } }) catch return "unknown";
    if (!head.term.success()) return "unknown";
    const sha = std.mem.trim(u8, head.stdout, " \n\r\t");
    if (sha.len != 40) return "unknown";
    const status = std.process.run(b.allocator, b.graph.io, .{ .argv = &.{ "git", "-C", root, "status", "--porcelain", "--untracked-files=no", "--", "." } }) catch return "unknown";
    if (!status.term.success()) return "unknown";
    if (std.mem.trim(u8, status.stdout, " \n\r\t").len != 0) return b.fmt("{s}-dirty", .{sha});
    return sha;
}
