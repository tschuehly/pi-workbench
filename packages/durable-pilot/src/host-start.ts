// Host start timing: one grep-able `[host-start]` line per start phase on stderr, which launchd appends to the family's
// host.log. Imported first by chat-host-main.ts, so `entered` is taken before the other imports evaluate (ESM still
// parses the whole import graph before that). Silent until chat-host-main calls `startMarks()`: tests and other entries
// that import the host's modules print nothing.
import { performance } from "node:perf_hooks";

const entered = performance.now();
let on = false;

/** One line: wall clock, ms since the process started, pid, phase, detail. */
export function startMark(phase: string, detail = "", at = performance.now()): void {
	if (!on) return;
	const wall = new Date(performance.timeOrigin + at).toISOString();
	process.stderr.write(`[host-start] ${wall} +${Math.round(at)}ms pid=${process.pid} ${phase}${detail === "" ? "" : ` ${detail}`}\n`);
}

/** Turn the marks on: the process start, the entry (before the other imports evaluated) and the imports done. */
export function startMarks(): void {
	on = true;
	startMark("process.start", `argv=${process.argv.slice(2).filter((arg) => arg.startsWith("--") && !arg.startsWith("--full-access")).join(",")}`, 0);
	startMark("entry", "", entered);
	startMark("imports.done");
}

/** Marks `phase.start` now and `phase.done <ms>` when `work` settles; its result or error passes through. */
export async function timed<T>(phase: string, work: () => Promise<T>, detail = ""): Promise<T> {
	const started = performance.now();
	startMark(`${phase}.start`, detail, started);
	try {
		return await work();
	} finally {
		startMark(`${phase}.done`, `${detail === "" ? "" : `${detail} `}${Math.round(performance.now() - started)}ms`);
	}
}
