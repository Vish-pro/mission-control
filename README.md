# mission-control

A Claude Code mod that shows live status for your session: which model is working, which helper agents are running, and where the tokens go.

<p><img src="docs/band.gif" alt="The band above the prompt: Control button, model working now, running agents" width="800"></p>

<p><img src="docs/pane-live.gif" alt="Live pane with three agents running" width="300"> <img src="docs/pane.png" alt="Mission control pane: now working, agent cards, tokens by model" width="260"> <img src="docs/tokens-handoffs.png" alt="Tokens by model and recent hand-offs" width="260"></p>

## Usage pane: crab race, badges and wardrobe

<p><img src="docs/usage-pane.png" alt="Usage pane mock with made-up chats: window switch, burn-rate gauge, crab race, badges and wardrobe" width="380"></p>

- **◔ Usage button** in the band shows how much of your 5-hour and weekly limits you have used (for example `◔ Usage 46% · 12%`). Click it to open the Usage pane.
- **5-hour / Weekly / Today switch** picks the window the pane shows.
- **Burn-rate gauge**: how fast you are using the limit right now (% per hour, or % per day for Weekly; $ per hour for Today), with the time you would hit 100% or "safe till reset".
- **Crab race**: one lane per chat. A crab's distance is that chat's part of the limit. The leader wears a crown, and a crab's legs move faster the more that chat burned in the last hour.
- **Badges**: 13 in all. The main 4 always show; **View all badges** shows the rest. A "Saved $x today" score compares today's turns with what they would have cost on Opus.
- **Wardrobe**: earning certain badges unlocks crab costumes for good. Unlocked costumes then show up in the race.
- **Limit alarm**: at 80% and again at 95% of the 5-hour limit you get a toast (once per window), the pane shows a warning strip and the button icon turns to ⚠.

Shares are estimates: each chat's tokens are read from the local transcripts under `~/.claude/projects`, weighted by model price, then scaled to the used % Claude Code reports.

<p><img src="docs/badges.png" alt="All 13 badges, lit, each with its rule" width="800"></p>

<p><img src="docs/costumes.png" alt="All crab costumes and the badge that unlocks each" width="800"></p>

## What you get

- **A band above the prompt** with a **◉ Control** button and an animated orbit while work is running.
- **A side pane** (open it with the button or a command):
  - **Crab cards** for each running helper agent: context %, approximate cost, elapsed time and a sweep bar. Each crab wears a costume by agent type (built-in types and a few common names have one; anything else gets a generic costume).
  - **Tokens by model**: stacked bars for fresh input (solid), output (mid) and cached (light).
  - **Hand-offs** between models.

## Commands

| Command | Opens |
|---|---|
| `/control` | Mission control pane |
| `/models` | Same pane, for models and tokens |
| `/agentinfo` | Same pane, for helper agents |
| `/live` | Same pane, for live status |

## Install

```
/plugin marketplace add <owner>/mission-control
/plugin install mission-control@mission-control
```

Chats that are already open need a restart before they pick it up.

## Notes

- **Cost is an estimate.** It uses a built-in price table (USD per million tokens) applied to the token counts Claude Code reports. Check your real bill for exact numbers.
- Prices and model names live at the top of `hooks/register.tsx`; edit them to suit.

## Credits and license

The pixel crab art is ported from [savvy-progress](https://github.com/JohnnyVizz/claude-kit) by johnnyvizz (MIT, Copyright (c) 2026 johnnyvizz); see `hooks/crabs.ts`.

Released under the [MIT License](LICENSE).

## Optional: model-routing kit

Mission control shines when work is split across cheap and strong models. `extras/` has the setup it was built with:

- `extras/agents/`: four agents. `planner` (Opus) plans, `builder` (Sonnet) implements, `quick` (Haiku) does mechanical jobs and `bug-hunter` (Opus) takes hard bugs. Each wears its own crab costume in the pane. Copy them to `~/.claude/agents/`.
- `extras/CLAUDE.md`: a routing section that tells Claude when to use each one. Paste it into `~/.claude/CLAUDE.md`.
