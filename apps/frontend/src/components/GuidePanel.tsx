import { useRef } from "react";

const SECTIONS = [
  { id: "quick-start", label: "Quick start" },
  { id: "economy", label: "How the economy works" },
  { id: "commands", label: "Command reference" },
  { id: "dashboard", label: "Dashboard & roles" },
  { id: "shop", label: "Store & purchases" },
  { id: "assignments", label: "Assignments & submissions" },
  { id: "faq", label: "FAQ" },
] as const;

function scrollToSection(id: string, containerRef: React.RefObject<HTMLDivElement | null>) {
  const container = containerRef.current;
  if (!container) return;

  const details = container.querySelector<HTMLDetailsElement>(`#guide-${id}`);
  if (!details) return;

  details.open = true;
  details.scrollIntoView({ behavior: "smooth", block: "start" });
}

export default function GuidePanel() {
  const contentRef = useRef<HTMLDivElement>(null);

  return (
    <div className="panel-stack">
      <div className="guide-layout">
        <nav className="guide-nav" aria-label="Guide sections">
          <ul>
            {SECTIONS.map((s) => (
              <li key={s.id}>
                <button
                  type="button"
                  className="guide-nav__link"
                  onClick={() => scrollToSection(s.id, contentRef)}
                >
                  {s.label}
                </button>
              </li>
            ))}
          </ul>
        </nav>

        <div className="guide-content" ref={contentRef}>
          {/* A — Quick Start Checklist */}
          <details id="guide-quick-start" className="guide-section" open>
            <summary>Quick start checklist</summary>
            <div className="guide-prose">
              <ol className="walkthrough">
                <li>
                  <h3>Give staff roles their powers</h3>
                  <p>
                    In <strong>Settings → Economy shape</strong>, choose which Discord roles count as mentors. In the{" "}
                    <strong>Capability matrix</strong>, add your admin and economy roles, then turn on the powers each
                    role should have. Leave <strong>max award</strong> blank for no cap, or set a number to impose a hard
                    limit per command.
                  </p>
                </li>
                <li>
                  <h3>Map every student team to a Discord role</h3>
                  <p>
                    In <strong>Settings → Capability matrix</strong>, turn on both <strong>Group role</strong> and{" "}
                    <strong>Receivable</strong> for each student role that should act as a group. Then use{" "}
                    <strong>Groups → Aliases</strong> to add shorthand names. Students can only use <code>/balance</code>{" "}
                    when their Discord roles resolve to exactly one active group, and their wallet is created
                    automatically the first time they interact with the bot.
                  </p>
                </li>
                <li>
                  <h3>Name the economy once</h3>
                  <p>
                    In <strong>Settings → Economy shape</strong>, set the labels for your points and currency, choose the
                    donation conversion rate, and configure any passive earning rules you want before class starts.
                  </p>
                </li>
                <li>
                  <h3>Smoke-test the class commands in Discord</h3>
                  <p>
                    Staff should test award and deduct flows with a reason. Students should test their own balance, the
                    shared leaderboard, wallet-to-wallet transfers, group-point donations, and the paged points ledger
                    feed.
                  </p>
                </li>
              </ol>
              <p className="walkthrough-commands">
                <code>/award points targets:@gryffindor amount:5 reason:&quot;helped another group&quot;</code>
                <code>/award currency member:@harry amount:3</code>
                <code>/award currencybulk members:@harry,@ron,@hermione amount:3</code>
                <code>/deduct group targets:@gryffindor points:2 reason:&quot;late submission&quot;</code>
                <code>/balance</code>
                <code>/transfer member:@harry amount:3</code>
                <code>/donate amount:2</code>
                <code>/buy group item_id:pizza quantity:2</code>
                <code>/luckydraw duration:5m prize:50</code>
                <code>/leaderboard</code>
                <code>/forbes</code>
                <code>/ledger</code>
              </p>
            </div>
          </details>

          {/* B — How the Economy Works */}
          <details id="guide-economy" className="guide-section">
            <summary>How the economy works</summary>
            <div className="guide-prose">
              <h3>Two-tier currency</h3>
              <p>
                The economy has two layers. <strong>Group points</strong> are a shared pool belonging to the whole team —
                they drive the leaderboard and are spent on group store purchases.{" "}
                <strong>Personal wallet currency</strong> belongs to individual students and is used for transfers
                between students, betting, and donations to the group pool.
              </p>

              <h3>Earning passively</h3>
              <p>
                When passive earning is enabled, the bot awards both group points and personal currency for qualifying
                chat messages. A message qualifies if it meets the minimum character count, is sent in an allowed channel,
                and enough time has passed since that student&rsquo;s last reward (the cooldown). Configure all of these
                in <strong>Settings → Passive rewards</strong>.
              </p>

              <h3>Earning actively</h3>
              <p>
                Staff use <code>/award points</code> and <code>/deduct group</code> to adjust group points,
                {" "}<code>/award currency</code> and <code>/deduct member</code> for a single wallet,
                {" "}<code>/award currencygroup</code> to hit every eligible member in a group,
                {" "}<code>/award currencybulk</code> to list up to 10 members explicitly, and{" "}
                <code>/deduct mixed</code> when both balances should change together.
                Approved assignment submissions also award both points and currency automatically.
              </p>

              <h3>Lucky-draw giveaways</h3>
              <p>
                <code>/luckydraw duration:&lt;e.g. 5m&gt; prize:&lt;int&gt;</code> posts a giveaway in the channel.
                Members click <strong>🎲 Enter</strong> to take part, and <strong>👀 Who&rsquo;s in?</strong> to
                see the entrant list. When the timer ends the bot picks winners at random, edits the announcement,
                and tags the winners. Pass <code>winners:3</code> to pick more than one; each winner gets the full
                prize amount, added to their personal wallet (visible via <code>/balance</code> and{" "}
                <code>/forbes</code>).
              </p>

              <h3>The donation bridge</h3>
              <p>
                Students can convert personal currency into group points using <code>/donate</code>. The conversion rate
                is set in <strong>Settings → Economy shape</strong> (e.g. 1 currency = 10 points). This is a one-way
                conversion — points cannot be turned back into currency. Donations convert in whole units of the cheaper
                side (whole points when 1 currency buys several points, whole currency otherwise); any leftover stays in
                the student&rsquo;s wallet.
              </p>

              <h3>How balances flow</h3>
              <dl className="guide-flow">
                <dt><code>/award points targets:@team amount:5</code></dt>
                <dd>Adds 5 to the team&rsquo;s group points</dd>
                <dt><code>/award currency member:@alice amount:3</code></dt>
                <dd>Adds 3 to Alice&rsquo;s personal wallet</dd>
                <dt><code>/transfer member:@bob amount:2</code></dt>
                <dd>Moves 2 currency from your wallet to Bob&rsquo;s</dd>
                <dt><code>/donate amount:4</code></dt>
                <dd>Converts 4 of your currency into group points (at the configured rate)</dd>
              </dl>
            </div>
          </details>

          {/* C — Command Reference */}
          <details id="guide-commands" className="guide-section">
            <summary>Command reference</summary>
            <div className="guide-prose">
              <div className="matrix-scroll">
                <table className="matrix-table guide-command-table">
                  <thead>
                    <tr>
                      <th>Command</th>
                      <th>Who</th>
                      <th>Parameters</th>
                      <th>Description</th>
                    </tr>
                  </thead>
                  <tbody>
                    <tr>
                      <td colSpan={4} className="guide-group-heading">Staff commands</td>
                    </tr>
                    <tr>
                      <td><code>/award points</code></td>
                      <td>Staff</td>
                      <td><code>targets</code> + <code>amount</code>, optional <code>reason</code></td>
                      <td>Award group points to the target groups</td>
                    </tr>
                    <tr>
                      <td><code>/award currency</code></td>
                      <td>Staff</td>
                      <td><code>member</code> + <code>amount</code>, optional <code>reason</code></td>
                      <td>Award wallet currency to one member</td>
                    </tr>
                    <tr>
                      <td><code>/award currencygroup</code></td>
                      <td>Staff</td>
                      <td><code>targets</code> + <code>amount</code>, optional <code>reason</code></td>
                      <td>Award wallet currency to every eligible member in the selected groups</td>
                    </tr>
                    <tr>
                      <td><code>/award currencybulk</code></td>
                      <td>Staff</td>
                      <td><code>members</code> (up to 10 mentions or IDs) + <code>amount</code>, optional <code>reason</code></td>
                      <td>Award wallet currency to a specific list of members</td>
                    </tr>
                    <tr>
                      <td><code>/deduct group</code>, <code>/deduct member</code>, <code>/deduct mixed</code></td>
                      <td>Staff</td>
                      <td><code>targets</code> + <code>points</code>, or <code>member</code> + <code>currency</code>, with optional <code>reason</code></td>
                      <td>Deduct group points, wallet currency, or both in a single action</td>
                    </tr>
                    <tr>
                      <td><code>/sell</code></td>
                      <td>Staff</td>
                      <td><code>title</code> <code>description</code> <code>quantity</code></td>
                      <td>Create a marketplace listing for peer-to-peer trading</td>
                    </tr>
                    <tr>
                      <td><code>/luckydraw</code></td>
                      <td>Staff</td>
                      <td><code>duration</code> <code>prize</code>, optional <code>winners</code> + <code>description</code></td>
                      <td>Run a giveaway: members click a button to enter; the bot picks winners at random and pays the prize</td>
                    </tr>
                    <tr>
                      <td><code>/submissions</code></td>
                      <td>Staff</td>
                      <td><code>assignment</code></td>
                      <td>View recent submissions for review</td>
                    </tr>
                    <tr>
                      <td><code>/review_submission</code></td>
                      <td>Staff</td>
                      <td><code>submission_id</code> <code>decision</code> <code>note</code></td>
                      <td>Approve, reject, or mark a submission as outstanding</td>
                    </tr>
                    <tr>
                      <td><code>/missing</code></td>
                      <td>Staff</td>
                      <td>&mdash;</td>
                      <td>List participants who haven&rsquo;t submitted for each active assignment</td>
                    </tr>

                    <tr>
                      <td colSpan={4} className="guide-group-heading">Student commands</td>
                    </tr>
                    <tr>
                      <td><code>/balance</code></td>
                      <td>Student</td>
                      <td>&mdash;</td>
                      <td>Show your group points and personal wallet balance</td>
                    </tr>
                    <tr>
                      <td><code>/transfer</code></td>
                      <td>Student</td>
                      <td><code>member</code> <code>amount</code></td>
                      <td>Send wallet currency to another student</td>
                    </tr>
                    <tr>
                      <td><code>/donate</code></td>
                      <td>Student</td>
                      <td><code>amount</code></td>
                      <td>Convert personal currency into group points</td>
                    </tr>
                    <tr>
                      <td><code>/submit</code></td>
                      <td>Student</td>
                      <td><code>assignment</code> <code>note</code> <code>link</code> <code>media</code></td>
                      <td>Submit work for an assignment (a note, a link, an image or video, or any mix)</td>
                    </tr>

                    <tr>
                      <td colSpan={4} className="guide-group-heading">Everyone</td>
                    </tr>
                    <tr>
                      <td><code>/leaderboard</code></td>
                      <td>Everyone</td>
                      <td>&mdash;</td>
                      <td>Rank groups by points, 10 per page with Prev/Next buttons</td>
                    </tr>
                    <tr>
                      <td><code>/forbes</code></td>
                      <td>Everyone</td>
                      <td>&mdash;</td>
                      <td>Rank students by wallet currency, 10 per page with Prev/Next buttons</td>
                    </tr>
                    <tr>
                      <td><code>/ledger</code></td>
                      <td>Everyone</td>
                      <td>&mdash;</td>
                      <td>Browse recent ledger entries with Prev/Next buttons</td>
                    </tr>
                    <tr>
                      <td><code>/store</code></td>
                      <td>Everyone</td>
                      <td>&mdash;</td>
                      <td>Browse all active store items</td>
                    </tr>
                    <tr>
                      <td><code>/buy group</code></td>
                      <td>Everyone</td>
                      <td><code>item_id</code> <code>quantity</code></td>
                      <td>Request a group purchase using group points (needs approval)</td>
                    </tr>
                    <tr>
                      <td><code>/approve_purchase</code></td>
                      <td>Everyone</td>
                      <td><code>purchase_id</code></td>
                      <td>Approve a pending group purchase for your team</td>
                    </tr>
                  </tbody>
                </table>
              </div>
              <p>
                Students can also submit by replying to their own message while mentioning the bot:{" "}
                <code>@bot submit assignment-name</code>. The bot picks up the text and any image or video from the
                original message.
              </p>
            </div>
          </details>

          {/* D — Dashboard & Roles */}
          <details id="guide-dashboard" className="guide-section">
            <summary>Dashboard &amp; roles</summary>
            <div className="guide-prose">
              <h3>Access levels</h3>
              <p>
                The dashboard adapts based on your role. <strong>Admins</strong> (guild owners and roles with the{" "}
                <em>canManageDashboard</em> capability) see every tab. <strong>Mentors</strong> (roles listed in
                Settings → Mentor roles) see Store, Fulfilment, Assignments, Leaderboard, and this Guide.{" "}
                <strong>Members</strong> see only the Leaderboard and this Guide.
              </p>

              <h3>Tab overview</h3>
              <dl className="guide-flow">
                <dt>Overview</dt>
                <dd>At-a-glance counts for groups, participants, assignments, submissions, and store items.</dd>
                <dt>Settings</dt>
                <dd>Economy shape (names, conversion rate, passive rewards), mentor roles, log channels, and the capability matrix.</dd>
                <dt>Groups</dt>
                <dd>Manage aliases for synced group roles that can receive points, and review participants.</dd>
                <dt>Store</dt>
                <dd>Create and manage items students can buy with points or currency.</dd>
                <dt>Assignments</dt>
                <dd>Create prompts with deadlines and rewards. Review student submissions.</dd>
                <dt>Fulfilment</dt>
                <dd>Queue of executed purchases waiting to be handed over; mark each one fulfilled or cancelled.</dd>
                <dt>Activity</dt>
                <dd>Live leaderboard and the full transaction ledger.</dd>
                <dt>Admin tools</dt>
                <dd>Economy reset (reverse, cap, trim, rescale, or set balances) and participant sanctions.</dd>
              </dl>

              <h3>Capability matrix</h3>
              <p>
                Each Discord role can be given fine-grained permissions in <strong>Settings → Capability matrix</strong>:
              </p>
              <dl className="guide-flow">
                <dt>canAward / canDeduct</dt>
                <dd>Allow this role to use the award and deduct slash commands.</dd>
                <dt>maxAward</dt>
                <dd>Cap the amount that can be awarded or deducted in a single command. Leave blank for no limit.</dd>
                <dt>Merchant</dt>
                <dd>Allow creating marketplace listings via <code>/sell</code> and being assigned to fulfil store purchases.</dd>
                <dt>canReceiveAwards</dt>
                <dd>Allow this role&rsquo;s group to be the target of awards. Disable to prevent self-awarding.</dd>
              </dl>
              <p>
                Permissions are combined across all of a user&rsquo;s roles — the most permissive setting wins.
              </p>
            </div>
          </details>

          {/* E — Store & Purchases */}
          <details id="guide-shop" className="guide-section">
            <summary>Store &amp; purchases</summary>
            <div className="guide-prose">
              <h3>Group items</h3>
              <p>
                Store items cost group points. A student initiates the purchase with <code>/buy group</code>, then
                other group members approve it with <code>/approve_purchase</code>. The number of approvals required
                scales with group size. Once the threshold is met, the points are deducted and the request moves into
                the dashboard&rsquo;s <strong>Fulfilment</strong> queue until staff mark it fulfilled.
              </p>

              <h3>Stock management</h3>
              <p>
                Leave stock blank for unlimited supply. Set a number to cap how many times the item can be purchased —
                stock is deducted when a group purchase reaches its approval threshold and its points are charged, and
                returned if the purchase is later cancelled.
              </p>

              <h3>Marketplace listings</h3>
              <p>
                Staff can create peer-to-peer listings with <code>/sell</code>. These are posted to the configured
                listing channel and allow students to trade items outside the standard store.
              </p>
            </div>
          </details>

          {/* F — Assignments & Submissions */}
          <details id="guide-assignments" className="guide-section">
            <summary>Assignments &amp; submissions</summary>
            <div className="guide-prose">
              <h3>Creating assignments</h3>
              <p>
                In the <strong>Assignments</strong> tab, add a title, description, and reward amounts. Rewards are
                split into <strong>base</strong> (always given on approval) and <strong>bonus</strong> (given for
                outstanding work). Set a deadline to automatically reject late submissions, or leave it blank for
                open-ended assignments.
              </p>

              <h3>Submitting work</h3>
              <p>
                Students use <code>/submit assignment-name</code> with an optional <code>note</code>,{" "}
                <code>link</code>, and <code>media</code> attachment. They can also reply to their own Discord message
                while mentioning the bot — the bot picks up the text and attachment from the original message. Images
                and videos up to 25 MB are supported.
              </p>

              <h3>Review workflow</h3>
              <dl className="guide-flow">
                <dt>Pending</dt>
                <dd>Newly submitted, awaiting staff review.</dd>
                <dt>Approved</dt>
                <dd>Base rewards (points + currency) are automatically credited to the student and their group.</dd>
                <dt>Outstanding</dt>
                <dd>Exceptional work — bonus rewards are credited on top of the base amount.</dd>
                <dt>Rejected</dt>
                <dd>
                  No rewards. Rejecting from the Discord submission feed deletes the submission, so the student can
                  submit again while the assignment is active. Rejecting from the dashboard or with{" "}
                  <code>/review_submission</code> keeps it as Rejected, which blocks a new submission for that
                  assignment.
                </dd>
              </dl>
              <p>
                Use <code>/missing</code> to see which participants haven&rsquo;t submitted for each active assignment.
              </p>
            </div>
          </details>

          {/* G — FAQ */}
          <details id="guide-faq" className="guide-section">
            <summary>Frequently asked questions</summary>
            <div className="guide-prose">
              <h3>How do students join the economy?</h3>
              <p>
                Students need exactly one Discord role that maps to an active group. Their wallet is created
                automatically the first time they interact with the bot (e.g. <code>/balance</code>).
              </p>

              <h3>What if a student has multiple group roles?</h3>
              <p>
                The bot requires a one-to-one mapping. If a student has more than one group role, commands like{" "}
                <code>/balance</code> will fail. Remove the extra role so they map to exactly one group.
              </p>

              <h3>What are aliases for?</h3>
              <p>
                Groups can have comma-separated aliases so staff can use shorthand in commands — for
                example, <code>/award points targets:alpha amount:5 reason:&quot;well done&quot;</code> instead of mentioning
                the full Discord role.
              </p>

              <h3>How does the passive-reward cooldown work?</h3>
              <p>
                The cooldown is tracked per student (not per group, so switching groups does not reset it), in the
                bot&rsquo;s memory. After a student earns a
                passive reward, they must wait the configured number of seconds before their next qualifying message
                earns again. The cooldown resets if the bot restarts.
              </p>

              <h3>Can I reset all balances?</h3>
              <p>
                Yes. Admins can use <strong>Admin tools → Economy reset</strong> to set every balance to a value
                (for example zero), or to reverse, cap, trim, or rescale balances. Each reset writes correction entries
                rather than deleting history, and a dry run previews the impact first.
              </p>
            </div>
          </details>
        </div>
      </div>
    </div>
  );
}
