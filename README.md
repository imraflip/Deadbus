# Deadbus

**Electrical Safe-to-Work Gate for Jira**

Deadbus proves electrical equipment is dead before maintenance work starts and holds the Jira work order until the work zone is isolated, locked out, tested for dead, and grounded.

## What Deadbus does

In industrial facilities, hospitals, and substations, isolations break down when a secondary power source is overlooked: a backup generator behind an automatic transfer switch, rooftop solar feeding back through a transformer, a UPS supporting a critical board, or an unlocked tie switch. Deadbus models the site's electrical single-line network inside Jira, traces every path from every energy source using a deterministic graph engine, and gates Jira workflow transitions so work cannot start until the zone is genuinely isolated and proven dead.

## Who it is for

- **Planners (electrical supervisors / authorized engineers):** mapped to Jira project administrators. Build and maintain the site's single-line diagram, operate switches, define work zones, and generate isolation plans.
- **Crew members:** mapped to Jira users with **Edit issues** permission. Apply and remove their own personal locks, record test-for-dead measurements, and record temporary grounds.
- **Maintenance planners:** manage work orders in Jira and see immediately whether a job is ready to start or what is blocking it.
- **Viewers:** mapped to Jira users with **Browse projects** permission. View diagrams, isolation plans, energizing paths, and event logs read-only.

Every permission check runs on the server using the caller's Jira account from the Forge context, never from client payloads.

## Features

1. **Single-line network editor and CSV import:** Draw and edit the site electrical network on a Jira project page with buses, cables, sources (utility feed, generator, solar inverter, UPS, capacitor bank), switches (circuit breaker, disconnect, tie switch, automatic transfer switch), and bidirectional transformers, or import a CSV table with deterministic auto-layout and row-numbered error reporting.
2. **Live energy view:** Recolours the diagram immediately after any change using a deterministic multi-source graph walk. Every energy state is communicated with colour, line style, and text label—never colour alone (`LIVE`, `LOCKED`, `OPEN`, `DEAD?`, `PROVEN DEAD`).
3. **Work zone and isolation plan:** Select equipment for a job on the Jira issue panel and compute the minimum set of cut points separating every source from the work zone, ordered safely (open breakers before disconnects, lock and tag, discharge stored energy, test for dead, apply grounds on every side) with the exact reverse order for restoration.
4. **"Why is it live?" path tracing:** While any path can still energize the work zone—including automatic transfer switches or auto-start generators that are not locked open—Deadbus names an exact energizing path in plain words and highlights it on the diagram.
5. **Personal locks, test for dead, and grounds:** Crew members apply personal locks tied to their Jira account. Only the lock owner can remove a lock, except a Planner who provides a written reason recorded in the log. A cut point stays locked until the last lock is removed. Crew record test-for-dead results and grounds directly on the work order.
6. **Jira workflow work gates:** A Jira workflow validator enforces two gates on the work order lifecycle (`Planned -> Isolating -> Ready to work -> In progress -> Work complete -> Re-energize -> Done`). It recomputes isolation from stored data at transition time and refuses **Ready to work** or **Re-energize** with the exact missing items.
7. **Clearance sheet with printable fallback:** Generates a clearance sheet per work order from stored data and the event log—showing switching steps, locks with names and times, test-for-dead records, grounds, and sign-off lines—as a Confluence page (updated in place on regeneration) or as an identical printable view when Confluence is not connected.
8. **Rovo assistant and append-only event log:** A Rovo agent backed by read-only actions queries the same deterministic engine (respecting the caller's Jira permissions) to answer questions such as whether a bay is dead, why it is still live, or what the switching order is. Every switch change, lock, unlock, override, test, and ground is recorded in an immutable, append-only event log, with optimistic version checks refusing conflicting saves.

## How it works

1. **Model the site:** Start from the built-in hospital substation demo seed, paste a CSV table, or start blank on the Deadbus Jira project page.
2. **Trace energy deterministically:** A shared TypeScript graph engine walks from every energy source across cables, bidirectional transformers, closed switches, and unlocked self-closing devices (automatic transfer switches and auto-start generators). The same engine runs in the browser, the Jira workflow validator, and the Rovo actions.
3. **Compute the minimum cut:** Given a work zone on a Jira issue, the engine finds the smallest valid set of lockable cut points (never cutting cables, buses, or transformers), breaking ties by proximity to the zone and preferring circuit breakers over disconnects.
4. **Lock, prove dead, and gate the work:** Crew apply personal locks, discharge stored energy, test for dead, and apply grounds. When the ticket transitions to **Ready to work**, the workflow validator re-evaluates the stored network and locks before allowing work to begin; **Re-energize** is similarly blocked until all locks and grounds are removed.

## Technology

- **Platform:** Atlassian Forge (Node.js runtime, Custom UI)
- **Products:** Jira, Confluence (optional), Rovo
- **Storage:** Forge SQL (prepared statements, optimistic row versioning, append-only event table)
- **Frontend & Engine:** TypeScript, React, Vite, Atlassian design tokens, plain SVG single-line diagram renderer
- **Privacy & determinism:** No external network egress. All electrical isolation calculations run as deterministic TypeScript code inside Atlassian Forge.

## Install and setup

Installation links and step-by-step setup instructions—including creating the demo project and configuring the workflow gates—are maintained in [docs/setup-for-judges.md](docs/setup-for-judges.md).

## Safety notice

Deadbus is a planning and verification aid designed to support a site's own lockout/tagout procedure and qualified personnel. It is **not** a replacement for qualified electrical workers, live plant instrumentation, physical voltage testing, statutory electrical safety procedures, or a site's formal isolation and earthing rules.
