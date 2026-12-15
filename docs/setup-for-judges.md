# Deadbus Setup for Judges

Setting up takes about five minutes. You need a Jira Cloud site where you are a **Jira administrator**. A second Jira user is optional, and lets you try a two-person crew.

Jira now calls projects **spaces** in its menus. This guide uses the labels you see on screen.

## 1. Install the app

1. Open the Deadbus installation link while signed in as an administrator.
2. Choose your Jira site, review the permissions and select **Install**.

## 2. Create the demo

1. Open any company-managed software space that does not use Deadbus yet. If you have none, create one from the Kanban template.
2. Select the **Deadbus** tab. If it is not visible, look under **More**.
3. Select **Set up hospital demo**. The page names each step. It takes about half a minute.
4. When the message says **Deadbus Demo is ready**, select **Open Deadbus Demo**.

You now have:

- The space **Deadbus Demo**, with a single-line diagram of a hospital substation.
- The workflow **Deadbus work order**: Planned, Isolating, Ready to work, In progress, Work complete, Re-energize, Done.
- Two work orders: **Bay 3 breaker replacement** and **Theatre UPS service**.
- Both work gates on the workflow, unless the message says one is missing. In that case follow step 4.

The button is safe to use again. It finds what exists and adds only what is missing.

Find the work orders on the **List** tab. The Kanban board starts with columns only for In Progress and Done, so it looks empty until a work order reaches one of those statuses.

### If you are not a Jira administrator

A space administrator can use the same button. It puts the hospital network and the two work orders into the space that is open, but it cannot create the demo space or its workflow. A Jira administrator can then add the gates to your own workflow with step 4.

## 3. Show the Deadbus panel on every work order

A Jira administrator does this once per space.

1. On the **List** tab of Deadbus Demo, open **Bay 3 breaker replacement**.
2. Under the title, select the app button (**View app actions**), then **Deadbus**. The panel opens on the work item.
3. At the top right of the Deadbus panel, select **...**, then **Show for all work items**.

The panel now shows on every work item in this space, for everyone who can see it.

## 4. Add the work gates by hand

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

## 5. Add a second person (optional)

Anyone who can edit work items in Deadbus Demo can join a crew. In most sites every Jira user already can. If yours cannot:

1. In the sidebar, select **...** next to **Deadbus Demo**, then **Space settings**.
2. Select **People**, then **Add people**.
3. Enter the person, choose a role that can edit work items, and select **Add**.

## 6. Try it

Finish Bay 3 before you start the UPS job. Both work orders use the same network and share a cut point.

1. Open **Bay 3 breaker replacement**. The Deadbus panel shows the work zone as `LIVE` and names the path that feeds it.
2. Move the work order to **Isolating**, then try **Ready to work**. The gate refuses and says what is missing.
3. On the **Plan** tab, read the cut points and the switching order.
4. On the **Locks** tab, open each cut point in the order shown, then select **Apply my lock** on each. If a second person joins with **Join crew**, they lock every cut point too.
5. On the **Test and grounds** tab, select **Record DEAD**, then **Apply ground** at each location.
6. Move the work order to **Ready to work**. The gate lets it through.
7. Move it to **In progress**, then **Work complete**, then try **Re-energize**. The gate refuses while a lock or ground is on.
8. Select **Remove ground** at each location, then **Remove my lock** on each cut point. Move the work order to **Re-energize**.
9. The **Log** tab shows every step with the person and the time.

Deadbus is a planning aid that supports a site's own lockout procedure and qualified people, not a replacement for them.
