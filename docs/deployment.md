# Deployment

## Environment

Set these in your `.env` file before deploying:

- `DATABASE_URL`
- `APP_PUBLIC_URL`
- `DISCORD_BOT_TOKEN`
- `DISCORD_APPLICATION_ID`
- `DISCORD_CLIENT_SECRET`
- `APP_DOMAIN`
- `DISCORD_OAUTH_REDIRECT_URI` if your OAuth callback does not live at `${APP_PUBLIC_URL}/api/auth/discord/callback`
- `POSTGRES_VOLUME_NAME` if you need to keep using a legacy Docker volume name during a rename cutover
- `POSTGRES_DATA` to keep Postgres data in a host directory such as `./data/postgres` instead of the Docker volume (the production server uses this)

Optional / single-guild legacy:

- `GUILD_ID` — when set, the bot seeds a GuildConfig row for this ID on boot. Safe to leave unset on multi-guild deployments.
- `DISCORD_GUILD_ID` — when set, slash commands are also registered for this guild explicitly. Either way, the bot registers commands per-guild for every guild it is in.

## Multi-guild operation

- The bot supports any number of Discord guilds simultaneously. Each guild has its own `GuildConfig` row, economy, shop, assignments, and submissions; nothing is shared across guilds.
- To add the bot to another server, use the standard Discord application install URL: `https://discord.com/oauth2/authorize?client_id=<APPLICATION_ID>&scope=bot+applications.commands&permissions=0`.
- When the bot joins a new guild, it auto-creates a `GuildConfig` row and registers slash commands for that guild. The new guild becomes selectable in the dashboard as soon as a member of that guild signs in.
- Dashboard sign-in is a two-step flow: log in with Discord, then pick which guild to manage from the picker. The bot only shows guilds where (a) the bot is installed and (b) the signed-in user is a member.

## Local verification

1. `npm install`
2. `npm --workspace apps/backend run prisma:generate`
3. `npm run build`
4. `npm run test`
5. `npm run e2e`

## Docker Compose deploy

1. Draft release notes: run the `/release-announce` Claude skill. It generates a new `CHANGELOG.md` entry from git history since the last version, bumps `apps/backend/package.json`, and leaves both changes for you to review. Commit them before building the image. Skip this step only if the redeploy genuinely has no user-visible changes — the bot will stay silent in that case.
2. Ensure the external `devtksg` Docker network exists.
3. Copy `.env.example` to `.env` and fill in real values.
4. Run `docker compose up -d --build`.
5. Run `docker compose exec backend npx prisma migrate deploy`.
6. In the Discord Developer Portal OAuth2 settings, add `${APP_PUBLIC_URL}/api/auth/discord/callback` as a redirect URI unless you set `DISCORD_OAUTH_REDIRECT_URI` explicitly.
7. Visit the public app URL and sign in with Discord. On first deploy, pick an announcements channel in Settings → Discord channels so the next version bump posts there.

## Database and runtime notes

- The production stack is designed to run against PostgreSQL in Docker and is suitable for a single-host deployment.
- Prisma migrations are the supported way to evolve the schema. After pulling a new release, run `docker compose exec backend npx prisma migrate deploy` before relying on the new code path.
- The backend now adds explicit indexes for ledger history, passive reward dedupe, submissions, audit logs, and common dashboard list views. This improves behaviour once the ledger and submission tables grow.
- Dashboard sessions are currently stored in backend process memory, so signing users out on backend restart is expected.
- Passive message reward cooldowns and role-based award/deduct cooldowns are also stored in backend process memory, so cooldown state resets on backend restart.
- Because sessions and cooldowns are in memory, the current deployment model should be treated as single-instance. Do not scale the backend horizontally unless you first move that state into shared storage such as Redis or Postgres.
- The bundled `postgres` service uses a Docker volume for persistence. That is convenient, but it is not a backup strategy; schedule regular `pg_dump` or volume snapshots if the data matters.
- If you are renaming an existing `economy-rice` deployment in place, either keep `POSTGRES_VOLUME_NAME` pointed at the existing Docker volume for the first rollout or migrate the volume contents before switching names. If you reuse that existing Postgres data directory, keep `DATABASE_URL`, `POSTGRES_DB`, and `POSTGRES_USER` aligned with the legacy database and role until you perform an explicit database/user rename.

## First-run checklist

1. Configure role capability rules.
2. Ensure at least one trusted admin role has `canManageDashboard` enabled, or rely on Discord server admins for fallback access.
3. Create group mappings for the Discord roles that represent teams.
4. Set listing, redemption, log, and announcements channels if you want channel output. The announcements channel receives one embed per backend version bump, read from the matching `## [x.y.z]` entry in `CHANGELOG.md`.
5. Create shop items.
6. Test `/award points`, `/award currency`, `/award currencygroup`, `/award currencybulk`, `/deduct group`, `/deduct member`, `/deduct mixed`, `/kahoot`, `/luckydraw`, `/transfer`, `/donate`, `/store`, `/buy group`, and `/sell` in the class server.
