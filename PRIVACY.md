# Privacy Policy

Last updated: Dec 24, 2026

The extension is designed to run in the browser and keep ordinary settings and feature state in local browser extension storage.

## Data stored locally

The extension uses local browser extension storage for settings, feature preferences, cached item data, UI state, notification settings, and optional 2FA autofill data.

## Optional 2FA autofill

If you choose to save a 2FA secret, it is stored in your browser extension storage. When the password lock option is used, the secret is encrypted with a password-derived key before storage. The password itself is not stored. A settings backup you export includes the 2FA secret as it is stored (encrypted if you set a lock password), so keep that file private.

## Remote requests

The extension contacts Roblox, Rolimons, Routility, and nevos-extension.com APIs over HTTPS to provide item values, trade analysis, item proof lookup, trade history features, update checks, and related extension functionality.

## Trading Wrapped

Trading Wrapped works out your year in your browser. When you open it, the extension reads your completed trades for the year and your Robux totals for the last 12 months from Roblox, and your public Rolimons profile and Rolimons' public leaderboard. The year's trades are saved in the extension's browser storage so later visits are quick; "Delete the saved copy" on the recap removes them. A goal you set for next year is kept in extension storage. None of this is sent to nevos-extension.com. "Compare with a friend" looks up only the username you type, on Roblox and Rolimons.

## Recent Trades on Rolimons player pages

When you open Recent Trades on a Rolimons player page, the extension asks routility.io for that player's trades using their public Roblox user id. No account details or cookies are sent.

## RoUtility trade ads

If you turn on RoUtility trade ads, the extension posts the ad you build to routility.io using your own RoUtility sign-in in this browser, reads your RoUtility ads to respect its posting limits, and removes the previous ad it posted. The extension never signs in to RoUtility for you.

## Trade history and analysis

If trade history or trade analysis features are used, trade-related data may be sent to nevos-extension.com endpoints so the feature can evaluate or store trade information. Values shown next to traders and friends are looked up through nevos-extension.com using their Roblox user ids. These requests are used to provide the requested extension features. Item history comes from RoUtility's public trade tracker: our server asks it using only the item or copy id, and does not pass on your account or IP address.

## Trader reviews

Full only. While "Trader Reviews" is on, opening a Roblox profile asks nevos-extension.com for that profile's reviews, which sends its user ID.

To write, report or manage reviews you sign in on Roblox's own page, or, while Roblox limits that sign-in, the Extension saves a temporary outfit named with a code on your Roblox account, our server looks for that name in Roblox's public outfit list, and the Extension then deletes the outfit. We store your Roblox username and user ID, not your password or any Roblox login. Your account's age is checked once and not stored. A review (comment, date, your username, who it is about) is public to everyone with the Extension until you delete it, except that a review hidden after reports keeps a record without its text. Reported reviews are also posted to a private staff channel on our Discord server.


## Problem reports

"Report a problem" (the flag button at the top of the Extension's settings window) sends a report only when you press Send. It contains what you typed plus the parts you leave ticked:

- **Diagnostics:** Extension version, browser, settings you changed, and the Extension's last errors and failed requests, each with the kind of page it happened on. Addresses are cut to host and path, with names and long IDs removed.
- **Screenshot:** the current tab, offered only on Roblox and Rolimons tabs.
- **Page details:** page address and title, window size.

The settings window shows exactly what will be sent first. Diagnostics never include passwords, cookies or 2FA codes. A screenshot shows whatever is on screen, so the settings window unticks it when a 2FA code box or account settings may be visible.

Until you send a report, the Extension keeps its last errors and failed requests in browser session storage, which the browser clears when it closes.

A sent report is stored on nevos-extension.com and posted to a private staff channel on our Discord server. Both copies are deleted after 30 days. Your IP address only limits spam and is not stored with the report.

The LITE build never sends reports; it only copies them for you to paste.

## No sale of user data

We do not sell user data. We do not use extension data for advertising or unrelated profiling.

## Cookies

The extension manifest does not request cookie permissions. The website may be served as a static site and does not require cookies for the extension download pages.

## Permissions

The extension requests permissions needed for its features, including storage, alarms, notifications, and access to the supported Roblox and trading-data domains declared in the extension manifest.

## Contact

For privacy questions, support, or removal requests, contact us through the official Discord linked on the website.
