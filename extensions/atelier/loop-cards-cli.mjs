#!/usr/bin/env node
// Prints a loop card as static Atelier HTML for the Cockpit Page writer to paste verbatim, or a local artifact's ref:
//   node extensions/atelier/loop-cards-cli.mjs render plan|result <card.json> [--plan <plan.json>] [--snapshot-dir <dir>] [--artifact-dir <dir>]
//   node extensions/atelier/loop-cards-cli.mjs ref <file>
// An invalid card exits 1 with its errors on stderr and writes nothing. --snapshot-dir also keeps each card (a
// result's plan too) as <offerRef>.json there; --artifact-dir checks each local artifact's bytes against its ref.
import { readFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { artifactRef, checkArtifacts, renderPlan, renderResult, snapshot } from "./loop-cards.mjs";

const USAGE = "usage: loop-cards-cli.mjs render plan|result <card.json> [--plan <plan.json>] [--snapshot-dir <dir>] [--artifact-dir <dir>] (--plan is required for, and only for, result) | ref <file>";
try {
  const { values, positionals: [command, kind, file, ...rest] } = parseArgs({ allowPositionals: true, options: { plan: { type: "string" }, "snapshot-dir": { type: "string" }, "artifact-dir": { type: "string" } } });
  if (command === "ref" && kind && !file && !Object.keys(values).length) {
    process.stdout.write(`${artifactRef(kind)}\n`);
  } else {
    if (command !== "render" || !["plan", "result"].includes(kind) || !file || rest.length || (kind === "result") !== (values.plan !== undefined)) throw new Error(USAGE);
    const read = (f) => JSON.parse(readFileSync(f, "utf8"));
    const card = read(file), plan = values.plan && read(values.plan);
    const html = kind === "plan" ? renderPlan(card) : renderResult(card, plan);
    const stale = plan && values["artifact-dir"] ? checkArtifacts(card, values["artifact-dir"]) : [];
    if (stale.length) throw new Error(`invalid loop card: ${stale.join("; ")}`);
    if (values["snapshot-dir"]) for (const c of plan ? [plan, card] : [card]) console.error(`snapshot ${snapshot(c, values["snapshot-dir"])}`);
    process.stdout.write(`${html}\n`);
  }
} catch (error) {
  console.error(error.message);
  process.exit(1);
}
