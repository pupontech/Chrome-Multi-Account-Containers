# Multi-Account Containers for Chrome and Edge

Firefox-style containers for Chromium browsers. Sign in to the same site with different accounts in different tabs (for example two Microsoft 365 tenants side by side), each in a color-coded tab group.

Forked from [Credshields/Chrome-Multi-Account-Containers](https://github.com/Credshields/Chrome-Multi-Account-Containers) and rebuilt: the original only swapped cookies for a tab's exact hostname, so sign-ins that go through another site (Microsoft, Google and most company logins) mixed accounts.

## Install (Windows)

1. Double-click **`Install.cmd`**. It copies the extension to `%LOCALAPPDATA%\MultiAccountContainers`, copies that path to the clipboard and opens the extensions page of your default browser (Chrome or Edge).
2. Turn on **Developer mode**.
3. Click **Load unpacked**, paste the path (Ctrl+V) and click **Select Folder**.
4. Pin it: puzzle-piece icon in the toolbar > pin **Multi-Account Containers**.

To pick the browser: `install-windows.ps1 -Browser edge` or `-Browser chrome`.
To update later: run `Install.cmd` again, then click the reload arrow on the extension's card.

Other systems: copy `manifest.json`, `background/`, `content/`, `popup/` and `icons/` to a folder that stays put, and load that folder with **Load unpacked**.

## Use

- **Open a new tab in a container**: click the toolbar button and pick a container. The tab joins a tab group with the container's name and color.
- **Reopen this tab in…**: moves the current page into another container (or out of one).
- **Always open this site in…**: pages from that site opened in a normal tab move to the chosen container automatically.
- **Manage containers**: add (e.g. "Client A", "Client B"), rename, recolor or delete. Deleting a container closes its tabs and forgets its sign-ins.
- Links you open from a container tab stay in that container. Dragging a tab into a container's group moves it into that container.
- After a browser restart, tabs in a container's group are back in that container.

Tabs that aren't in a container are your normal browsing, untouched.

## How it works

Chrome gives extensions only one cookie jar, so containers are built from three parts:

1. **Ownership swap.** For each site, one container at a time owns the browser's real cookies. The others' cookies wait in extension storage. When you switch to a tab, its container takes over the tab's sites: the current owner's cookies are saved and removed, and the tab's container's cookies are put back. Sites that sign in together swap as a group. Groups are built in for Microsoft 365 / Entra ID, Google, AWS, Atlassian, Salesforce, Zoho, Apple, Dropbox and Okta.
2. **Request rules.** A tab can't send or receive cookies for a site its container doesn't own. Background tabs therefore can't use or overwrite another container's sign-in. A page load that could carry the wrong cookies is blocked. The site is swapped and the page loads again, so you may see a quick reload the first time a tab reaches a site another container was using.
3. **Storage separation.** Each page learns its container before its own scripts run. Its `localStorage`, IndexedDB and BroadcastChannel names get a per-container prefix, so apps that keep tokens in browser storage (like Microsoft's sign-in library) stay separate too.

## Limits

These come from Chrome's extension API, not from bugs:

- **One container per site is "live" at a time.** If two tabs of different containers show the same site, the one in the background can't reach the server until you switch to it. Switching swaps the sign-in, and the tab reloads if it got signed-out answers meanwhile. Work in one at a time, like switching between accounts.
- **Service workers and web workers** of a site are shared by all containers. Storage they use directly isn't separated. Sites that serve pages from a service worker usually still work, because the active tab owns the session.
- **Cookies are swapped per site group.** A site that signs in through an identity provider not on the built-in list works too, but the first sign-in after switching may need one extra reload.
- Not available in Incognito windows.

For strict separation where both accounts must stay fully live at the same time, use separate browser profiles instead.

## Tests

End-to-end tests run the extension in a real Chromium against a local test site with its own sign-in provider. They check separate sign-ins and storage, that no cookies cross containers (also across redirects), background tabs, links, site assignment, the popup, extension reload and browser restart:

```
cd test
npm install
npx playwright install chromium
npm test            # add --verbose to see every request and decision
                    # BROWSER_PATH=<path to msedge.exe> npm test  runs them in Edge
```

## License

MIT. See [LICENSE](LICENSE).
