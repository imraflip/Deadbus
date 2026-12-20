# Deadbus

**Electrical Safe-to-Work Gate for Jira**

Deadbus proves electrical equipment is dead before work starts. It holds the Jira work order until the work zone is isolated, locked, tested for dead and grounded.

![The Deadbus network editor showing the hospital substation demo, with Bay 3 selected and its live path from the backup generator](docs/deadbus-substation.png)

## Install

**Installation link:** [Install Deadbus](https://developer.atlassian.com/console/install/ed9d55f0-8132-4148-8281-4c8b85ca6188?signature=AYABePws6SN7m4tgfopACOeyTIQAAAADAAdhd3Mta21zAEthcm46YXdzOmttczp1cy13ZXN0LTI6NzA5NTg3ODM1MjQzOmtleS83MDVlZDY3MC1mNTdjLTQxYjUtOWY5Yi1lM2YyZGNjMTQ2ZTcAuAECAQB4CxqLTo9l4lqXuFjNim1xJM%2Bp%2F3TVP9xHS2BrU5DRRucBjMnuV%2Bo3ffkDImXMsC5q5wAAAH4wfAYJKoZIhvcNAQcGoG8wbQIBADBoBgkqhkiG9w0BBwEwHgYJYIZIAWUDBAEuMBEEDJEn5RmKpX1R4yPpOQIBEIA7PMNoV%2FjdZYtupfnZUPSPYNEOevRDOHsccZtrMtnPBbUyDtvv%2Fjm1BaXspHRRZyI28lZlr2ZFiyW3gYIAB2F3cy1rbXMAS2Fybjphd3M6a21zOmV1LXdlc3QtMTo3MDk1ODc4MzUyNDM6a2V5LzQ2MzBjZTZiLTAwYzMtNGRlMi04NzdiLTYyN2UyMDYwZTVjYwC4AQICAHi9bVMAkme4qVQX1fQHo6ePw3H40A7cGfz7yrmSfBWMXgE3F4Pw%2BEx1HomAC%2BlRKg37AAAAfjB8BgkqhkiG9w0BBwagbzBtAgEAMGgGCSqGSIb3DQEHATAeBglghkgBZQMEAS4wEQQMjtPbPRg4TqTMy1tuAgEQgDvlci1xd1Wb3xyTf7iaSrV%2FGm%2FSmFNuo0tby6kN5WsR6hnIGCpJJIURhK6AixWkXc%2Bv09dWUNK4NQgLVgAHYXdzLWttcwBLYXJuOmF3czprbXM6dXMtZWFzdC0xOjcwOTU4NzgzNTI0MzprZXkvNmMxMjBiYTAtNGNkNS00OTg1LWI4MmUtNDBhMDQ5NTJjYzU3ALgBAgIAeDYASx0XCjkny4iLV6vz%2BKtEGSGT6kdt0QRpkn6D%2FlVEAVHeaQJc5g3nKXxYmyY4RxUAAAB%2BMHwGCSqGSIb3DQEHBqBvMG0CAQAwaAYJKoZIhvcNAQcBMB4GCWCGSAFlAwQBLjARBAxW1RaO0bdxMg3htYwCARCAOxSfI67TK2uvpFWvLZpt2lPZ75OiMxYX%2BEJsrQwSQ3cRQ5wIZIHy1c4znM8jGKH6oLwKWTnSzATi6PAOAgAAAAAMAAAQAAAAAAAAAAAAAAAAABHBPj%2BhsT8obgolKueIBED%2F%2F%2F%2F%2FAAAAAQAAAAAAAAAAAAAAAQAAADKFd7hGwRZl9nCXnXYMayAlmEJ%2BjTM%2Bo%2F%2BDoeGbB242%2FIo4p%2Bpn977N6f%2BnUC57wQYxPKON08DKchgRA7Dh%2F7iIMHg%3D&product=jira&product=confluence)

Setup takes about five minutes. Follow [docs/setup-for-judges.md](docs/setup-for-judges.md) to install the app, create the hospital demo and add the two work gates.

## What Deadbus does

Isolations fail when someone misses a second source: a generator behind an automatic transfer switch, rooftop solar feeding back through a transformer, a UPS on a critical board, or a tie switch left unlocked. Deadbus keeps the site's single-line network in Jira, traces every path from every source, and refuses the workflow transition until the zone is really cut off and proven dead.

- **Network editor and CSV import** on the Jira project page: buses, cables, utility feeds, generators, solar inverters, UPS units, capacitor banks, breakers, disconnects, tie switches, automatic transfer switches and transformers.
- **Energy states shown with colour, line style and a text label**, never colour alone: `LIVE`, `LOCKED`, `OPEN`, `DEAD?`, `PROVEN DEAD`.
- **Isolation plan** on each work order: the fewest cut points that separate every source from the zone, the safe switching order, and the exact reverse order for restore.
- **Why is it live?** names the path that still feeds the zone and highlights it on the diagram.
- **Personal locks, test-for-dead records and grounds** for each crew member. Only the lock owner removes a lock, unless a Planner gives a written reason.
- **Two workflow gates.** The Isolation gate holds **Ready to work** and the Restore gate holds **Re-energize**, each listing what is missing.
- **Clearance sheet** as a Confluence page, or as a printable view when Confluence is not connected.
- **Rovo agent** that answers "What does this work order still need?", "Why is part of the zone still live?" and "What is the switching order?" from the same checks.
- **Append-only event log** of every switch change, lock, test, ground and override, with the person and the time.
- **Reset demo** restores the hospital substation demo in one step without touching other projects.

## Roles

Deadbus checks every role on the server from the caller's Jira account, never from what the browser sends.

- **Planner** (Jira project administrator): edits the network, opens and closes devices, sets work zones, generates plans, and resets the demo.
- **Crew member** (Jira **Edit issues** permission): applies and removes their own locks, records test-for-dead results, and applies and removes grounds.
- **Viewer** (Jira **Browse projects** permission): reads diagrams, plans, paths and logs.

## How it works

1. A Planner draws the network or imports it from CSV; Deadbus stores it in Forge SQL.
2. A graph walk from every source marks each device live, counting automatic transfer switches and auto-start generators as closed unless they are locked open.
3. A minimum cut from the sources to the work zone picks the cut points, preferring breakers near the zone, and orders the switching steps safely.
4. Crew lock each cut point, discharge stored energy, test for dead and apply grounds on every side.
5. The workflow validator reruns the same checks from stored data and refuses **Ready to work** or **Re-energize** until every step is done.

## Technology

- Atlassian Forge: Custom UI, `jira:projectPage`, `jira:issuePanel`, `jira:workflowValidator`, `rovo:agent` with actions, Forge SQL
- Jira, Confluence (optional) and Rovo
- TypeScript, React, Vite, Atlassian design tokens and a plain SVG single-line diagram
- One TypeScript engine with no Forge or browser imports, shared by the browser, the workflow validator and the Rovo actions
- No outside AI service and no external network calls

## Development

```sh
npm install
npm --prefix static/network-ui install
npm run typecheck
npm run lint
npm run test
npm run build
forge deploy -e development
forge install -e development
```

## Limits and safety

Deadbus does not read live plant data and does not cover arc-flash studies, protection settings, load flow, mobile use or multi-site rollups. Each Jira project holds one site network.

Deadbus is a planning aid that supports a site's own lockout procedure and qualified people, not a replacement for them. Always prove dead with a tested voltage detector and follow your site's isolation and earthing rules.
