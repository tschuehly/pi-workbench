#!/usr/bin/env node
// Prints a loop card as static Atelier HTML for the Cockpit Page writer to paste verbatim:
//   node extensions/atelier/loop-cards-cli.mjs render plan|result <card.json> [--plan <plan.json>] [--snapshot-dir <dir>]
// An invalid card exits 1 with its errors on stderr and writes nothing. --snapshot-dir also keeps each card
// (a result's plan too) as <offerRef>.json there.
import { readFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { renderPlan, renderResult, snapshot } from "./loop-cards.mjs";

const USAGE = "usage: loop-cards-cli.mjs render plan|result <card.json> [--plan <plan.json>] [--snapshot-dir <dir>] (--plan is required for, and only for, result)";
try {
  const { values, positionals: [command, kind, file, ...rest] } = parseArgs({ allowPositionals: true, options: { plan: { type: "string" }, "snapshot-dir": { type: "string" } } });
  if (command !== "render" || !["plan", "result"].includes(kind) || !file || rest.length || (kind === "result") !== (values.plan !== undefined)) throw new Error(USAGE);
  const read = (f) => JSON.parse(readFileSync(f, "utf8"));
  const card = read(file), plan = values.plan && read(values.plan);
  const html = kind === "plan" ? renderPlan(card) : renderResult(card, plan);
  if (values["snapshot-dir"]) for (const c of plan ? [plan, card] : [card]) console.error(`snapshot ${snapshot(c, values["snapshot-dir"])}`);
  process.stdout.write(`${html}\n`);
} catch (error) {
  console.error(error.message);
  process.exit(1);
}
