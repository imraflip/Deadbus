# Deadbus Setup for Judges

Setting up takes about five minutes. You need a Jira Cloud site where you are a **Jira administrator**. A second Jira user is optional, and lets you try a two-person crew.

Jira now calls projects **spaces** in its menus. This guide uses the labels you see on screen.

## 1. Install the app

**Installation link:** [Install Deadbus](https://developer.atlassian.com/console/install/ed9d55f0-8132-4148-8281-4c8b85ca6188?signature=AYABePws6SN7m4tgfopACOeyTIQAAAADAAdhd3Mta21zAEthcm46YXdzOmttczp1cy13ZXN0LTI6NzA5NTg3ODM1MjQzOmtleS83MDVlZDY3MC1mNTdjLTQxYjUtOWY5Yi1lM2YyZGNjMTQ2ZTcAuAECAQB4CxqLTo9l4lqXuFjNim1xJM%2Bp%2F3TVP9xHS2BrU5DRRucBjMnuV%2Bo3ffkDImXMsC5q5wAAAH4wfAYJKoZIhvcNAQcGoG8wbQIBADBoBgkqhkiG9w0BBwEwHgYJYIZIAWUDBAEuMBEEDJEn5RmKpX1R4yPpOQIBEIA7PMNoV%2FjdZYtupfnZUPSPYNEOevRDOHsccZtrMtnPBbUyDtvv%2Fjm1BaXspHRRZyI28lZlr2ZFiyW3gYIAB2F3cy1rbXMAS2Fybjphd3M6a21zOmV1LXdlc3QtMTo3MDk1ODc4MzUyNDM6a2V5LzQ2MzBjZTZiLTAwYzMtNGRlMi04NzdiLTYyN2UyMDYwZTVjYwC4AQICAHi9bVMAkme4qVQX1fQHo6ePw3H40A7cGfz7yrmSfBWMXgE3F4Pw%2BEx1HomAC%2BlRKg37AAAAfjB8BgkqhkiG9w0BBwagbzBtAgEAMGgGCSqGSIb3DQEHATAeBglghkgBZQMEAS4wEQQMjtPbPRg4TqTMy1tuAgEQgDvlci1xd1Wb3xyTf7iaSrV%2FGm%2FSmFNuo0tby6kN5WsR6hnIGCpJJIURhK6AixWkXc%2Bv09dWUNK4NQgLVgAHYXdzLWttcwBLYXJuOmF3czprbXM6dXMtZWFzdC0xOjcwOTU4NzgzNTI0MzprZXkvNmMxMjBiYTAtNGNkNS00OTg1LWI4MmUtNDBhMDQ5NTJjYzU3ALgBAgIAeDYASx0XCjkny4iLV6vz%2BKtEGSGT6kdt0QRpkn6D%2FlVEAVHeaQJc5g3nKXxYmyY4RxUAAAB%2BMHwGCSqGSIb3DQEHBqBvMG0CAQAwaAYJKoZIhvcNAQcBMB4GCWCGSAFlAwQBLjARBAxW1RaO0bdxMg3htYwCARCAOxSfI67TK2uvpFWvLZpt2lPZ75OiMxYX%2BEJsrQwSQ3cRQ5wIZIHy1c4znM8jGKH6oLwKWTnSzATi6PAOAgAAAAAMAAAQAAAAAAAAAAAAAAAAABHBPj%2BhsT8obgolKueIBED%2F%2F%2F%2F%2FAAAAAQAAAAAAAAAAAAAAAQAAADKFd7hGwRZl9nCXnXYMayAlmEJ%2BjTM%2Bo%2F%2BDoeGbB242%2FIo4p%2Bpn977N6f%2BnUC57wQYxPKON08DKchgRA7Dh%2F7iIMHg%3D&product=jira&product=confluence)

1. Open the Deadbus installation link while signed in as an administrator.
2. Select **Get app**.
3. Under **Select a site to install this app on**, choose your site. The app is installed on Jira.
4. Optional: under **Select any additional Atlassian apps that you would like to connect this app to**, tick **Confluence** (see section 2).
5. Select **Install** and stay on the page until it shows **Installation successful**. With Confluence ticked, Jira installs first and Confluence connects after it. If Confluence was not connected, open the link again, choose the same site, tick **Confluence** and select **Install**.

## 2. Connect Confluence (optional)

Deadbus can save each clearance sheet as a Confluence page. To use it, tick **Confluence** on the install screen (section 1, step 4). Without Confluence, the **Clearance sheet** tab says Confluence is not connected and opens the same sheet with **Open printable view**, so every other step still works.

## 3. Create the demo

1. Open any company-managed software space that does not use Deadbus yet. If you have none, create one from the Kanban template.
2. Select the **Deadbus** tab. If it is not visible, look under **More**.
3. Select **Set up hospital demo**. The page names each step. It takes about half a minute.
4. When the message says **Deadbus Demo is ready**, select **Open Deadbus Demo**.

You now have:

- The space **Deadbus Demo**, with a single-line diagram of a hospital substation.
- The workflow **Deadbus work order**: Planned, Isolating, Ready to work, In progress, Work complete, Re-energize, Done.
- Two work orders: **Bay 3 breaker replacement** and **Theatre UPS service**.
- Both work gates on the workflow, unless the message says one is missing. In that case follow section 5.

The button is safe to use again. It finds what exists and adds only what is missing.

Find the work orders on the **List** tab. The Kanban board starts with columns only for In Progress and Done, so it looks empty until a work order reaches one of those statuses.

### If you are not a Jira administrator

A space administrator can use the same button. It puts the hospital network and the two work orders into the space that is open, but it cannot create the demo space or its workflow. A Jira administrator can then add the gates to your own workflow with section 5.

## 4. Show the Deadbus panel on every work order

A Jira administrator does this once per space.

1. On the **List** tab of Deadbus Demo, select the key of **Bay 3 breaker replacement** (for example DEADBUS-1). Selecting the title text edits it instead of opening it.
2. Under the title, select the app button (**View app actions**), then **Deadbus**. The panel opens on the work item.
3. At the top right of the Deadbus panel, select **...**, then **Show for all work items**.

The panel now shows on every work item in this space, for everyone who can see it.

## 5. Add the work gates by hand

You need this only if a gate is missing, or to use the gates in your own company-managed space. It needs a Jira administrator.

1. Select the **Settings** gear at the top right, then **Work items**.
2. In the sidebar, select **Workflows**.
3. Find **Deadbus work order**. In its row select **...**, then **Edit**.
4. Select the transition **Ready to work** (from Isolating to Ready to work). The **Transition** panel opens on the right.
5. Select **Add Rule** at the top. Search for `Deadbus`, choose **Deadbus work gate**, then **Select**.
6. Choose **Isolation gate**, then **Add**.
7. Select the transition **Re-energize** (from Work complete to Re-energize).
8. Select **Add Rule** again and choose **Deadbus work gate**, then **Select**. Choose **Restore gate**, then **Add**.
9. Select **Update workflow**. The gates do not work until you do this.

To check a gate, select its transition, then **View all** next to Rules, then the **Validate details** tab. The rule reads "Enforces Isolation gate" or "Enforces Restore gate".

In your own workflow, put the Isolation gate on the transition that lets work start, and the Restore gate on the transition that lets equipment be energized again. The status before the Restore gate must be named **Work complete**, because the gate reads that name.

## 6. Add a second person (optional)

Anyone who can edit work items in Deadbus Demo can join a crew. In most sites every Jira user already can. If yours cannot:

1. In the sidebar, select **...** next to **Deadbus Demo**, then **Space settings**.
2. Select **People**, then **Add people**.
3. Enter the person, choose a role that can edit work items, and select **Add**.

## 7. Try it

Finish Bay 3 before you start the UPS job. Both work orders use the same network and share a cut point.

1. Open **Bay 3 breaker replacement**. The Deadbus panel shows the work zone as `LIVE` and names the path that feeds it.
2. Move the work order to **Isolating**, then try **Ready to work**. The gate refuses and says what is missing.
3. On the **Plan** tab, read the cut points and the switching order.
4. On the **Locks** tab, open each cut point in the switching order from the **Plan** tab (the next one to open is highlighted; Bus Tie TIE-1 is already open), then select **Apply my lock** on each. If a second person joins with **Join crew**, they lock every cut point too.
5. On the **Test and grounds** tab, select **Record DEAD**, then **Apply ground** at each location.
6. Move the work order to **Ready to work**. The gate lets it through.
7. Move it to **In progress**, then **Work complete**, then try **Re-energize**. The gate refuses while a lock or ground is on.
8. Select **Remove ground** at each location, then **Remove my lock** on each cut point. Move the work order to **Re-energize**.
9. The **Log** tab shows every step with the person and the time.
10. On the **Clearance sheet** tab, choose a **Confluence space** and select **Generate clearance sheet**, or select **Open printable view**. Generating again updates the same page.
11. Select **Ask Rovo** at the top of Jira. At the top of the chat, select the agent name (**Rovo**), search for `Deadbus` and select **Deadbus**. Ask `What does DEADBUS-1 still need?`, `Why is DEADBUS-1 still live?` or `What is the switching order for DEADBUS-1?`. Use the key that **Bay 3 breaker replacement** shows if it is not DEADBUS-1.

## 8. Reset the demo

A Planner can put Deadbus Demo back to its starting state at any time, for example before showing it to someone else.

1. Open **Deadbus Demo** and select the **Deadbus** tab.
2. In the toolbar, select **Reset demo**. The button shows only on Deadbus Demo, and only for a Planner.
3. Read the dialog and select **Reset demo**. It removes the demo network, zones, locks, test-for-dead records and grounds for this space only. Other spaces are not affected.
4. When it says **Demo reset complete**, select **Close**.

The hospital substation is back with Main Breaker CB-MAIN and Bus Tie TIE-1 open, and both work orders are in **Planned** with their work zones set. A work order that had moved past Planned is replaced by a new one in Planned.

Deadbus is a planning aid that supports a site's own lockout procedure and qualified people, not a replacement for them.
