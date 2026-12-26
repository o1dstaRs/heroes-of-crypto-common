import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import {
    aiMetaAuthoritativeSource,
    freezeAiMetaAuthoritativeSource,
} from "../../src/simulation/ai_meta_authoritative_source";

/** Freezes a made-up server with these folders, then changes one file of the copy. */
function freezeAndChange(directories: readonly string[], changed: string): void {
    const scratch = resolve(import.meta.dir, "../../tmp");
    mkdirSync(scratch, { recursive: true });
    const root = mkdtempSync(resolve(scratch, "meta-server-patch-"));
    const source = resolve(root, "server");
    const destination = resolve(root, "frozen");
    const previous = process.env.HOC_SERVER_LOC;
    try {
        for (const directory of directories) mkdirSync(resolve(source, directory), { recursive: true });
        for (const file of ["package.json", "bun.lock", "tsconfig.json", "AGENTS.md"])
            writeFileSync(resolve(source, file), "{}\n");
        writeFileSync(resolve(source, changed), "original\n");
        process.env.HOC_SERVER_LOC = source;
        const origin = freezeAiMetaAuthoritativeSource(destination);
        expect(readFileSync(resolve(destination, changed), "utf8")).toBe("original\n");
        process.env.HOC_SERVER_LOC = destination;
        expect(aiMetaAuthoritativeSource().serverSha256).toBe(origin.serverSha256);
        writeFileSync(resolve(destination, changed), "changed\n");
        expect(() => aiMetaAuthoritativeSource()).toThrow("differs from its receipt");
    } finally {
        if (previous === undefined) delete process.env.HOC_SERVER_LOC;
        else process.env.HOC_SERVER_LOC = previous;
        rmSync(root, { recursive: true, force: true });
    }
}
const FOLDERS = ["src", "configuration", "generated", "schema", "protobuf"];

test("a frozen server keeps and seals its sources", () => freezeAndChange(FOLDERS, "src/example.ts"));
test("a frozen server keeps and seals the dependency patches its lockfile needs", () =>
    freezeAndChange([...FOLDERS, "patches"], "patches/example.patch"));
