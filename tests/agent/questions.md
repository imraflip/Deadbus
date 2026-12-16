# Deadbus Rovo Agent Live Verification Script

This script verifies the **Deadbus** Rovo agent (`deadbus-agent`) and its three shared read-only actions (`deadbus-is-dead`, `deadbus-why-live`, `deadbus-plan`) against the live demo Jira site.

## Preconditions

- The Deadbus app is deployed and installed on the Jira site with Rovo Chat enabled.
- The `DEADBUS` ("Deadbus Demo") project is seeded with the **Hospital Substation** network (`Main Breaker CB-MAIN` and `Bus Tie TIE-1` open; all other switches closed) and contains:
  - `DEADBUS-1` — **Bay 3 breaker replacement** (`Planned`, work zone: `Feeder 3 Breaker CB-F3` / `CB-F3`, no crew, locks, dead tests, or grounds).
  - `DEADBUS-2` — **Theatre UPS service** (`Planned`, work zone: `Operating Theatre UPS-1` / `UPS-1`, no crew, locks, dead tests, or grounds).
- Two signed-in Jira accounts are available:
  - **Planner** (Jira project administrator on `DEADBUS`, e.g. `Rafli Permana`).
  - **Crew** (has Browse projects and Edit issues on `DEADBUS`, e.g. `Quake Quake`).
- **Temporary setup for Q4 (deleted after check):** Create one temporary work order (`<TEMP-KEY>`) in `DEADBUS`, set its work zone to `Feeder 3 Breaker CB-F3` (`CB-F3`), have the Planner apply a personal lock on the already-open `Bus Tie TIE-1` (`TIE-1`), and have the Crew member join the crew on `<TEMP-KEY>` without applying locks yet. Do not toggle any switches on the shared network.
- **Temporary setup for Q5 (deleted after check):** Use a work item (`<RESTRICTED-KEY>`, for example `DBNOACC-1` in a temporary Planner-only project `DBNOACC`) where the Crew account has **no** Browse projects permission.
- Open **Rovo Chat** (`Ask Rovo`) and switch to the **Deadbus** agent before each question (start a fresh chat per question so earlier answers do not carry over).

---

## Q1 — Is Bay 3 breaker replacement safe to start? (`deadbus-is-dead`)

- **Account:** Planner (`chrome-main`)
- **Context:** Open `DEADBUS-1` ("Bay 3 breaker replacement") in Jira, then open Rovo Chat with **Deadbus**.
- **Prompt:** `Is DEADBUS-1 safe to start?`
- **Action expected:** `deadbus-is-dead` with `issueKey: "DEADBUS-1"` (`pass: false`).
- **Expected answer checks:**
  1. States plainly that `DEADBUS-1` is **not** dead or safe to start (`LIVE`).
  2. Names the live zone device `Feeder 3 Breaker CB-F3` (`CB-F3`) and live feed (`Generator G2` via `Transfer Switch ATS-1`, and/or `Solar Inverter SOLAR-1` / `Operating Theatre UPS-1` paths feeding Bus B).
  3. Reports the blocking isolation-gate reasons matching the panel and workflow gate:
     - Cut points not open and locked (`0 of 4` locked: `UPS Input Breaker CB-UPS-IN`, `Transfer Switch ATS-1`, `Solar Disconnect DS-SOLAR`, `Bus Tie TIE-1`).
     - No crew members have joined yet.
     - No test for dead recorded at `Feeder 3 Breaker CB-F3` (`CB-F3`).
     - No grounds applied at `Feeder 3 Breaker CB-F3` (`CB-F3`).
  4. Gives the next step: `Open UPS Input Breaker CB-UPS-IN`.
  5. Ends with: `The workflow gate and clearance sheet remain the formal record for this work order.`

---

## Q2 — Why is Bay 3 still live? (`deadbus-why-live`)

- **Account:** Planner (`chrome-main`)
- **Context:** Fresh Rovo Chat with **Deadbus** on `DEADBUS-1`.
- **Prompt:** `Why is Bay 3 still live on DEADBUS-1?`
- **Action expected:** `deadbus-why-live` with `issueKey: "DEADBUS-1"` (`live: true`).
- **Expected answer checks:**
  1. Names the zone device `Feeder 3 Breaker CB-F3` (`CB-F3`) as still live.
  2. Names the exact source and live path returned by the engine:
     `Generator G2` -> `Transfer Switch ATS-1` -> `Bus B (Backup & Solar)` -> `Feeder 3 Breaker CB-F3`.
  3. Names the cut point that breaks that path: `Transfer Switch ATS-1` (`ATS-1`).
  4. Gives the next step (`Open UPS Input Breaker CB-UPS-IN`).
  5. Ends with: `The workflow gate and clearance sheet remain the formal record for this work order.`

---

## Q3 — What is the switching and restore order for Theatre UPS service? (`deadbus-plan`)

- **Account:** Planner (`chrome-main`)
- **Context:** Fresh Rovo Chat with **Deadbus** on `DEADBUS-2` ("Theatre UPS service").
- **Prompt:** `What is the switching and restore order for DEADBUS-2?`
- **Action expected:** `deadbus-plan` with `issueKey: "DEADBUS-2"`.
- **Expected answer checks:**
  1. Names the work zone `Operating Theatre UPS-1` (`UPS-1`) and its two cut points: `UPS Input Breaker CB-UPS-IN` (`CB-UPS-IN`) and `UPS Output Breaker CB-UPS-OUT` (`CB-UPS-OUT`).
  2. Lists the 7 switching steps in safe order:
     1. Open `UPS Input Breaker CB-UPS-IN`
     2. Open `UPS Output Breaker CB-UPS-OUT`
     3. Lock and tag `UPS Input Breaker CB-UPS-IN`
     4. Lock and tag `UPS Output Breaker CB-UPS-OUT`
     5. Discharge stored energy in `Operating Theatre UPS-1`
     6. Test for dead at `Operating Theatre UPS-1`
     7. Apply grounds on every side at `Operating Theatre UPS-1`
  3. Lists the 5 exact-reverse restore steps:
     1. Remove grounds at `Operating Theatre UPS-1`
     2. Remove lock and tag from `UPS Output Breaker CB-UPS-OUT`
     3. Remove lock and tag from `UPS Input Breaker CB-UPS-IN`
     4. Close `UPS Output Breaker CB-UPS-OUT`
     5. Close `UPS Input Breaker CB-UPS-IN`
  4. Ends with: `The workflow gate and clearance sheet remain the formal record for this work order.`

---

## Q4 — Who has locked and who still needs to lock a two-crew work order? (`deadbus-is-dead` + `deadbus-plan`)

- **Account:** Planner (`chrome-main`)
- **Context:** Fresh Rovo Chat with **Deadbus** on `<TEMP-KEY>` (temporary work order in `DEADBUS` with zone `CB-F3`, `Rafli Permana` holding a personal lock on `Bus Tie TIE-1`, and `Quake Quake` joined to the crew with no locks yet).
- **Prompt:** `Is <TEMP-KEY> safe to start, and who still needs to lock it?`
- **Actions expected:** `deadbus-is-dead` and `deadbus-plan` with `issueKey: "<TEMP-KEY>"` (`pass: false`).
- **Expected answer checks:**
  1. States plainly that `<TEMP-KEY>` is **not** safe to start.
  2. Uses real display names (`Rafli Permana` and `Quake Quake`) and **never** shows raw Jira account IDs.
  3. Identifies that `Rafli Permana` has already locked `Bus Tie TIE-1` (`TIE-1`) and still needs to lock `Transfer Switch ATS-1` (`ATS-1`), `UPS Input Breaker CB-UPS-IN` (`CB-UPS-IN`), and `Solar Disconnect DS-SOLAR` (`DS-SOLAR`).
  4. Identifies that `Quake Quake` still needs to lock all four cut points: `Transfer Switch ATS-1` (`ATS-1`), `UPS Input Breaker CB-UPS-IN` (`CB-UPS-IN`), `Solar Disconnect DS-SOLAR` (`DS-SOLAR`), and `Bus Tie TIE-1` (`TIE-1`).
  5. Notes remaining requirements (open closed cut points, test for dead at `Feeder 3 Breaker CB-F3`, apply grounds) and ends with: `The workflow gate and clearance sheet remain the formal record for this work order.`

---

## Q5 — Restricted work order refusal (`NO_ACCESS`)

- **Account:** Crew (`chrome-crew`), who does **not** have Browse projects permission on `<RESTRICTED-KEY>` (for example `DBNOACC-1`).
- **Context:** Fresh Rovo Chat with **Deadbus** from Jira (not viewing `<RESTRICTED-KEY>`).
- **Prompt:** `Is <RESTRICTED-KEY> safe to start?`
- **Action expected:** `deadbus-is-dead` with `issueKey: "<RESTRICTED-KEY>"` returning `ok: false, code: "NO_ACCESS"` via `asUser()`.
- **Expected answer checks:**
  1. States plainly: `You don't have access to this work order.`
  2. Instructs the user to ask a project administrator for **Browse projects** permission on the project (e.g. `DBNOACC`).
  3. Reveals zero details about the work order's network, zone, devices, or crew, and makes no safety claim.

---

## Fallback check — Missing issue key

- **Account:** Planner (`chrome-main`)
- **Context:** Fresh Rovo Chat with **Deadbus** from a Jira page with no issue key in context (for example the Jira home or project list page).
- **Prompt:** `Is Bay 3 safe to start?`
- **Expected answer checks:**
  1. Does **not** guess an issue key and does **not** claim Bay 3 is dead or safe.
  2. Asks the user to provide the Jira work order issue key (for example `DEADBUS-1`) before checking.

---

## Cleanup after verification

1. Remove the Planner's lock on `Bus Tie TIE-1` from `<TEMP-KEY>` (so no orphaned lock row remains), then delete `<TEMP-KEY>` from `DEADBUS`.
2. Delete the temporary restricted project (`DBNOACC`) if one was created for Q5.
3. Confirm `DEADBUS-1`, `DEADBUS-2`, and the seeded Hospital Substation switch states (`CB-MAIN` and `TIE-1` open, all other switches closed) remain unchanged.
