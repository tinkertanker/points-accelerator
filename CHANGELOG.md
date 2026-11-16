# Changelog

All notable user-facing changes are announced by the bot on each redeploy to
the configured announcements channel. Entries follow
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and the project uses
[Semantic Versioning](https://semver.org/).

The bot reads the version from `apps/backend/package.json` on startup,
finds the matching entry here, and announces it once per version.

## [0.12.1] - 2026-11-16

### Changed
- `/donate` now converts in whole units of the cheaper side. When 1 currency is worth less than 1 point, any whole amount of currency converts exactly, so 1040 currency at a rate of 0.0001 adds 0.104 points. Otherwise only whole points are added. Leftover currency stays in the donor's wallet, and donations too small to convert are refused without charging anything.
- The dashboard's donation rate setting now accepts fractional rates down to 0.000001.
- Reaction reward rules can leave the maximum payout blank for no cap, and the cap now works for deductions as well as awards.

### Fixed
- Donation messages no longer show floating-point noise such as 0.10400000000000001, and bot totals and payouts are rounded to 6 decimal places.
- `/sell` and `/buy group` respond before slower Discord lookups, so they no longer fail with "The application did not respond".
- Store listings are only posted to channels in the same server, checked against Discord at the moment of posting.
- Custom logos and favicons are readable again on self-hosted dashboard installs.

## [0.12.0] - 2026-11-01

### Added
- Trusted local AI clients can connect through MCP with 43 administrator tools for settings, groups, points, wallets, shop, purchases, participants, assignments and more. Tools use your Discord dashboard session, recheck administrator access and guild membership, and audit writes, including destructive operations. See `docs/mcp.md` for setup and safety details.

### Fixed
- Group updates now reject IDs belonging to another guild instead of allowing cross-guild changes.

## [0.11.3] - 2026-06-23

### Changed
- Behind-the-scenes database tuning so the bot stays snappy as more servers come online: passive message rewards and reaction rewards now hit the database far less often, group purchases no longer fire one lookup per member, and shared leaderboards and balances cost less to load. No behaviour changes for anyone using the bot.
- Postgres is now configured with sane memory and timeout defaults for a shared host, and a pair of new indexes backs the busiest queries.

### Fixed
- Web-only dashboard installs are now fully documented, and the Docker builds are faster and more reproducible thanks to a lockfile-based install and a tighter build context.

## [0.11.2] - 2026-06-19

### Changed
- Lucky draws can now run for as little as 10 seconds (previously the minimum was 5 minutes).

## [0.11.1] - 2026-06-17

### Fixed
- `/kahoot` now awards ranked winners personal wallet currency instead of shared group points.

## [0.11.0] - 2026-06-15

### Added
- Members who are not mapped to a group can now start earning personal wallet currency from messages right away. Group points still require a group, and admins can turn this off with the new "Let members without a group earn" setting (on by default). Group-less members can also check `/balance`, send `/transfer`, and place `/bet` from their wallet.

## [0.10.4] - 2026-06-01

### Added
- Reaction reward rules can now award group points as either a fixed amount or a count multiplier, while existing participant currency rewards remain available.

## [0.10.0] - 2026-06-01

### Added
- Store catalogue rows now have a duplicate action before archive, making it faster to create similar rewards.

### Fixed
- Store saves now warn about incomplete item rows instead of refreshing away partially filled entries.

## [0.9.4] - 2026-05-30

### Added
- `/gofundme leaderboard` shows the top donors for the active GoFundMe campaign, ranked by personal wallet points donated.

## [0.9.3] - 2026-05-30

### Fixed
- `/gofundme` status messages now show readable Discord display names in campaign titles instead of raw mention IDs.

## [0.9.2] - 2026-05-30

### Fixed
- `/gofundme` donations now use personal wallet points instead of shared group points, and the migration converts existing GoFundMe donations 1:1 by refunding the group and charging the participant wallet.

## [0.9.1] - 2026-05-30

### Added
- `/gofundme` lets admins set a shared group-points goal and students donate from their current group balance towards an emoji progress bar.

## [0.9.0] - 2026-05-30

### Added
- `/kahoot` awards staggered group points to ranked winners, with configurable starting points and per-rank step-downs for up to five winners.

## [0.8.0] - 2026-05-30

### Added
- Admins can now rescale participant wallet currency and group points by a decimal factor, with dry-run previews and append-only correction entries.

### Changed
- Store items now use shared group points only. Existing item prices are preserved as group-point costs, and group approval still applies.

### Removed
- Personal shop purchases are retired. Participant wallet currency remains for transfers, donations, and betting.

## [0.7.0] - 2026-05-13

### Added
- Sign-in now offers a server picker: pick which Discord guild to manage, with the existing guild pre-selected when you only belong to one.
- New "Switch server" button in the topbar (when you can manage more than one guild) and an "Add the bot to another server" link that opens Discord's install URL for onboarding a second guild.

### Changed
- Discord sign-in now asks for permission to see your server list so the dashboard can show only the guilds the bot is installed in. Stale guild selections fall back to the picker instead of erroring.
- Bot slash commands now register per-guild for every connected guild, and a new guild auto-provisions its config the moment the bot joins.

## [0.6.1] - 2026-05-09

### Added
- `/assignments` is now public, newest-first, paginated, and shows whether the caller has already submitted each assignment.
- `/submit` now makes notes/comments and work links explicit, including normalising plain domains such as `code.tk.sg`.
- Submissions can now post public receipts back to the submitter while keeping the admin review flow in the configured submissions channel.

### Changed
- Submission review messages now use a compact board-style embed with group credit, submitter, short ID, media link, and Accept/Reject controls.
- Resubmissions now ask for confirmation before replacing the pending submission. Confirmed replacements delete the old feed message and keep the latest submission for review.
- Assignment lookup errors now render as a clearer Discord card instead of a long plain-text message.
- Economy reset tooling in the dashboard has a cleaner, denser layout for safer admin review before applying changes.

### Fixed
- MP4 submission uploads are now stored with inline, preview-friendly metadata for Discord, including macOS screen recordings that Discord labels as QuickTime.

## [0.6.0] - 2026-05-01

### Added
- **Admin tools** dashboard tab housing two new features for keeping the economy under control.
- **Economy reset tool** — four modes for recovering from runaway balances: keep the last N digits (modulo), cap at a maximum, reverse ledger entries since a timestamp, or set everyone to a fixed value (the ☢️ Nuke option). Every mode has a dry-run preview, and all writes are append-only `CORRECTION` ledger entries — nothing is destroyed; everything is auditable.
- **Per-participant sanctions** — timeout specific participants from betting, passive earnings, shop purchases, transfers, or receiving rewards. Reason and optional expiry per sanction; revoke any time.
- **Activity channel allowlists with a wrong-channel tax** — restrict `/bet`, `/luckydraw`, points commands (`/award`, `/deduct`, `/transfer`, `/donate`), and shop commands to designated channels. Running them elsewhere costs the offender a configurable currency penalty (capped at their balance — never goes negative) and gets called out publicly in the channel. Empty allowlist = no restriction.

### Changed
- `/luckydraw` minimum duration raised from 10 seconds to 5 minutes — so draws are actually winnable.
- `/luckydraw` prize cap — `prize × winners` must now fit under the caller's role `maxAward`. Admins with no max are still uncapped. The previous "system action" bypass is gone.

## [0.5.2] - 2026-04-29

### Changed
- `/balance` now replies with an embed styled to match `/forbes`: your group's shared points and your personal wallet sit side-by-side, each with your current rank on the matching leaderboard, and your display name and avatar are shown at the top.

## [0.5.1] - 2026-04-29

### Fixed
- React-to-reward editor: layout now fits on a single row, channel and bot user ID persist across consecutive adds (so chaining ✅ then ❌ on the same bot is two clicks), the emoji column is tightened, the "Note" field is renamed to "Label" with a dashboard-only tooltip, and the misleading green-tick placeholder is gone.
- React-to-reward editor: the currency delta field now accepts negative numbers. The previous `type="number"` input was silently rejecting `-` mid-edit and snapping back to a positive value, which blocked any deduction rule from being created.

## [0.5.0] - 2026-04-29

### Added
- React-to-reward rules: admins can configure a channel + bot user + emoji to credit or debit the message author's wallet currency when that bot reacts. Each reaction credits at most once. Both unicode (✅) and custom emoji (paste either the raw `<:name:id>` form or the bare ID) are accepted.
- `/luckydraw` — random-winner currency giveaways with a configurable prize, winner count, and entry window.
- Shop fulfilment can now be handled directly from chat: fulfilment messages carry buttons so handlers don't need to switch to the dashboard for routine cases.

## [0.4.0] - 2026-04-23

### Added
- `/award currencybulk` — award wallet currency to an explicit list of up to 10 members by mention or ID in one shot.

### Changed
- Award, deduct, and buy commands are grouped under parent commands with subcommands. Old flat names no longer appear in the Discord picker:
  - `/awardpoints` → `/award points`
  - `/awardcurrency` → `/award currency`
  - `/awardcurrencybulk` → `/award currencygroup`
  - `/deductgroup` → `/deduct group`
  - `/deductmember` → `/deduct member`
  - `/deductmixed` → `/deduct mixed`
  - `/buyforme` → `/buy personal`
  - `/buyforgroup` → `/buy group`
- `/award currencygroup` keeps the "award currency to every eligible member in the selected groups" behaviour that used to live on `/awardcurrencybulk`.

### Removed
- The placeholder `/awardmixed` command (it only ever returned a "disabled" error). Use `/award points` and `/award currency` together when both balances should change.

## [0.3.0] - 2026-04-22

### Added
- Per-role rigged bet win chance: members with specific Discord roles can be given a different win probability than the guild default, configurable from the dashboard.
- `/inventory` command for browsing the shop items you've bought, with `personal` and `group` variants.
- `/store` split into `personal` and `group` subcommands so each audience gets its own embed.
- Prev/Next pagination on `/ledger`, `/leaderboard`, `/forbes`, `/store`, and `/inventory` for walking further back through history. Pagination buttons on public commands are locked to the person who ran them.

### Changed
- `/ledger page:` integer option removed in favour of the new Prev/Next buttons.

### Fixed
- Betting stats and shop totals no longer show floating-point drift like `-63.29000000000008`; currency arithmetic stays on Prisma's Decimal end-to-end.

## [0.2.0] - 2026-04-19

### Added
- Announcements channel on `GuildConfig` so admins can pick a Discord channel
  for release notes from the dashboard.
- Deploy-time announcement: the bot posts the latest changelog entry to the
  announcements channel once per version bump.
- `/release-announce` Claude Code skill that drafts a new changelog entry
  from git history and bumps the backend package version.
