<p align="center">
  <img src="docs/assets/banner.svg" alt="EveJS Playerbots: a living population for your EveJS server" width="100%">
</p>

<p align="center">
  <img alt="EveJS 261130.2" src="https://img.shields.io/badge/EveJS-261130.2-4fc3ff?style=for-the-badge">
  <img alt="Docker Compose" src="https://img.shields.io/badge/install-Docker%20Compose-2496ED?style=for-the-badge&logo=docker&logoColor=white">
  <img alt="Windows native: semi-supported" src="https://img.shields.io/badge/Windows%20native-semi--supported-lightgrey?style=for-the-badge&logo=windows&logoColor=white">
  <img alt="License AGPL-3.0" src="https://img.shields.io/badge/license-AGPL--3.0-6a3fb5?style=for-the-badge">
</p>

<p align="center">
  <a href="#new-here-start-here"><b>New here? Start here</b></a> ·
  <a href="#install-or-update-docker">Install</a> ·
  <a href="#how-it-works">How it works</a> ·
  <a href="#what-the-bots-do">What the bots do</a> ·
  <a href="#the-dashboard">Dashboard</a> ·
  <a href="#chat-commands">Chat commands</a> ·
  <a href="#settings">Settings</a> ·
  <a href="#reporting-problems">Report a problem</a>
</p>

**Playerbots fills your EveJS server with real characters who play the game on
their own.** They live in their own corporations, mine, build, trade, run
planetary colonies, patrol, fight wars, claim space and talk in Local, and they
join your corporation or fleet and fly with you when you ask. You run it next
to your EveJS server; the server stays in charge of every character, wallet,
ship and item, and the add-on only decides what each bot does next.

<p align="center">
  <img src="docs/assets/screenshots/activity.png" alt="The dashboard's Activity page: pilots online, working and in space, and what they are doing" width="92%">
</p>

> [!IMPORTANT]
> **Install with Docker.** Docker Compose is the only suggested way to install
> this version. The EVEJS Launcher / native Windows route is still here but is
> **not really supported**: it is not what the live server runs and it is not
> tested with each change.

| | |
| --- | --- |
| **Version** | 0.2.152 (native package 0.2.152.19), experimental test build |
| **Works with** | EveJS `261130.2` with Docker Compose. May work natively with EVEJS Launcher 1.0.91+ or `StartServer.bat`, without support |
| **Dashboard** | `http://127.0.0.1:8080` on the server machine |
| **License** | AGPL-3.0-only |

---

## New here? Start here

Never run a server add-on before? This section is for you. It takes about an
hour, most of it waiting. If a step goes wrong, stop there and look at
[When something looks wrong](#when-something-looks-wrong).

### What you are about to get

- **Hundreds to thousands of AI pilots** in your EveJS universe, each with a
  job (mining, security, hauling, industry, trade, planetary, piracy or
  sovereignty) and a corporation.
- **A dashboard** in your web browser where you watch them and give orders.
- **Nothing changes in your own game** except that the universe is busy: Local
  has people in it, belts have miners, gates have campers, markets move.

### What you need first

| ✔ | What | Why | Where to get it |
| :-: | --- | --- | --- |
| ☐ | **EveJS 261130.2**, already working with Docker | Playerbots is an add-on for it; it does nothing on its own | EveJS's own setup (`doc/SETUP.md` in EveJS), or the [EveJS Discord](https://discord.gg/qrdfam8Mz) |
| ☐ | **Docker Desktop** (Windows/Mac) or Docker with Compose v2 (Linux) | EveJS and the bots run in it | [docker.com](https://www.docker.com/products/docker-desktop/) |
| ☐ | **Python 3.10 or newer** | Runs the installer | [python.org](https://www.python.org/downloads/) (on Windows, tick **Add python.exe to PATH**) |
| ☐ | **Git** | Downloads this add-on and its updates | [git-scm.com](https://git-scm.com/downloads) |
| ☐ | **16 GB of memory** (32 GB for thousands of bots) | Every bot is a real character the server keeps in memory | |

> [!TIP]
> Not sure EveJS works? Start it the way you normally do and log in with the
> EVE client first. Fix that before adding bots: Playerbots can't fix an
> EveJS setup that doesn't start.

### Install in five steps

**1. Open a terminal.** On Windows: press <kbd>Win</kbd>, type
`powershell`, press <kbd>Enter</kbd>. On Mac or Linux: open Terminal.

**2. Download the add-on.** Copy, paste, <kbd>Enter</kbd>:

```sh
git clone https://github.com/kroryan/eveC-playerbots-addon
cd eveC-playerbots-addon
```

**3. Run the installer** with the path to your EveJS folder (the one with
`compose.yaml` in it). Windows example:

```powershell
python install.py C:\EVE\evejs-261130.2 --start
```

Mac or Linux example:

```sh
python3 install.py ~/evejs --start
```

The installer checks your EveJS version and every file before it changes
anything, backs up what it replaces, and never touches your game database.
Then it rebuilds EveJS (**20 to 30 minutes**: let it run, even if it looks
stuck) and starts everything.

**4. Open the dashboard.** When the installer says it is done, open
**<http://127.0.0.1:8080>** in your browser on the same computer.

**5. Wait.** Really. The first pilots appear within minutes, but bots take
**about an hour** to look busy and **up to a day** to settle into a full
economy. Every restart starts the clock again. Have a coffee.

### What normal looks like

| After | You should see |
| --- | --- |
| 5 minutes | The dashboard opens. The pilot count starts climbing a few at a time. |
| 30 minutes | Pilots on the Activity page say what they are doing: travelling, upgrading ships, running missions. |
| 1 hour | Most online pilots are working. Local in busy systems has bots in it, and some talk. |
| 1 day | Corporations have headquarters, fleets, markets and wars of their own. |

### Everyday use

- **Start, stop, update:** see [Running it](#running-it). On Windows, the
  helpers in `tools/playerbots/windows-helpers` do it with a double-click:
  `StartPlayerbots.bat`, `RebuildPlayerbots.bat` (after an update),
  `FastRebuild.bat` (brain or dashboard changes, about a minute) and
  `PlayerbotsLogs.bat` (saves the logs you attach to a bug report).
- **Update to a new version:** in the add-on folder run `git pull`, then the
  same install command as step 3.
- **Talk to the bots in game:** say a pilot's name in Local, or try
  `/botlocal` to see who is around. More in [Chat commands](#chat-commands).

### When something looks wrong

| What you see | What to do |
| --- | --- |
| The installer stops with a version or file warning | Read what it says: it changed nothing. Add `--dry-run` to see the full report. Make sure you pointed it at your EveJS **261130.2** folder. |
| The dashboard page won't open | Wait until the rebuild has finished (up to 30 minutes). Then run `python addons/playerbots/playerbots.py status` from your EveJS folder. |
| The dashboard says **busy** (503) | The server is still loading thousands of bots. Wait 10 minutes and refresh. |
| Pilots are mostly idle | Normal for the first hour after any start. Each idle pilot says why on the Activity page. |
| The game feels slow | Open **Performance** on the dashboard; lower **Most pilots online at once** in **Settings** (no restart needed). |
| Something is plainly broken | [Report it](#reporting-problems), with the saved logs. |

### Words you'll see

| Word | Means |
| --- | --- |
| **Bot / pilot** | One AI character. It is a real EveJS character with its own wallet, ships and skills. |
| **Roster** | All the bots on your server. Only some are online at once; they take turns. |
| **Director** | The part that hands out jobs to idle pilots, a few at a time so the server stays smooth. |
| **Live / on paper** | Near a player, bots fly for real. Out of sight, the same work is worked out on paper, which is much lighter for the server. |
| **Brain** | Optional AI chat (Ollama or another provider) that gives pilots personalities. Without it, they use built-in lines. |
| **Settle** | The hour or so after a start while bots load and find work. |

---

## Install or update (Docker)

You need EveJS **261130.2** set up with Docker, Docker with the Compose v2
plugin, Python 3.10+ and Git.

**Fresh install**

```sh
git clone https://github.com/kroryan/eveC-playerbots-addon
cd eveC-playerbots-addon
python3 install.py /path/to/evejs --start
```

**Update** (same folder, any time this repository changes)

```sh
cd eveC-playerbots-addon
git pull
python3 install.py /path/to/evejs --start
```

On Windows use `python` in place of `python3`, and your EveJS folder (for
example `C:\EVE\evejs-261130.2`) in place of `/path/to/evejs`. Without a path,
`python3 install.py` (or double-clicking `install.cmd`) asks for the folder
and how you run EveJS.

The installer checks your EveJS version and every file it will replace before
it writes anything, backs up what it replaces, never touches the game
database, rebuilds the EveJS image, starts the server, waits until it is
healthy and starts the bots. An update is the same command: it recognises what
the last install wrote and only stops to ask about server files someone
changed by hand (rerun with `--replace-conflicts` to take the new ones). Add
`--dry-run` to see what it would do without changing anything. EveJS's
**Market** service must be running (EveJS's own tools build it). Using EVEJS
Launcher's Docker mode or Server Panel? Give the installer your extra Compose
files once; see [Other Compose setups](GUIDE.md#other-compose-setups).

> [!WARNING]
> **Give it time after every install or update:** bots take about an hour to
> look busy and up to a day to settle, and each restart starts that over.

<details>
<summary><strong>Native install: EVEJS Launcher or StartServer.bat (no Docker, semi-supported)</strong></summary>

> **Not really supported here.** Docker is the only suggested way to install
> this version. The native route below is kept for reference and may lag
> behind the Docker add-on.

You need EveJS **261130.2** run natively with **Node.js 26.13+** (what EveJS
261130.2 requires), and Python 3.10+ for the installer. The native package is
`evejs-playerbots-windows-v0.2.152.19.zip`, built from the same source as the
Docker add-on and carrying the Luna update by @ubermidas (Windows package by
@xrizonx).

- **Through EVEJS Launcher (1.0.91+), recommended if you use it.** The
  installer shows you the package; in the launcher stop Game and Market,
  open **Mods → Import**, choose it, turn on **Playerbots**, set it up under
  **Configure**, then **Start Stack**. Without questions:
  `python3 install.py /path/to/evejs --native`
- **Directly, for `StartServer.bat` setups.** Stop Game, then let the
  installer apply the package the same way the launcher would:
  `python3 install.py /path/to/evejs --native --method direct`. Start Game as
  usual; the bots start with it. Settings are in
  `config/playerbots-native.json`. To undo, run it again with `--remove`.

Then open the dashboard at `http://127.0.0.1:8080`. The roster grows toward
500 pilots, a few at a time, once the server has taken two load readings.
More: [Native installs](GUIDE.md#native-installs) and
[`windows-native/README.md`](windows-native/README.md).

</details>

---

## How it works

```mermaid
flowchart LR
    client["🧑‍🚀 You<br/>in the EVE client"] -->|play| game
    browser["🖥️ You<br/>in a web browser"] -->|"127.0.0.1:8080"| dash
    subgraph docker["Docker on your PC"]
        direction LR
        dash["Playerbots add-on<br/>dashboard · bot cycle"] <-->|private API| overlay
        subgraph server["EveJS server"]
            overlay["Playerbots inside the server<br/>director · jobs · simulation · chat"] <--> game["Game<br/>characters · ships · market · space"]
        end
    end
    brain["🧠 Brain, optional<br/>Ollama or another provider"] -.->|personalities and replies| dash
```

The server stays in charge of every character, wallet, ship, market order and
item. The add-on talks to it only through a private API on the Docker network,
and never opens the game database itself.

**Live where you are, on paper everywhere else.** Thousands of bots flying
real ships would drown a single game thread, so only the ones a player could
see fly for real:

```mermaid
flowchart LR
    job["A pilot starts a job:<br/>mine, patrol, haul, travel..."] --> near{"Is a player within<br/>a few jumps?"}
    near -- yes --> live["🚀 Live<br/>undocks, warps, mines, fights,<br/>talks in Local"]
    near -- no --> paper["📄 On paper<br/>same time, same results,<br/>no space simulation"]
    paper -- "a player arrives" --> live
    live -- "the player leaves" --> paper
```

Out of sight a miner still returns the ore its lasers would have mined, a
patrol the kills and bounties a live patrol would have made, and losses happen
at the rate live runs show. When you warp in, they are already at the belt or
the gate.

---

## What the bots do

**A population that grows on its own.** The roster grows to the size you
choose, from 30 up to 15,000 pilots, a few at a time, and pauses whenever the
server is busy. Pilots are born across the four empires with names from
their race and work from their empire's trade hub. Only some are online at
once (300 by default); the rest take turns. Each has a **specialty**
(industry, trade, planetary, security, piracy or sovereignty) and joins a bot
corporation for it. New corporations take famous sci-fi company names and
random emblems, or names from your own name library.

**Work they do without being told.** A director gives idle pilots useful
work every few minutes, a limited number at a time so the server stays
responsive. Work is saved as it goes and resumes after a restart.

- **Fleets:** bot corporations form their own mining, combat and escort
  fleets; the commander waits for its pilots at every undock and gate.
- **Home base:** pilots live around their corporation's Upwell headquarters,
  fly home between jobs when they stray beyond 5 jumps, and mine and rat
  near it, in low- and null-sec too when the risk tolerance allows.
- **Mining:** belt mining, refining and selling, or delivery to the
  corporation's headquarters, with security escorts when rats are about.
- **Corporation hangars:** deposits go into the corporation's office hangar
  at headquarters (1 Mining, 2 Planetary, 3 Industry, 4 Trade, 5 Combat),
  where players can see them, not into Corporation Deliveries. Bots in any
  corporation, yours included, may use hangars 1-5; a bot corporation's CEO
  rents the office.
- **Industry:** manufacturing paid from a personal or corporation wallet,
  with spending limits.
- **Planetary interaction:** a small share of pilots sets up colonies and
  collects their output in the background.
- **Trade:** buying and selling, standing buy and sell rules, courier
  contracts, and mineral buy orders that give hubs outside Jita a real
  market.
- **Alliances:** the first run founds one alliance of two or more bot
  corporations; after that corporations ally against shared enemies (or by
  empire), under famous science-fiction names. Set up your own, with a logo,
  on the dashboard's Alliances page.
- **Grievances and gate camps:** repeated attacks on a corporation's pilots
  mark the aggressor hostile and then bring a war; security pilots camp their
  headquarters' gates against war targets, criminals and (in low and null)
  hostiles. The dashboard's Reputation page tracks it all.
- **Trade haulers:** traders climb their race's hauler line up to the Jump
  Freighter (trained for it and topped up to 20B ISK once), keep their hub
  stocked with fittings, minerals and fuel bought in Jita or a cheaper hub,
  and fly Freighters and Jump Freighters with an escort of combat corpmates.
  Pilots buying upgrades shop at their own hub first.
- **Ships:** upgrading along a ladder for their role, from 5,353 bundled
  community fits.
- **Combat:** security patrols and combat sites, pirate roams, war patrols
  and null-sec conflict.
- **Agent missions:** fitted security, trade and industry pilots take level 1
  Security, Mining and Distribution missions from high-security agents within
  10 jumps, at most 12 at a time across the server.
- **Corporations and alliances:** corporations build a headquarters, declare
  wars and fund their fleets; CEOs found alliances. Bots pay part of their
  profit to their corporation (75% of net profit to a human-led one, 35% of
  each profitable job to a bot-led one).
- **Structures and sovereignty:** Upwell structures in null-sec, neutral hub
  captures and sovereignty campaigns.

Some large systems are built but still need proof on a live server: the full
ore-to-ships industry chain, advanced planetary products and sovereignty
results.

**Things you can do with them.** Invite bots to your corporation or fleet
and have them follow, escort or attack your target. Order any bot you
control to mine, haul, travel, fit a ship from your saved fittings, run
industry or trade. Recall a whole corporation home and hold it there, even
across restarts. Recruit bots into your own corporation.

**Optional extras.** *Local defense* (off by default): chosen bots respond
when chosen systems are attacked. *Wildfire Protocol* (on): after a roster
reset, about one pilot in a hundred is born a pirate that hunts human systems
and says "burn" in Local when it opens fire. *Bots fighting bots* (on):
pirate and war patrols can target other bots.

**Built to keep the server healthy.** A steadier space tick, a log of any
tick that holds the server for a second or more, slower upkeep in systems
nobody is watching, batched saves, small per-task saves instead of rewriting
the whole task queue, and a Performance page showing where time goes. On a clean test server, 500 bots held online at once in about 3 GiB of
server memory.

---

## Running it

**Native installs** need no commands: the bots start and stop with Game, in
EVEJS Launcher or `StartServer.bat`. For **Docker**, run these from your
EveJS folder (`python` instead of `python3` on Windows). They remember your
Compose setup, always start the server before the bots, and never touch
Market.

| To | Run |
| --- | --- |
| Start everything | `python3 addons/playerbots/playerbots.py start` |
| Stop the bots, keep the server up for players | `python3 addons/playerbots/playerbots.py stop` |
| Restart cleanly | `python3 addons/playerbots/playerbots.py restart` |
| Apply an update or code change | `python3 addons/playerbots/playerbots.py rebuild` (20-30 minutes: the server restarts) |
| Apply a brain or dashboard change in about a minute | `python3 addons/playerbots/playerbots.py rebuild --bots-only` (or `FastRebuild.bat`); the server keeps running, and it tells you when server files changed too |
| Check state / read the log | `python3 addons/playerbots/playerbots.py status` / `logs -f` |
| Check the install matches the release | `python3 verify.py /path/to/evejs` (from the release folder, read-only) |
| Undo the latest install | `python3 rollback.py /path/to/evejs`, then rebuild ([Rolling back](GUIDE.md#rolling-back)) |
| See what an install changed, or uninstall | [What an install creates and changes](GUIDE.md#what-an-install-creates-and-changes), [Uninstall](GUIDE.md#uninstall) |

To let a big roster seed before the bots start working, switch **Autonomous
work** off on the Settings page, and back on when seeding is done.

| I want to | Where |
| --- | --- |
| See what every bot is doing, and why idle ones are idle | Dashboard → **Activity** |
| Recall a corporation home and hold it there | **Corporations** → the corporation → **Recall all**, or `/bots corp recall` |
| Send it back to work | **Send to work**, or `/bots corp work` |
| Change roster size or online limit | **Settings** (no restart needed) |
| Start over with a new roster | **Settings** → **Delete all bots** |
| Fix a problem | [Troubleshooting](GUIDE.md#troubleshooting) |

---

## The dashboard

<table>
  <tr>
    <td width="50%"><img src="docs/assets/screenshots/processes.png" alt="Processes page"><br><sub><b>Processes</b>: what carries the bots, each part glowing by state.</sub></td>
    <td width="50%"><img src="docs/assets/screenshots/performance.png" alt="Performance page"><br><sub><b>Performance</b>: is the server keeping up, and where its time goes.</sub></td>
  </tr>
</table>

Open `http://127.0.0.1:8080` on the server machine. There is no login,
because the dashboard can command every bot; that is why it only listens on
the local machine by default. From another computer, use an SSH tunnel, or
see `DASHBOARD_BIND` below and only on a network you trust.

It is black by default, with an optional white mode, and works on a phone.
The menu on the left groups the pages by what you are doing:

| Page | What you get |
| --- | --- |
| **Activity** | How many pilots are online, in space and working, with trend lines; how many are working, travelling, holding, queued, paused, standing by, idle or offline; what they are doing; why the others are not; a searchable pilot list with CSV export. |
| **Pilot panel** | Click any pilot: what it is doing and why, its location, ship, current job step by step, recent jobs with ISK in and out, and orders (pause, resume, stop, recall, mine, colony, patrol, upgrade). Pin it to keep it in the watch panel. |
| **Corporations** | Every bot corporation, with a filter; a page each with tabs for an overview (whole-corporation orders, headquarters, where goods go, work priorities), its pilots and per-pilot orders, a picture logo and the order log. |
| **Alliances** | Every bot alliance and alliance plan with its logo, founder, allies and progress, and a form to set up your own (name, ticker, description, founder, allies, logo). |
| **Fleets** | Every fleet with bots in it. The fleet commander picks the kind of fleet (mining, combat, hauling or escort) and a fitting; the bots fit up, dock and undock with the FC, follow the FC in warp and do the job on grid. Mining, combat and escort fleets the bot corporations form on their own are shown too, read-only. |
| **Reputation** | Grievances between corporations (attacks today and in total), who is hostile or at war, with Mark hostile, Declare war and Forgive, and the bots' security status. |
| **History** | Every finished and running job, with filters, a step-by-step timeline and CSV export. |
| **World** | Systems, territory (fleets, wars, structures, sovereignty) and the killboard. |
| **Performance** | Server load, director timing and long server ticks. |
| **Processes** | Every part that carries the bots (game loop, director, scheduler, space, brain, saves) as tiles that glow by state. |
| **Brain** | The AI chat provider and model, its health, and what the pilots said lately. |
| **War economy** | Ships and ISK lost and destroyed, ammunition, fuel and replacements, per day and per corporation. |
| **Market** | Open buy and sell orders and completed wallet trades for bot pilots and their corporations, searchable and paginated, with filters by station, corporation and item. The Overview tab totals recent traded volume and value, lists items traded with no bot sell order open and the oldest unfilled buy orders with a known listing time; the Commodities tab browses all marketable items from the local item list by category and search, showing each item's best bot bid/ask and open quantities, with an optional “No open bot orders” filter for items bots are not currently buying or selling. Click an item for its bid/ask depth, listed stock and traded price and volume; listings alone never count as sales. |
| **Projects** | What fleets, corporations and alliances are working toward (the coordinator; off by default, groundwork only for now). |
| **Settings** | Autonomous work, seeding, population and work limits, timings, headquarters (home range, risk tolerance, alliance mode), bot fleets, the name library, Delete all bots. |
| **Guide** | Plain-language help for every page and command, built in. |

Across every page:

- **Search** with <kbd>Ctrl</kbd> <kbd>K</kbd>: pilots by name or ID,
  corporations, pages, guide topics and dashboard commands in one box.
- **Keyboard shortcuts**: <kbd>G</kbd> then a letter goes to a page,
  <kbd>R</kbd> refreshes, <kbd>L</kbd> pauses live updates, <kbd>T</kbd>
  switches black and white mode, <kbd>?</kbd> lists them all.
- **Live updates** every 15 seconds, which you can pause or slow down, and a
  bell that keeps every order and answer from this visit.
- **Watch panel** on wide screens: the server at a glance, your pinned pilots
  and the latest operations.

**Alliance logos.** On the **Alliances** page, any picture you give an
alliance plan is cropped to a 128 px PNG in the browser and stored in EveJS's
alliance image folder once the alliance exists in game.

**Corporation logos.** On a corporation's page, the **Logo** tab takes a
PNG, JPEG, WebP or GIF, makes square PNGs from 32 to 1024 pixels in the
browser, and stores them in EveJS's image folder
(`<runtime images>/Corporation/<id>_<size>.png`). The logo then shows next to
the corporation's name across the dashboard. In game, the client keeps
drawing the emblem unless the separate
[corporation-logo add-on](https://github.com/ubermidas/evejs-corporation-logos) is installed on the server; with it, players
see the logo from their next login. That add-on also sets logos without
Playerbots, from the command line.

---

## Chat commands

Type these in game chat; `/bots` is short for `/playerbots`, and `<bot>` is a
bot's name or character ID. You can command bots in your own corporation or
fleet; staff can command any bot. Every command, with examples:
[Chat commands](GUIDE.md#chat-commands).

| Command | What it does |
| --- | --- |
| `/playerbots status` | Roster size, target and corporation counts |
| `/playerbots inspect <bot>` | Where a bot is, its wallet, ships and current job |
| `/botlocal` | Which bots are in your system (`/botlocal all` for everywhere) |
| `/playerbots invite <bot>` / `fleet add <bot>` | Invite a bot into your corporation / fleet |
| `/follow`, `/escort`, `/attack` | In fleet chat: follow you, escort you, attack your target |
| `/playerbots mine <bot>` | Send a bot mining |
| `/playerbots pause <bot>` / `resume <bot>` | Stop or restart one bot's own decisions |
| `/bots corp recall` / `corp work` | Recall your corporation home / send it back to work |
| `/bots corp ships set <job> <styles>` | What kind of ships the corporation flies, e.g. `set security concord` (CEO/staff) |
| `/bots corp voice set <text>` | The corporation's brain guide: how its pilots talk and handle danger (CEO/staff) |
| `/bots corp news on` / `off` | Post Galactic News on your corporation's bulletin board (CEO/staff; off until turned on) |
| `call me <name>` | Said in local or to a bot: every bot calls you that from then on |
| `/bots corp inviteall` | Invite every eligible bot into the recruitment corporation (your own corporation when none is set) |

---

## Settings

### On the dashboard

Most things are on the **Settings** page. Changes apply at once, survive
restarts, and win over `.env`. On EVEJS Launcher, values saved under
**Configure** win instead and show as locked.

| Setting | Default | Allowed |
| --- | --- | --- |
| Autonomous work | on | on / off |
| Gradual roster seeding | on | on / off |
| Roster target | 500 | 30 – 15,000 |
| Roster ceiling | 1,500 | 30 – 15,000 |
| Most pilots online at once | 300 | 1 – 5,000 |
| Online rotation | 8 hours | 5 minutes – 7 days |
| Most bots per system | 30 | 1 – 300 |
| Work slots | 5,000 | 1 – 5,000 |
| Living floor (% of roster) | 50 | 0 – 100 (never under 500 pilots, never over Work slots) |
| Relocations at once | 100 | 1 – 1,000 |
| PI colony setups at once | 10 | 1 – 500 |
| Stay within (jumps of HQ) | 5 | 0 – 30 (0 lets pilots roam) |
| Risk tolerance | 2 | 0 high-sec, 1 low-sec, 2 null-sec |
| Alliance mode | 1 | 0 dashboard only, 1 karma, 2 population |
| Bot fleets | on | on / off |
| Bot fleets at once | 20 | 0 – 1,000 |
| Pilots per bot fleet | 5 | 2 – 10 |

<details>
<summary><strong>Advanced settings</strong></summary>

| Setting | Default | Allowed |
| --- | --- | --- |
| Director think time, min / max | 90 s / 210 s | 15 s – 1 h |
| Director initial spread | 90 s | 1 s – 1 h |
| Director slice budget | 8 ms | 0 – 100 ms (0 never yields) |
| Bot steps in parallel | 16 | 1 – 100 (lowered automatically under load) |
| Cycle interval | 300 s | 30 s – 24 h |
| Delay per bot | 0 ms | 0 – 5,000 ms |
| EveJS request timeout | 120 s | 10 s – 10 min |
| Seed batch size | 5 | 1 – 10 |
| Time between seed batches | 15 s | 5 s – 5 min |
| Pause seeding above event-loop p95 | 100 ms | 25 – 250 ms |
| Pause seeding above server CPU | 85% | 25 – 900% (100% is one CPU core) |
| Slowest allowed pilot creation | 1,000 ms | 25 – 1,000 ms |

</details>

**Limits no setting can raise:** 15,000 pilots, 5,000 online, 300 per system;
seeding at most 10 pilots per batch, pausing above 250 ms event-loop p95 or
900% CPU, and skipping any pilot that takes over a second to create.

### In `.env` (Docker) or Configure (Windows)

Server-level switches live in EveJS's `.env` and apply when the services are
recreated (`playerbots.py restart`). On Windows they are fields under
**Configure** and apply at the next Game start. Names below start with
`EVEJS_PLAYER_BOTS_` unless written in full. The dashboard settings above can
also be given starting values here (`TARGET`, `MAX_ONLINE`, `MAX_PER_SYSTEM`
and so on; see [Roster and population](GUIDE.md#roster-and-population)).

<details>
<summary><strong>Common variables</strong></summary>

| Variable | Default | What it does |
| --- | --- | --- |
| `RECRUITMENT_CORPORATION` | empty | Player corporation that `/bots corp inviteall` and automatic recruitment fill (name or ticker). On Docker, set `EVEJS_PLAYER_BOTS_RECRUITMENT_CORPORATION` in `.env`; manual inviteall falls back to your own corporation |
| `AUTO_RECRUIT_CORPORATION` | `0` | `1` recruits eligible bots continuously |
| `RECRUITMENT_BATCH_SIZE` | 4 | Bots per recruitment batch (1–16) |
| `PLAYER_CORPORATION_MEMBER_LIMIT` | 15000 | Seats in a human-led corporation; `0` uses EveJS's skill-based limit |
| `PLAYER_CORPORATION_BOT_LIMIT` | 1000 | Most bots one human-led corporation can hold |
| `PLAYER_CORP_PROFIT_SHARE_PERCENT` | 75 | Share of a bot's net profit paid to its human-led corporation |
| `BOT_CORP_OPERATION_SHARE_PERCENT` | 35 | Share of each profitable job paid to a bot-led corporation |
| `BOT_CORP_DEBT_SHARE_PERCENT` | 70 | Share of each profitable job paid to a bot-led corporation while the pilot owes it for injectors, implants or a ship |
| `SOV_HUBS` | `1` | Sovereignty pilots buy (or have their corporation build) Sovereignty Hubs for claimed systems, and corporation freighters launch them; `0` turns it off |
| `SHIP_READINESS` | `1` | Pilots pick ships by money and job and get the skills (injectors, else free), fitting implants or a ship they can fly; `0` lets them pick only ships they can already fly |
| `SALVAGE` | `1` | Ratters drop a mobile tractor unit after an anomaly and call a corpmate to salvage; `0` turns it off |
| `OVERHEAT` | `1` | Bots overheat modules in fights with players; `0` turns it off |
| `BUBBLES` | `1` | Bots with interdiction spheres or field generators bubble players in null-sec; `0` turns it off |
| `CORP_STIMULUS_M` | `0` | Million ISK paid to a bot corporation running out of ISK; `0` is off |
| `CORP_STIMULUS_BELOW_M` | `500` | The stimulus is paid only below this wallet balance (million ISK) |
| `CORP_STIMULUS_EVERY_H` | `24` | At most once per this many hours per corporation |
| `CORP_MARKETS` | `1` | Far-off bot corporations open a market at their headquarters station; `0` turns it off |
| `ANSIBLEX` | `1` | Sovereignty alliances link their systems with Ansiblex Jump Bridges and route through them; `0` turns it off |
| `CORP_MIN_PROFIT_SHARE_ISK` | 1 | Smallest corporation payout |
| `AGENT_MISSIONS_ENABLED` | `1` | `0` stops giving pilots level 1 agent missions |
| `MAX_AGENT_MISSIONS` | 12 | Most agent missions running at once (0–32; `0` lets running ones finish) |
| `MAP_SAVE_SECONDS` | 60 | How often jump and visit statistics are saved (2–120 s); a clean stop saves them too |
| `VERBOSE_TRACE_FILES` | `0` | `1` writes EveJS's detailed trace files (sync ledger, movement, warp, jump timing and similar); use briefly while diagnosing |
| `REFRESH_EXISTING_PORTRAITS` | `1` | `0` keeps existing portraits instead of refreshing them once |
| `SCIFI_CORPORATION_NAMES` | `1` | `0` names new corporations after their specialty |
| `CORPORATION_EMBLEMS` | `1` | `0` keeps EveJS's default emblem for new corporations |
| `DASHBOARD_BIND` | `127.0.0.1` | `0.0.0.0` opens the dashboard to your network (no login: trusted networks only) |
| `DASHBOARD_PORT` | `8080` | Dashboard port on the host |
| `ADDON_TOKEN` | generated | Private key the server and add-on share; never post it |
| `ADDON_MODE` | `auto` | `disabled` runs the bot cycle inside EveJS instead (no dashboard) |

</details>

<details>
<summary><strong>All other variables</strong></summary>

| Variable | Default | What it does |
| --- | --- | --- |
| `AUTOWORK` | on | `0` starts with autonomous work off |
| `AUTOSTART` | on | `0` turns off seeding at startup |
| `STARTUP_SEED_BATCH_SIZE` | off | 1–25: create that many pilots while starting |
| `STARTING_CAPITAL` | 1,000,000,000 | ISK each new pilot starts with |
| `TRADER_CAPITAL` | 20,000,000,000 | A trader with less is topped up once to this, for its freighters; `0` turns it off |
| `ALLIANCE_MODE` | 1 | 0 dashboard alliances only, 1 corporations sharing an enemy ally, 2 each empire bands together at start |
| `COALITION_MAX_CORPS` | 12 | Most bot corporations a news coalition's alliance takes (2 to 40); members leave old bot alliances one per 10 minutes to join |
| `RISK_TOLERANCE` | 2 | 0 keeps headquarters miners in high-sec, 1 lets them into low-sec, 2 into null-sec |
| `BOT_FLEETS` / `MAX_BOT_FLEETS` / `BOT_FLEET_SIZE` | on / 20 / 5 | Bot-led fleets, how many at once, pilots in each |
| `HOME_RANGE_JUMPS` | 5 | Pilots more jumps than this from their corporation HQ fly home between jobs; `0` turns it off |
| `ORDER_RESTORE_DELAY_MS` | 60000 | Wait after start-up before saved corporation orders are re-issued |
| `BOT_VERSUS_BOT` | on | Pirate and war patrols may target bots |
| `ENGAGEMENT` | on | Bot combat handling; `0` uses EveJS's original combat paths |
| `ENGAGEMENT_FAST_MS` / `ENGAGEMENT_FAST_SLOTS` | 2000 / 12 | How often, and how many, bots in a fight get a quick update |
| `WILDFIRE` | on | Wildfire Protocol after a roster reset |
| `MARKET_MAKING` | on | Trade pilots keep mineral orders outside Jita |
| `PATROL_ROTATION` | on | Pirates spread across destinations |
| `SITE_PRUNE` | on | Clear sites from long-unvisited systems |
| `UNOBSERVED_SITE_TICK_MS` | 10000 | Site upkeep interval where no human is in space; `0` = every tick |
| `WAR_TEST_CORPORATION_ID` | empty | Testing only: favour this human-led corporation for the first war |
| `DASHBOARD_HOST` / `DASHBOARD_CONTAINER_PORT` | `0.0.0.0` / 8080 | Where the dashboard listens inside its container |
| `DASHBOARD_API_TIMEOUT_MS` | 30000 | Dashboard read timeout (10–30 s) |
| `ADDON_API_HOST` / `ADDON_API_PORT` | `0.0.0.0` / 26004 | The server's private API, inside the Docker network only |
| `ADDON_URL` | `http://server:26004` | Where the add-on finds that API |
| `IMAGE_SERVER_URL` | `http://server:26001/` | Where the dashboard gets portraits |
| `EVEJS_IMAGE_SERVER_BIND_HOST` | `0.0.0.0` | EveJS image server address |
| `TICK_STALL_WATCH` / `TICK_STALL_MS` | on / 1000 | Log space ticks longer than this |
| `TELEMETRY_FILE` | off | `1` also writes telemetry to a file |
| `TELEMETRY_QUEUE_SCAN` | off | `1` adds a task-queue scan to telemetry |
| `TELEMETRY_BACKLOG_INTERVAL_MS` | 60000 | How often the backlog is sampled |
| `EVEJS_SPACE_TICK_SCHEDULER` | `deadline` | `interval` brings back the old tick timer |
| `EVEJS_SCHEDULER_MAX_CONCURRENT_DISPATCH` | 64 | Scheduler parallelism (max 128) |
| `EVEJS_SCHEDULER_URGENT_EXTRA_SLOTS` | 8 | Extra slots for steps of bots near players |
| `EVEJS_SCHEDULER_HANDLER_ENTRY_BUDGET_MS` | 25 | Time per game-loop turn for starting bot steps (5-200; more = more steps, a little more lag) |
| `EVEJS_SCHEDULER_IDLE_ENTRY_BUDGET_MS` | 100 | The same while no player is online (0 keeps the normal budget) |
| `EVEJS_SCHEDULER_LEASE_MS` | 120000 | How long a running bot step keeps its scheduler lease (30000 to 600000). Longer than a held game loop, so a slow step is not handed out again as a second copy |
| `EVEJS_SCHEDULER_MAX_PENDING` | 256 | Requests the scheduler may queue before refusing new ones; refused ones are retried |
| `EVEJS_PLAYER_BOTS_ROUTE_REPAIR_MS` | 180000 | How often routes left without a next step are re-queued |
| `EVEJS_PLAYER_BOTS_CORP_MIX` | 1 | `0` turns off the job mix (every job staffed, the rest by standing orders and priorities) |
| `EVEJS_PLAYER_BOTS_ACHIEVEMENTS` | 0 | `1` keeps EVE achievements on (off by default: they cost the game loop time) |
| `EVEJS_PLAYER_BOTS_CORP_SKINS` | 1 | Bots wear the ship SKINs their corporation chose on the Corporations page (0: off) |
| `EVEJS_PLAYER_BOTS_EMBLEM_SLOTS` | 0,1 | Emblem positions used for bots' ships, as "alliance,corporation" |
| `EVEJS_PLAYER_BOTS_LAST_RESORT_JOBS` | 1 | A pilot with no work in its corporation's priorities takes a job of last resort: what its ship is fitted for, an agent mission, or (GM assistance on) the ship its job needs (0: it waits) |
| `EVEJS_PLAYER_BOTS_MOON_MINING` | 1 | Bots anchor refineries at free moons, run moon pulls for bot corporations and mine their ore fields before belts (0: off) |
| `EVEJS_PLAYER_BOTS_MOON_PULL_HOURS` | 6 | With GM assistance on, hours after which a bot corporation's moon pull is brought forward to fracture (the game's shortest pull is 6 days) |
| `EVEJS_PLAYER_BOTS_HIRING` | 1 | Corporations hire new pilots: orders from the Corporations page and from bot corporations nightly, seeded in one window from 04:00 while every bot stands down (0: off) |
| `EVEJS_PLAYER_BOTS_TRADE_DEALS` | 1 | Trade deals between corporations, deliveries by escorted haulers, standing, alliance offers and the daily report by mail (0: off) |
| `EVEJS_PLAYER_BOTS_MEMORY_TRIM_AT` | 70 | Heap use (percent of its limit) above which cached skill maps and docked bots' fitting snapshots are dropped; `EVEJS_PLAYER_BOTS_MEMORY_KEEPER=0` turns the relief off |
| `EVEJS_PLAYER_BOTS_REARM` | 1 | A docked combat pilot with empty guns and no ammunition aboard takes on standard charges, paid from its wallet (0: off) |
| `EVEJS_PLAYER_BOTS_SKILL_TRAINING` | 1 | Every bot keeps its skill queue topped up from its job's plan, buying skillbooks from its own wallet, and trains at the normal rate (0: off) |
| `EVEJS_PLAYER_BOTS_SKILL_BOOK_RESERVE_ISK` | 20000000 | ISK a bot keeps in its wallet when buying skillbooks |
| `EVEJS_PLAYER_BOTS_SECURITY_CALL` | 1 | Security pilots answer a player's "security" or "under attack" in local or corp chat (0: off) |
| `EVEJS_PLAYER_BOTS_STRUCTURE_FIT` | 1 | The HQ steward fits its headquarters structure with weapons, defences, ammunition and services (0: off) |
| `EVEJS_PLAYER_BOTS_HQ_STEWARD` | 1 | One pilot per bot corporation holds its HQ: takes control of its guns, tidies its hangars, broadcasts propaganda (0: off) |
| `EVEJS_PLAYER_BOTS_RAID_EVERY_MS` | 10800000 | How often a corporation raids a rival (hourly under a "Raid our rivals" order; low/null or war targets only) |
| `BRAIN_BANTER_MS` | 360000 | Brain: how often bots banter in a system where a player can read local |
| `BRAIN_OFFSTAGE_BANTER_MS` | 1200000 | Brain: how often two pilots no player can hear have an exchange that is remembered but not posted (0: never; at least 300000) |
| `EVEJS_PLAYER_BOTS_LIVE_BUDGET` | 0 | Working pilots kept fully live out of sight, in the busiest systems; also set on the dashboard (Settings → Live budget). 0 (default): out of sight is simulated and only a player's area is live. Grows with headroom up to Most pilots online |
| `EVEJS_PLAYER_BOTS_COMBAT_JOBS_ONLY` | 1 | Security, piracy and sovereignty pilots only guard, patrol and fight; no sell, hauling, courier or PI chores (0: off) |
| `EVEJS_PLAYER_BOTS_COLONY_SEARCH_HOPS` | 5 | How many jumps a pilot looks for a quiet high-sec system to set up a planetary colony (0–10) |
| `EVEJS_PLAYER_BOTS_DIRECTOR_MAX_OLD_SPACE_MB` | 128 | Memory cap for the director's helper process |
| `EVEJS_GAMESTORE_DIGEST_BASELINES` | 1 | Keep a short fingerprint of each saved table instead of a full copy (0: full copies) |
| `EVEJS_GAMESTORE_PRELOAD_STATIC` | 0 | 1 loads static reference tables at boot instead of on first use |
| `EVEJS_SQLITE_STMT_CACHE` | 1 | Reuse prepared database statements (0: off) |
| `EVEJS_PLAYER_BOTS_FLEET_NAP` | 1 | `0` keeps docked fleet pilots out of sight connected between steps |
| `EVEJS_PLAYER_BOTS_LIVE_MAX_P95_MS` / `_MAX_HEAP_PERCENT` | 600 / 78 | Game-loop delay and heap share above which the live budget shrinks |
| `EVEJS_PLAYER_BOTS_MINER_DEFENSE` | 1 | Miners fight back with combat drones and call for help (0: retreat at once) |
| `EVEJS_PLAYER_BOTS_THREAT_SIGHTING` | 1 | Bots judge bigger hostile ships within 100 km: warp off or engage |
| `EVEJS_PLAYER_BOTS_APPEAR_AT_SITE` | 1 | Simulated miners and patrols appear at their site when a player arrives |
| `EVEJS_PLAYER_BOTS_WAIT_FOR_SAVES` | 0 | 1: bot steps wait for each save (slower, loses less on a hard crash) |
| `EVEJS_PLAYER_BOTS_SEED_HEAP_PERCENT` | 75 | Roster growth pauses above this share of the heap |
| `EVEJS_PLAYERBOTS_COMPUTE_THREADS` | 0 (auto) | Compute threads for industry/trade maths (auto: cores - 2, max 6) |
| `EVEJS_PLAYER_BOTS_BRAIN_REPLY_WAIT_MS` | 10000 | How long a bot named in local waits for the brain's answer |
| `BRAIN_PROVIDER` | `ollama` | The brain's model server: `ollama`, `openai` (any OpenAI-compatible API) or `anthropic` (the Claude API); the Brain page's choice wins |
| `BRAIN_API_URL` / `BRAIN_API_KEY` | empty | Address (empty: the provider's own) and API key for `openai` or `anthropic` |
| `BRAIN_GUIDE_MS` | 1800000 | How often the brain grows corporation guides |
| `EVEJS_SCHEDULER_DEAD_LETTER_ATTEMPTS` | 25 | Retries before a scheduled job is set aside |

</details>

### Quiet travel

Bots only fly routes a real player could see. When a docked bot starts a trip
and no player is on the route or within three jumps of it, it stays docked for
the trip time and is then moved, docked, to a station or one of its
corporation's structures nearest the destination, and flies any last jumps
from there. When that station is in the destination system the trip ends
docked there: the job's own hop to its station is done on paper as well. A
player coming near the route cancels the quiet trip and the bot flies the
rest. This keeps the server's space simulation for the systems players are in.

<details>
<summary><strong>Quiet travel variables</strong></summary>

| Variable | Default | Meaning |
| --- | --- | --- |
| `EVEJS_PLAYER_BOTS_QUIET_TRAVEL` | `1` | `0` turns quiet travel off |
| `EVEJS_PLAYER_BOTS_QUIET_SECONDS_PER_JUMP` | `45` | Trip time per jump (5 – 600) |
| `EVEJS_PLAYER_BOTS_QUIET_BUFFER_JUMPS` | `3` | How far from a player a route counts as watched (0 – 5) |
| `EVEJS_PLAYER_BOTS_QUIET_FROM_SPACE` | `1` | `0` keeps ships already in space flying (routes and hops within a system) |

</details>

### Industry chains

Bot-run corporations with a headquarters office build the full production
tree, from minerals and planetary goods through reactions, components,
invention and T2/T3 to capitals, for their own pilots' ship ladders first and
for profit second. Industry pilots work the plan at the corporation's own
engineering complex (Raitaru, Azbel or Sotiyo) nearest headquarters, with a
manufacturing plant online: it is the industry hub, with the corporation
blueprints and the Industry hangar (division 3) in the corporation's office
there (the first builder to arrive opens it). A corporation without one
buys and anchors a Raitaru in its headquarters system, cores it and fits
the manufacturing plant; its builders wait meanwhile and the floor calls in
other pilots. Miners, PI pilots, patrols (salvage) and gatherers (gas, moon
materials, relics, datacores) deliver to the complex, and anything short is
bought. Player corporations' queues are still built at their headquarters.
`/bots` corp deposit settings still apply.

**The Industry tab** (dashboard, Manage) shows one corporation's production:
targets and why, jobs by state, raw materials still owed, purchases, its plan
log and sales. Its **build queue** comes before everything else: pick items
from the dropdowns (category, group, item: anything with a blueprint or
reaction), or queue a whole corporation fit (hull, modules, drones). Queued
items are built from the whole tree, raw materials are delivered or bought with
corp funds, and the finished items stay in the Industry hangar, never sold.
What the hangar already held when you queued an item is not counted. **Player
corporations** can queue too: their bot members build it with the
corporation's wallet and hangars (they get factory and wallet roles for
that). The brain's hourly review queues what a bot corporation needs, or
profitable products when it needs nothing (two items a pass, five of its own
open at most; it never touches what you queued).

<details>
<summary><strong>Industry chain variables</strong></summary>

| Variable | Default | Meaning |
| --- | --- | --- |
| `EVEJS_PLAYER_BOTS_INDUSTRY_CHAINS` | `1` | `0` turns corporation chains off (the old per-pilot cycle runs instead) |
| `EVEJS_PLAYER_BOTS_INDUSTRY_SPEED` | `10` | How much faster bot industry jobs finish (1 – 1000); player jobs are unchanged |
| `EVEJS_PLAYER_BOTS_GATHER_ISK_PER_HOUR` | `20000000` | Value a gathering trip returns per hour of work |

</details>

### Freight convoys

Bot-run corporations haul with **public courier contracts**: finished goods
from their engineering complex to headquarters (sold there on arrival) and
their industry stock from headquarters to the complex, stockpiled even when
nothing is short; an alliance mate without a complex sends its stock to one
that has one, and fuel blocks go to the corporation's structures in low and
null security. Their own and their alliance's freighter pilots take them;
the cargo is real and a lost freighter drops by the game's rules. The
escort grows with the cargo's value (none under 300 million ISK, 2 pilots
under 1 billion, 4 under 3 billion, a full fleet above), a few convoys run
per region at once (`EVEJS_PLAYER_BOTS_CONVOYS_PER_REGION`, 3), and
`EVEJS_PLAYER_BOTS_CONVOYS=0` turns them off. Players find them on the
contract board, in leaked news and Local talk, from departure and cynosural
field sightings, and
on the Territory Map (`tradeRoutes` in the map API).

### Offline simulation

The same rule covers work. A miner or a PvE security patrol about to undock
where no player can see it stays docked for the length of a live trip and
returns what a live trip returns, on average: ore for its hold at its lasers'
rate, or a replay of a recent live patrol's kills, bounty and loot. Live trips
keep calibrating it. The trip then continues through the normal docked steps.
A player arriving ends the trip early with its share; the next one is flown
live.

Trades that work in space do it on paper out of sight and count as undocked
(station guest lists leave them out): mining, security patrols and mission
sites, gathering, PI pickups and sovereignty. Sovereignty pilots run their
Entosis capture through the game's own capture rules without a loaded
system (warm-up, scoring, one strontium per five-minute cycle); a player
coming within a jump stops the paper link, the progress stays, and the pilot
flies the rest live. Sellers and builders work docked. `EVEJS_PLAYER_BOTS_OFFLINE_SIM=0` turns it off. "Nearby" uses
`EVEJS_PLAYER_BOTS_QUIET_BUFFER_JUMPS`.

Out of sight, a bot-led fleet works on paper together (the FC's trip is
simulated and each pilot docked with it gets its share); a pilot with no job
drifting in space is moved straight into a station in its system; and a
docked pilot whose next step will really start 30 seconds or more from now
logs off until it runs (it is still shown online). Fleets a person leads
always fly live.

Idle bots are shown online during their own play hours (a daily curve, no
session), and a combat pilot flies the hull size its job wants (see the
guide).

<details>
<summary><strong>Offline simulation, combat pilots and projects variables</strong></summary>

| Variable | Default | Meaning |
| --- | --- | --- |
| `EVEJS_PLAYER_BOTS_FLEETS_ON_PAPER` | `1` | `0` keeps every fleet's pilots flying live |
| `EVEJS_PLAYER_BOTS_ONLINE_CURVE` | `1` | `0` shows idle bots offline |
| `EVEJS_PLAYER_BOTS_ONLINE_TZ` | `America/Denver` | Time zone of the daily online curve |
| `EVEJS_PLAYER_BOTS_ONLINE_MIN` / `_MAX` | `30` / `70` | Share of idle bots online at the quietest (08:00) and busiest (20:00) hour, percent |
| `EVEJS_PLAYER_BOTS_JOB_HULLS` | `1` | `0` lets combat pilots climb tiers regardless of their job |
| `EVEJS_PLAYER_BOTS_IDLE_DOCK` | `1` | `0` leaves idle pilots in space to the director's stranded-pilot pass |
| `EVEJS_PLAYER_BOTS_COORDINATOR` | `0` | `1` starts the coordinator: a separate process that keeps fleet, corporation and alliance projects and admits them under the caps. Groundwork only for now (no projects are created yet); the Projects page shows its state |
| `EVEJS_PLAYER_BOTS_LOSS_FLOOR_ISK` | `5000000` | A ship lost on paper never charges a security or piracy pilot below this much ISK, so it keeps money for ammunition, fuel and repairs; `0` turns it off |
| `EVEJS_PLAYER_BOTS_FREE_COMBAT_SHIP` | `1` | A security or piracy pilot with no ship, that neither it nor its corporation can pay for, gets a free ship from its ladder, only where no player can see it; `0` turns it off |
| `EVEJS_PLAYER_BOTS_GM_OUTFITS_PER_MINUTE` | `4` | Most GM-assisted and free combat ships started a minute, server-wide, so a restart doesn't flood the game loop; `0` lifts the limit |
| `EVEJS_PLAYER_BOTS_READINESS_PER_MINUTE` | `6` | Most skill-injector purchases and replacement ships a minute, server-wide; `0` lifts the limit |
| `EVEJS_PLAYER_BOTS_OVERNIGHT_REFUND` | `1` | One-time refund of the NPC paper losses of 2026-12-08 (from 05:40 UTC to the first start of this build) to the security and piracy pilots who paid for them; `0` turns it off |
| `EVEJS_PLAYER_BOTS_STALE_SPACE_MINUTES` | `45` | A working pilot still in space with no player near after this many minutes is docked at a station in its system, so its system stops ticking for nobody; `0` turns it off |
| `EVEJS_PLAYER_BOTS_NAP` | `1` | `0` keeps docked pilots online between steps unless the job itself sleeps |
| `EVEJS_PLAYER_BOTS_BOOT_NAP_HOURS` | `6` | After a restart, how long a docked pilot may wait offline for its first step before it is logged in anyway (0.5 to 24 hours) |
| `EVEJS_PLAYER_BOTS_HEAP_SAMPLING` | `1` | `0` turns off the sampling heap profile behind the hourly "Heap" log lines and `heap-*.json` files |

</details>

---

## Your data and safety

- **Install, upgrade and rollback never touch the game database.** The
  installer changes only source files and `.env`, checks every file against
  known versions first, and keeps everything it replaces in a dated
  `.playerbots-install-backup-*` folder.
- **Nothing starts on its own.** Services start only when you run `--start`
  or `playerbots.py start`, never at machine boot, and the installer never
  creates pilots itself.
- **Bot data lives with your game data**: pilots, jobs, corporation orders
  and the name library are in the EveJS game store. Back them up together.
- **Keep the token private.** The API token in `.env` lets anything on the
  Docker network command the server's bots.
- **Keep the dashboard local** unless your network is trusted. It has no
  login by design.

---

## Territory, intel and the world seed

- **Territory claims.** Corporations claim null-sec around an Upwell
  station they have anchored there: up to five open claims, each a stargate
  jump from their station or a system they claim or hold. Each claimed
  system gets a neutral Sovereignty Hub; sovereignty pilots prefer their
  corporation's claims, only take hubs within 10 jumps of its territory
  (`EVEJS_PLAYER_BOTS_SOV_MAX_HUB_JUMPS`), and a captured system frees the
  claim for the next.
  Bot corporations claim on their own; corporations claiming one system, or
  claiming a system another holds, go to war over it.
- **Map API.** The private API serves the starmap, live bots and
  sovereignty, claims, star classes, an intel report (trade routes with the
  stargate path bots fly, mining, combat, kills,
  wars, structures and one corporation's threats) and orders that send a
  corporation's bots to mine or defend a system. The
  [Territory Map add-on](https://github.com/ubermidas/evejs-territory-map)
  is the browser front end.
- **World seed.** An optional Settings action that starts every corporation
  in its own null-sec region with structures, claims, sovereignty and ISK.
  See [GUIDE.md](GUIDE.md#world-seed-start-in-null-sec-without-the-wait).

---

## More documentation

| Document | What's in it |
| --- | --- |
| [GUIDE.md](GUIDE.md) | The operator's handbook: running the server, roster sizing, every chat command, how the bots behave, performance, troubleshooting, the fitting catalog |
| [CHANGELOG.md](CHANGELOG.md) | What changed in each release, newest first |
| [Territory Map](https://github.com/ubermidas/evejs-territory-map) | A separate add-on: a 3D map of New Eden with territory claims, intel and bot orders, using the map API below |
| [CONTRIBUTING.md](CONTRIBUTING.md) | Repository layout, design rules, tests and building releases |
| [PLAYERBOTS_ROADMAP.md](PLAYERBOTS_ROADMAP.md) | The project's long-form roadmap: shared rules, phases, and dated evidence from test servers |
| [windows-native/README.md](windows-native/README.md) | The EVEJS Launcher package in detail |
| [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md) | Sources and licenses of EveJS code and the fittings |

---

## Reporting problems

> [!CAUTION]
> For the love of the Emperor, please open an issue on
> [the linked GitHub](https://github.com/kroryan/evejs-playerbots-addon/issues)
> if something is not working as intended, rather than reporting it in
> Discord.

A good report has:

1. **What you did** (for example "restarted the server, then opened Corporations").
2. **What happened**, and what you expected instead.
3. **The logs:** on Windows double-click `PlayerbotsLogs.bat`; elsewhere run
   `python3 addons/playerbots/playerbots.py logs > playerbots-logs.txt`.
   Attach the file.
4. The output of `/playerbots test diag` in game chat, if the server runs.

---

## Credits

Built for the original EveJS server and its game services. EveJS news and
community support: the [official EveJS Discord](https://discord.gg/qrdfam8Mz).

The bundled fittings come from the EveJS Discord post "[EveJS v12.3.1] 400+
Saved Fittings", attributed by the maintainer to John Elysian (exact display
name not verified), converted into 5,353 usable fits. See
[Community fittings](GUIDE.md#community-fittings).

Playerbots and the Living Universe project share code in both directions.
Playerbots adapts Living Universe's performance helpers, patrol rotation,
space tick timer and stall watch, and Living Universe builds on parts of
Playerbots. Thanks to them for the collaboration.

**Contributors:** [@gzy40347](https://github.com/gzy40347),
[@ChaosRemnant](https://github.com/ChaosRemnant),
[@ubermidas](https://github.com/ubermidas), also known as Luna (the Luna
updates: corporation recruitment, corporation income, portrait repair, agent
missions and performance work; the dashboard overhaul, corporation
headquarters, housekeeping, and the EveJS 261130.2 release: industry chains,
fleets, alliances, the brain, live budget and performance work, written with
Claude), [@xrizonx](https://github.com/xrizonx) (the Windows launcher
package),
[@bigbang20061](https://github.com/bigbang20061) (non-blocking persistence and
hot-path indexes; five-doctrine ship progression, tactical combat AI, skill
injectors and director self-healing),
[@00Brynhild00](https://github.com/00Brynhild00), and Claude (Anthropic's AI,
through Claude Code), which wrote most of the 261130.2 code, tests and docs
with @ubermidas; its commits are authored "Claude".

**License:** AGPL-3.0-only (see `LICENSE`). Source and license notes for
EveJS and the fittings are in [`THIRD_PARTY_NOTICES.md`](THIRD_PARTY_NOTICES.md).
