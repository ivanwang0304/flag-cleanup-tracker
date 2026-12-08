# flag-cleanup-tracker

Live dashboard of open lua-apps flag cleanup PRs assigned to you: required CODEOWNERS teams and whether a member of each has approved, reviews, CI status, and merge conflicts. Each page load fetches fresh data from the GitHub GraphQL API in the browser.

On first visit, paste a classic PAT with `repo` and `read:org` scopes, SSO-authorized for the Roblox org. It is kept only in this browser's `localStorage`; "Forget token" clears it.

To change the repo, search query, or ignored owners, edit `CONFIG` in `tracker.mjs`.

Tests: `node --test tracker.test.mjs`
