// loadTimed (src/packages.ts) loads package extensions one at a time for the [host-start] lines: same result as Pi's
// all-at-once discoverAndLoadExtensions, through the SDK's own loader module.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import * as pi from "@earendil-works/pi-coding-agent";
import { loadTimed } from "../src/packages.ts";

test("loadTimed loads the paths like discoverAndLoadExtensions, in order, on one runtime", async (t) => {
	const dir = mkdtempSync(join(process.env.PI_TMP ?? tmpdir(), "host-start-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const scratch = join(dir, "scratch");
	mkdirSync(scratch);
	const a = join(dir, "a.ts");
	const b = join(dir, "b.ts");
	const broken = join(dir, "broken.ts");
	writeFileSync(a, `export default (pi) => { pi.registerTool({ name: "a_tool", description: "a", parameters: { type: "object", properties: {} }, execute: async () => ({ content: [] }) }); pi.registerProvider("a-provider", { baseUrl: "http://127.0.0.1:1", api: "openai-completions", models: [] }); };\n`);
	writeFileSync(b, `export default (pi) => { pi.on("session_start", () => {}); };\n`);
	writeFileSync(broken, `export default () => { throw new Error("boom"); };\n`);
	const paths = [a, broken, b];
	const shape = (loaded: Awaited<ReturnType<typeof loadTimed>>) => ({
		paths: loaded.extensions.map((extension) => extension.path),
		tools: loaded.extensions.flatMap((extension) => [...extension.tools.keys()]),
		errors: loaded.errors.map((error) => error.path),
		providers: (loaded.runtime as unknown as { pendingProviderRegistrations: { name: string }[] }).pendingProviderRegistrations.map((r) => r.name),
	});
	const expected = shape(await pi.discoverAndLoadExtensions(paths, scratch, scratch, pi.createEventBus()));
	assert.deepEqual(expected, { paths: [a, b], tools: ["a_tool"], errors: [broken], providers: ["a-provider"] });
	assert.deepEqual(shape(await loadTimed(pi, paths, scratch, pi.createEventBus())), expected);
	// The per-extension path, not the fallback: the deep-imported loader is the SDK's own module instance.
	const loader = await import(new URL("./core/extensions/loader.js", import.meta.resolve("@earendil-works/pi-coding-agent")).href);
	assert.equal(loader.discoverAndLoadExtensions, pi.discoverAndLoadExtensions);
	assert.equal(typeof loader.loadExtensions, "function");
});
