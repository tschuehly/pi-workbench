# Reader panel

Before Thomas sees an Atelier Page, twelve model reads judge it as four kinds of reader and say where they get
lost, with the exact words, a simpler rewrite and a concrete example. The panel proposes wording and examples
only; code rejects any rewrite that changes a number, an id, an option label, or card content.

- **Personas** (`prompts/<id>.md`): `tired-engineer` (two minutes at 09:00), `adhd-engineer` (skims, one action per
  block), `context-switcher` (remembers nothing, every label explained where it appears), `thomas` (his "what?",
  "explain simpler with examples" and "explain it from scratch" patterns from PI WEB logs, and his written
  readability rules; patterns only, no quotes).
- **Models**: one per family, `openai/gpt-6.2-sol`, `anthropic/claude-opus-5-5`, and `meta/muse-ember-1.0`. Luna is
  OpenAI like Sol (`packages/pi-execution-adapter/src/model-family.js`), so it would not add a family. When Ember is
  unavailable, launch the third slot's first fallback that runs: `xai-auth/grok-4.7`, then
  `antigravity-acp/gemini-4-argon`. The report names each read's model and family.
- **Flag rule**: a block is flagged when at least 2 of the 12 reads mark it confusing or rate its Decision's
  confidence at 2 or less. Its best rewrite is the shortest valid one for the quote most readers stumbled on.

## Run the panel (lead)

1. Prepare. From the pi-workbench root, with the Page's served URL (or its HTML file):

   ```sh
   node tools/reader-panel/panel.mjs prepare <url|page.html> --out <run-dir>
   ```

   It writes `page.txt` (visible text, one `[atl-key]` section per Key), `blocks.json`, phone and desktop
   screenshots (first screen and whole page, via `agent-browser`; skipped with a warning when no browser runs, or
   with `--no-screenshots`), `prompts/<persona>--<slot>.md` for the 12 reads, and `manifest.json`.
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
   `report.json`, and prints the flagged Keys. Reads that break the answer schema are rejected whole and listed.
4. Rewrite each flagged block on the Page before Thomas reads it, using the best rewrite or your own better
   wording; keep facts, option labels and Keys. Re-run the panel when you changed a Decision's text.

## For the morning skill

Paste after the step that writes the morning Page and before the step that links it:

```md
### Reader panel

Before linking the Page, run the reader panel on it (`tools/reader-panel/README.md` in pi-workbench, "Run the
panel"): `prepare` the served URL into `~/.pi-workbench/scratch/<workstream-id>/reader-panel/<date>/`, launch the
12 reads from its `manifest.json` as background Subagents, then `aggregate`. Rewrite every flagged block in the
Page with the report's simpler wording and example (wording only: keep numbers, option labels and Keys), and paste
`report.html` as the Page's last section. When the panel cannot run (no models, no browser), say so in the
Chat message that links the Page.
```

## Check

`node --test tools/reader-panel/panel.test.mjs`

Known limits: text comes from a tag scan of the HTML source, not a rendered DOM, so text a script renders later is
missing and CSS-hidden text counts as visible; spelled-out numbers ("two" for "2") fail the number check, so such a
rewrite is rejected although its wording is fine.
