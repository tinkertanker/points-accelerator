# Discord Bot Setup

## 1. Create the Discord application

1. Open the Discord Developer Portal.
2. Create a new application called `points accelerator`.
3. Under **Bot**, add a bot user.
4. Enable these privileged intents:
   - Server Members Intent
   - Message Content Intent

## 2. Collect the IDs, bot token, and OAuth secret

You will need:

- `DISCORD_BOT_TOKEN`
- `DISCORD_APPLICATION_ID`
- `DISCORD_CLIENT_SECRET`
- `DISCORD_GUILD_ID`
- `GUILD_ID`

`DISCORD_GUILD_ID` and `GUILD_ID` can both be your class server ID.

## 3. Install the bot into a test server first

Use the OAuth URL generator with:

- Scopes:
  - `bot`
  - `applications.commands`
- Bot permissions:
  - View Channels
  - Send Messages
  - Read Message History
  - Use Slash Commands

## 4. Fill the environment file

In `.env.production` set:

- `DISCORD_BOT_TOKEN`
- `DISCORD_APPLICATION_ID`
- `DISCORD_CLIENT_SECRET`
- `DISCORD_GUILD_ID`
- `GUILD_ID`
- `APP_PUBLIC_URL`
- `APP_DOMAIN`

In the Discord Developer Portal, add this redirect URI under **OAuth2**:

- `${APP_PUBLIC_URL}/api/auth/discord/callback`

If your deployment uses a dedicated OAuth callback override, set and register `DISCORD_OAUTH_REDIRECT_URI` to that same value instead.

## 5. First-run dashboard setup

After deployment:

1. Sign in at `https://points-accelerator.tk.sg` with Discord.
2. Follow the dashboard walkthrough shown in the control room.
3. Create role capability rules for admin and alumni roles, and mark trusted staff roles with `canManageDashboard`.
4. Map each student group role to a group entry.
5. Set the listing and redemption channels, and a command log channel if you want every slash command and its result posted there.
6. Add shop items if you want the shop available on day one.
7. Use the **Fulfilment** tab after test purchases so staff can mark handovers complete.
8. Review `Bet win chance (%)` in the dashboard to set the desired win probability for test users. The default is `50`.

## 6. Test commands

Run these in the test server before production rollout:

- `/award points`
- `/award currency`
- `/award currencygroup`
- `/award currencybulk`
- `/deduct group`
- `/deduct member`
- `/deduct mixed`
- `/leaderboard`
- `/forbes`
- `/balance`
- `/ledger`
- `/transfer`
- `/donate`
- `/bet`
- `/betstats`
- `/luckydraw`
- `/store`
- `/buy group`
- `/approve_purchase`
- `/sell`
