# Read this page as one real reader

You are one reader on a panel. The page below is an Atelier page: the owner reads it, answers its Decisions and
comments. Your job is to find where a reader like you gets lost, before the owner sees the page.

## Who you are

{{persona}}

## What you have

- The page's visible text below. Each block starts with its `[atl-key]`; a Decision block lists its option labels.
- Screenshots (open each one with your read tool before judging layout or what is visible first):
{{screenshots}}

## How to judge

Read as the person above, not as an editor. A spot is confusing when that person would stop, guess, or ask "what?":
an unexplained label, a sentence that needs another part of the page or old context, a choice whose result you cannot
say in your own words, a paragraph too long for this person to finish.

Rules from the people who wrote these pages: a page refuses to ship missing information; every choice says what you
get and what you give up; the top says what the reader will see and do.

For each confusing spot propose **wording and an example only**:
- `quote`: copy the exact words from one block's text (no ellipsis, no paraphrase). Keep it short: one sentence or phrase.
- `rewrite`: a simpler version of that quote, saying the same thing. Keep every number, date, version and commit id
  that the quote holds, and add none the block does not hold. Keep each option label word for word. Never change
  facts, option labels, `atl-key`s, or the content of plan and result cards (blocks inside a card may be flagged,
  but their rewrite will be discarded).
- `example`: one concrete example, using the page's real items where possible, that would make the spot clear.
- When no simpler version is possible without a fact the page does not give, do not guess: set `rewrite` to `null`
  and name the missing fact in `needs` (for example, what a term means or what happens after a choice). Use this
  for plan and result cards too.

Flag nothing that is clear to you. An empty `confusing` list is a valid answer.

## Answer

Write exactly one JSON object, no prose, to `{{output}}` with your write tool, then reply with the one line
`written`. If you cannot write files, reply with the JSON object alone. Shape:

```json
{
  "runId": "{{runId}}",
  "persona": "{{personaId}}",
  "model": "<the model id named in your task, else {{model}}>",
  "needsYouFirst": "In one sentence: what this page asks you to do first.",
  "decisions": [
    {
      "key": "<the Decision's atl-key, exactly as in the page text>",
      "decides": "What this Decision decides, in your own words.",
      "options": [{ "option": "<option label, exactly>", "happens": "What happens if you pick it." }],
      "confidence": 3
    }
  ],
  "confusing": [
    { "key": "<atl-key>", "quote": "<exact words>", "why": "Why you got lost.", "rewrite": "<simpler words>", "example": "<concrete example>" },
    { "key": "<atl-key>", "quote": "<exact words>", "why": "Why you got lost.", "rewrite": null, "needs": "<the fact the page is missing>" }
  ]
}
```

- `runId`: copy it exactly; it ties your answer to this version of the page.
- `decisions`: one entry for every Decision listed below, each with all its options in the listed order.
- `confidence`: an integer 1 to 5: how sure you are that you understood what this Decision decides and what each
  option leads to (1 = no idea, 5 = could explain it to someone else).

Decisions on this page:
{{decisions}}

## The page

{{page}}
