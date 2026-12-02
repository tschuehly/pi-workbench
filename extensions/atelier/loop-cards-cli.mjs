#!/usr/bin/env node
// Prints a loop card as static Atelier HTML for the Cockpit Page writer to paste verbatim, its Atelier `ask`, or a
// local artifact's ref:
//   node extensions/atelier/loop-cards-cli.mjs render plan|result <card.json> [--plan <plan.json>] [--snapshot-dir <dir> [--page-dir <dir>]] [--artifact-dir <dir>]
//   node extensions/atelier/loop-cards-cli.mjs ask <card.json> [--plan <plan.json>] [--parent-key <key>]
//   node extensions/atelier/loop-cards-cli.mjs ref <file>
// An invalid card, or a local artifact whose bytes no longer match its ref (resolved against --artifact-dir, default
// the card's folder), exits 1 with the errors on stderr and writes nothing. --snapshot-dir keeps each card (a
// result's plan too) as <offerRef>.json and each local artifact's bytes as <sha256>.<ext> there, and the card links
// its proof to those copies, never to the replaceable original. --page-dir is the folder the Page HTML is in; a Result
// with --snapshot-dir needs it (its links are relative to it), a Plan accepts it, and with it a snapshot dir whose
// real path is outside the Page folder's real path is refused, as the Atelier host serves nothing outside it.
import { readFileSync } from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";
import { artifactRef, askFor, checkArtifacts, renderPlan, renderResult, snapshot, snapshotArtifacts, snapshotDirIn } from "./loop-cards.mjs";

const USAGE = "usage: loop-cards-cli.mjs render plan|result <card.json> [--plan <plan.json>] [--snapshot-dir <dir> [--page-dir <dir>]] [--artifact-dir <dir>] (--plan is required for, and only for, result; --page-dir, the folder the Page HTML is in, must contain the snapshot dir, and a result with --snapshot-dir needs it) | ask <card.json> [--plan <plan.json>] [--parent-key <key>] (--plan is required for, and only for, a result) | ref <file>";
const read = (f) => JSON.parse(readFileSync(f, "utf8"));
try {
  const { values, positionals: [command, kind, file, ...rest] } = parseArgs({ allowPositionals: true, options: { plan: { type: "string" }, "snapshot-dir": { type: "string" }, "artifact-dir": { type: "string" }, "parent-key": { type: "string" }, "page-dir": { type: "string" } } });
  const only = (...allowed) => Object.keys(values).every((k) => allowed.includes(k));
  if (command === "ref" && kind && !file && only()) {
    process.stdout.write(`${artifactRef(kind)}\n`);
  } else if (command === "ask" && kind && !file && only("parent-key", "plan")) {
    process.stdout.write(`${JSON.stringify(askFor(read(kind), values["parent-key"], values.plan && read(values.plan)), null, 2)}\n`);
  } else {
    if (command !== "render" || !["plan", "result"].includes(kind) || !file || rest.length || !only("plan", "snapshot-dir", "artifact-dir", "page-dir") || (values["page-dir"] !== undefined && !values["snapshot-dir"]) || (kind === "result") !== (values.plan !== undefined)) throw new Error(USAGE);
    const card = read(file), plan = values.plan && read(values.plan);
    let html = kind === "plan" ? renderPlan(card) : renderResult(card, plan); // validates before anything is written
    const artifactDir = values["artifact-dir"] ?? path.dirname(path.resolve(file));
    const stale = plan ? checkArtifacts(card, artifactDir) : [];
    if (stale.length) throw new Error(`invalid loop card: ${stale.join("; ")}`);
    if (values["snapshot-dir"]) {
      // An absolute file path is unreachable from the Page over HTTP, so without the Page's folder emit no file links.
      if (plan && !values["page-dir"]) throw new Error("a result with --snapshot-dir needs --page-dir <the folder its Page HTML is in>, so its proof links resolve from the Page");
      if (!plan && values["page-dir"]) snapshotDirIn(values["snapshot-dir"], values["page-dir"]);
      const copies = plan ? snapshotArtifacts(card, artifactDir, values["snapshot-dir"], values["page-dir"]) : [];
      for (const c of plan ? [plan, card] : [card]) console.error(`snapshot ${snapshot(c, values["snapshot-dir"])}`);
      for (const c of copies) console.error(`artifact ${c.file}`);
      if (plan) html = renderResult(card, plan, new Map(copies.map((c) => [c.ref, c.href])));
    }
    process.stdout.write(`${html}\n`);
  }
} catch (error) {
  console.error(error.message);
  process.exit(1);
}
