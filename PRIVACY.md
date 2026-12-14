# Privacy

Multi-Account Containers runs entirely in your browser. It has no server, sends nothing anywhere and contains no analytics.

## What it stores, locally

- Your containers (names and colors) and the sites you set to always open in a container.
- For each container, the cookies of the sites it has used, so they can be put back when you switch to that container. These stay in the extension's local storage on your computer. Deleting a container deletes them.

## Why it needs its permissions

- **Read and change data on all websites; cookies:** to save, remove and restore each container's cookies for a site.
- **Block content / modify requests (declarativeNetRequest):** to stop a tab from sending or receiving another container's cookies, and to tell each page which container it is in.
- **Observe requests and navigation (webRequest, webNavigation):** to see which sites a tab loads and which tab opened which, so the right container's sign-in is active.
- **Tabs and tab groups:** to open tabs in a container and show containers as colored tab groups.
- **Storage:** to keep the data listed above.

Source code: this repository.
