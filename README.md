# THE SOUTHERN LEDGER
### Axentia '26 · Economis · House Martell of Sunspear

A macroeconomic strategy simulation for 10 teams. Each team steers the economy of the
Southern Territory through three seasons — peace, drought, and war — using four policy
levers. The engine scores everyone automatically. No judges, no pitches.

---

## Getting it online (Render — free, no card)

You need one URL every team can open. Two stages: GitHub, then Render.

### Stage 1 — put the code on GitHub (no git knowledge needed)

1. Go to **[github.com/new](https://github.com/new)**, name it `southern-ledger`, click **Create repository**.
2. On the empty repo page click **uploading an existing file**.
3. Open this folder, select **everything inside it** — `server.js`, `engine.js`, `config.js`,
   `package.json`, `render.yaml`, `README.md`, and the `public` folder — and drag it in.
4. Click **Commit changes**.

> Drag the *contents* of the folder, not the folder itself.

### Stage 2 — deploy on Render

1. Go to **[dashboard.render.com](https://dashboard.render.com)** and sign up (free, no card).
2. Click **New → Blueprint**, connect GitHub, and pick your `southern-ledger` repo.
3. Render reads `render.yaml` and configures itself. It asks for one value:

   | Key | Value |
   |---|---|
   | `ADMIN_PASSWORD` | *something only you know* |

4. Click **Apply**. First deploy takes 2–3 minutes.

You get a URL like `https://southern-ledger.onrender.com`.

### Your three links

| Who | Link |
|---|---|
| **Teams** | `https://southern-ledger.onrender.com` |
| **You** | `…onrender.com/admin` |
| **Projector** | `…onrender.com/board` |

---

## Two rules for the free plan

The free plan has no permanent storage, so read these once.

**1. Keep the projector tab open all event.**
Render puts a free service to sleep after 15 minutes with no traffic, and waking it takes
about a minute. The `/board` page checks in every 2 seconds, so one open tab keeps the game
awake from briefing to prize-giving. Open it first, close it last.

**2. Download a backup after every round.**
Render can restart a free service at any time, which wipes the game. After each engine run
the admin screen reminds you — click **Download backup / full JSON** and keep the file.

If the game ever does vanish, recovery takes about thirty seconds:

1. Reload `/admin` and log in
2. Under **Restore from a backup**, choose your most recent file
3. Click **Restore this backup**

Every score, every round of history, and every team's access code comes back exactly as it
was. Teams reload the page, re-enter the same codes, and you carry on. This is tested — a
game was destroyed mid-event and restored, and round 3 played through to a normal finish.

> **Want to skip both rules?** Render's paid Starter instance adds a permanent disk and never
> sleeps, and the game then recovers on its own with no backup files. It is the only thing
> the paid plan buys you here.

> **No internet at the venue?** Install Node from [nodejs.org](https://nodejs.org), open a
> terminal in this folder, run `npm start`, and teams on the same Wi-Fi open the
> `http://192.168.x.x:8080` address it prints.

---

## Running the event (165 minutes)

| Phase | Time |
|---|---|
| Briefing & setup | 15 min |
| **Round 1** — Peace & Trade | 45 min |
| **Round 2** — Drought & Blockade | 45 min |
| **Round 3** — War Mobilisation | 45 min |
| Winner announcement | 15 min |

**Setup:** On `/admin`, type your team names (comma separated) or set a count, and click
**Create**. Each team gets a 5-character access code. Read the codes out — teams enter them
on the main URL to take their seats.

**Each round is three clicks:**

1. **Open Round N** — starts a 40-minute countdown and pushes the scenario to every team
2. **Lock the Sliders** — freezes input (happens automatically at 00:00 anyway)
3. **Run the Engine** — computes and publishes results to everyone at once

The admin screen shows this as a checklist. The correct next button is always the big
orange one.

---

## What teams control

| Lever | Range | Active | Effect |
|---|---|---|---|
| **Central Credit Rate** | 1–10% | all | Cheap credit stimulates trade but feeds inflation; tight credit cools prices and contracts output |
| **Population Tithe** | 5–50% | all | Fills the treasury; drains spending power and goodwill |
| **Port Customs Tariff** | 0–50% | all | Quick revenue, but merchant fleets bypass the port and imports cost more |
| **Public & Military Spending** | 10–100M | all | Drives growth and stocks; overspend and the Iron Bank comes calling |
| **Military Share of Spending** | 0–100% | R2, R3 | Splits gold between granaries and the fleet |
| **Conscription of Farm Labour** | 0–40% | R3 | Raises war readiness sharply — and empties the fields |

Results stay hidden until the engine runs. Teams reason from their notes and last round's
closing position. When results publish, each team sees a full audit trail of every
contribution to growth, prices, approval and the treasury.

---

## Scoring

| Pillar | Weight | Measures |
|---|---|---|
| Real Economic Growth | 30% | GDP sustained over three rounds |
| Citizen Approval | 20% | Population satisfaction (0–100) |
| Fiscal Health | 20% | Reserves accumulated, less Iron Bank debt |
| Price Stability | 20% | Inflation held near the 2–4% target |
| War Preparedness | 10% | Fleet, grain, troops and gold when war comes |

Approval below 40 triggers civil unrest: a 15% penalty on the composite score. Highest
composite after Round 3 wins, computed automatically.

**Balance:** swept across ~9,500 policy combinations. Doing nothing scores ~66; the best
fixed strategy 72; optimal adaptive play 75; the worst ~26. Three of the four levers have
interior optima, so extremes lose, and 25 distinct policy mixes appear in the top 50. There
is no single dominant strategy to find.

---

## Admin controls

- **Clock** — hold for announcements, add or remove 5 minutes
- **Send a Raven** — broadcast news to every screen; five preset events included
- **Scenario Shocks** — adjust any round's severity before you open it
- **Edit a team** — rename, set their sliders if a laptop dies, or correct any metric
- **Export** — full CSV of every decision and result for the debrief

### If something goes wrong

| Problem | Fix |
|---|---|
| A team's laptop dies | Admin → Edit → set their sliders manually |
| The site restarts and the game is empty | Restore your latest backup file (see above) |
| You ran the engine early | Re-open the same round number |
| You want a clean slate | Admin → Wipe game |

---

## Tuning

Every coefficient lives in **`config.js`**, commented and grouped. Change a number, press
Run again. Common edits: `game.decisionMinutes` (window length), `shocks[2].food` (drought
severity), `scoring.weights` (pillar weights).

---

## Files

```
server.js    web server, game state, admin actions   (no dependencies)
engine.js    the economic model — pure functions
config.js    every tunable number
public/      the four screens: join, player, admin, projector
render.yaml  tells Render how to run it — you never edit this
```
