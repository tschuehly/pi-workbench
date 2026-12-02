# Reader panel

Before Thomas sees an Atelier Page, twelve model reads judge it as four kinds of reader and say where they get
lost, with the exact words, a simpler rewrite and a concrete example, or the fact the page is missing. The panel
proposes wording and examples only. Code rejects a rewrite whose quote is not on the Page, that changes an option
label, or that targets card content, and warns beside a rewrite that drops or adds a number or id. No check proves a
rewrite keeps the meaning, so the report calls each one suggested wording to check.

- **Personas** (`prompts/<id>.md`): `tired-engineer` (two minutes at 09:00), `adhd-engineer` (skims, one action per
  block), `context-switcher` (remembers nothing, every label explained where it appears), `thomas` (how he reacts
  in his PI WEB chats, described as behaviour: he stops at unexplained labels, asks for examples when choices are
  shorthand, asks for a fresh start when a text begins mid-story; plus his written readability rules).
- **Models**: one per family, `openai/gpt-6.2-sol`, `anthropic/claude-opus-5-5`, and `meta/muse-ember-1.0`. Luna is
  OpenAI like Sol (`packages/pi-execution-adapter/src/model-family.js`), so it would not add a family. When Ember is
  unavailable, launch the third slot's first fallback that runs: `xai-auth/grok-4.7`, then
  `antigravity-acp/gemini-4-argon`, then `openai/gpt-6-luna` (accepted by the owner when no third family runs,
  decision A23). The report names each read's model, lists the families covered, and marks the panel incomplete
  with fewer than 3 families or any read missing or invalid.
- **Flag rule**: a read counts against a block when it marks the block confusing or rates its Decision's confidence
  at 2 or less. A block is flagged when a strict majority of valid reads count against it; blocks with at least 2
  reads but no majority are listed under "optional review". Both lists are ranked by agreement. A block's suggested
  wording is the one for the quote most readers stumbled on, with the fewest number warnings, then the shortest.
- **Missing information**: a reader may return `rewrite: null` with `needs: "<missing fact>"` when no simpler
  wording works without information the page lacks; the report lists these, card content included.

## Run the panel (lead)

1. Prepare. From the pi-workbench root, with the Page's served URL (or its HTML file):

   ```sh
   node tools/reader-panel/panel.mjs prepare <url|page.html> --out <run-dir> --answers <page.html>.events.jsonl
   ```

   Pass the live Page's Event Log (the `.events.jsonl` beside the Page) with `--answers`, so readers see which
   Decisions the owner already answered: each answered Decision gets an `Answered: <option>` line, decided by
   Atelier's own reducer (undo, a newer `atl-ver`, replaced questions). Readers receive every answer in full, custom (own) answers
   included, as the screenshots show them anyway. Only the Page's declared Decisions are marked, matched by id and
   options; an agent's question on the same Key is not. The options are those carried on the answer itself: an
   answer given to other options, or recorded without its options, does not count as answered. The log is only read, never written or copied, and `prepare`
   refuses a log with no answer to one of the Page's Decisions by id and options.

   It writes `page.txt` (visible text, one `[atl-key]` section per Key), `blocks.json`, phone and desktop
   screenshots (first screen and whole page, via `agent-browser`; skipped with a warning when no browser runs, or
   with `--no-screenshots`), `prompts/<persona>--<slot>.md` for the 12 reads, and `manifest.json` with a new
   `runId` that each reader copies into its answer. `<run-dir>` must not exist yet: `prepare` creates it and refuses an existing
   folder (empty or not) or symlink, so old answers never mix with a new run. Pick a new, e.g. dated, folder per run.
2. Launch the 12 reads as background Subagents, one per `manifest.json` `reads[]` entry, all in one tool batch:
   `subagent` with `profile: "plain"`, `cognitiveRole: "routine"`, `modelOverride: <read.model>`,
   `effort: "medium"`, `background: true`, and the task
   `Read <read.prompt> and follow it exactly. Your model id: <read.model>.`
   When a launch with the third slot's model is refused or fails as unavailable, launch the same task with the next
   model in `read.fallbacks`, naming that model in the task. Each reader writes `read.output` and replies `written`
   (or replies with the JSON, which you save to `read.output`).
3. When the reads have finished (a missing one counts as rejected), aggregate:

   ```sh
   node tools/reader-panel/panel.mjs aggregate <run-dir>
   ```

   It writes `report.md`, `report.html` (a folded `<section atl-key="reader-panel">` to paste into the Page) and
   `report.json`, and prints the flagged and optional Keys and the families covered. A read is rejected whole and
   listed when it breaks the answer schema, comes from another run (`runId`), or names a persona or model that is
   not its slot's (slot model or a listed fallback).
4. Rewrite each flagged block on the Page before Thomas reads it, using the suggested wording or your own better
   wording; keep facts, option labels and Keys. Re-run the panel when you changed a Decision's text. Card blocks
   (plan and result loop cards) are not rewritten on the Page: send their findings to the card's builder, who
   changes the card. The report says this at each card block.

## For the morning skill

Paste after the step that writes the morning Page and before the step that links it:

```md
### Reader panel

Before linking the Page, run the reader panel on it (`tools/reader-panel/README.md` in pi-workbench, "Run the
panel"): `prepare` the served URL into `~/.pi-workbench/scratch/<workstream-id>/reader-panel/<date>/` with
`--answers` naming the Page's `.events.jsonl`, launch the
12 reads from its `manifest.json` as background Subagents, then `aggregate`. Rewrite every flagged block outside
the loop cards with the report's simpler wording and example (wording only: keep numbers, option labels and Keys);
send findings on a card to that card's builder instead of editing it. Paste
`report.html` as the Page's last section. When the panel cannot run (no models, no browser), say so in the
Chat message that links the Page.
```

## Check

`node --test tools/reader-panel/panel.test.mjs`

Known limits: text comes from a tag scan of the HTML source, not a rendered DOM, so text a script renders later is
missing and CSS-hidden text counts as visible. The number check only warns: spelling out a number ("two" for "2")
gets a warning beside the rewrite, not a rejection, and a changed fact without a number gets no warning at all.
`prepare` never deletes files; to rerun, prepare into a new folder. A run whose manifest has no `runId` (older runs) is reported as a legacy run with
unverified freshness and marked incomplete.
