import { Link } from 'react-router-dom';
import { ArrowLeft, Home, ShieldCheck } from 'lucide-react';

/**
 * Static privacy policy for Arcaid. Public, no auth, no data fetching.
 * Mirrors the AccountSettings.tsx skeleton (own Back/Home nav + max-w-xl main).
 *
 * NOTE: This copy is a plain-language starting point and should be reviewed by
 * the operator (and, where required, legal counsel) before launch. Keep it in
 * sync with what the app actually collects and with AccountDeletionService.
 */
const LAST_UPDATED = 'December 2026';

export default function Privacy() {
  return (
    <div className="min-h-screen bg-deep text-primary">
      <nav className="border-b border-border bg-surface/80 backdrop-blur-sm">
        <div
          className="max-w-xl mx-auto px-4 sm:px-6 py-3 flex items-center justify-between"
          style={{ paddingTop: 'max(0.75rem, env(safe-area-inset-top))' }}
        >
          <button
            onClick={() => window.history.back()}
            className="flex items-center gap-1.5 text-sm text-muted hover:text-neon-cyan transition-colors cursor-pointer bg-transparent border-0 p-0"
          >
            <ArrowLeft size={16} />
            Back
          </button>
          <Link to="/" className="flex items-center gap-1.5 text-sm text-muted hover:text-neon-cyan transition-colors no-underline">
            <Home size={16} />
            Home
          </Link>
        </div>
      </nav>

      <main className="max-w-xl mx-auto px-4 sm:px-6 py-6">
        <h1 className="text-xl font-semibold mb-1 flex items-center gap-2">
          <ShieldCheck size={20} className="text-neon-cyan" />
          Privacy Policy
        </h1>
        <p className="text-xs text-faint mb-6">Last updated: {LAST_UPDATED}</p>

        <section className="mb-6">
          <p className="text-sm text-muted leading-relaxed">
            Arcaid (arcaid.app) is a community platform for running tournaments and leaderboards for
            virtual pinball and retro arcade gaming. This policy explains, in plain language, what we
            collect, why, and how you can remove it.
          </p>
        </section>

        <section className="mb-6">
          <h2 className="text-sm font-medium mb-1.5">What we collect</h2>
          <ul className="mt-2 space-y-2 text-sm text-muted list-disc pl-5 marker:text-faint">
            <li>
              <strong className="font-medium text-primary">Discord account info</strong> — if you sign in with Discord. We ask Discord
              for the <span className="font-mono text-xs">identify</span> scope only, which gives us your Discord
              user ID, username and avatar <em>hash</em>. We do not store a copy of your avatar image: it loads
              directly from Discord. We do not ask Discord for your email address. If you use
              "Connect Discord", we also ask for permission to add you to the Arcaid server.
            </li>
            <li>
              <strong className="font-medium text-primary">Google account info</strong> — if you sign in with Google. We store your Google
              account ID, your name, a link to your profile picture, and the part of your email address before
              the @. That last part is used only to recognise a game name that is already yours. We do not store
              your full email address. If you link Google and Discord, we store that they are the same person.
            </li>
            <li>
              <strong className="font-medium text-primary">Chosen display name</strong> — an optional
              name you can set so it appears on leaderboards instead of your game handle.
            </li>
            <li>
              <strong className="font-medium text-primary">Linked game names and accounts</strong> — the names you play under, and your
              AtGames account ID if you link one. Your AtGames email and password are used once to sign in to
              AtGames and are not stored.
            </li>
            <li>
              <strong className="font-medium text-primary">Scores and score history</strong> — each score
              you submit, including the game, platform, value, timestamp, and the tournament it counted toward.
            </li>
            <li>
              <strong className="font-medium text-primary">Score-proof photos (optional)</strong> — if you
              attach a photo to a score, that image file is stored on our server and shown alongside the score.
            </li>
            <li>
              <strong className="font-medium text-primary">Cabinets and PCs you pair (Arcaid Witness, Castcade)</strong> — the
              device's ID and name, when it was last seen, and what it reports: the tables played, when each game
              started and ended, the scores, the table and settings used to check a score, and who was
              playing on a shared device. If you send us a device's log file, we keep it for 7 days, or 30 days if
              you shared it with Arcaid support.
            </li>
            <li>
              <strong className="font-medium text-primary">Preferences and memberships</strong> — your
              notification and scoreboard settings, and which rooms you have joined.
            </li>
            <li>
              <strong className="font-medium text-primary">Browser notifications (optional)</strong> — if you turn them on, the address
              your browser gives us to send them to.
            </li>
            <li>
              <strong className="font-medium text-primary">Community activity</strong> — players you follow,
              any comments, tips and ratings you leave on games, the tables you say you own, votes in room
              polls, and reports you send us.
            </li>
            <li>
              <strong className="font-medium text-primary">Country, state and birth decade (optional)</strong> — only
              if you enter them in Account Settings, and only to rank you on the Global boards for your country, your
              state and your birth decade. We store a decade, never a birth year or a date: if you type a year, your
              browser turns it into a decade and the year is not sent to us. We also store when you last changed
              them, so that they can change only every 30 days.
            </li>
            <li>
              <strong className="font-medium text-primary">Technical information</strong> — to keep you
              signed in, we store login tokens in your browser's localStorage (we do not use tracking
              cookies). Our server logs record errors and activity for a short time. We also store a random device identifier (<span className="font-mono text-xs">arcaid_anon_id</span>)
              in localStorage. When administrators take certain actions, we record the IP address involved
              in an audit log for security.
            </li>
          </ul>
        </section>

        <section className="mb-6">
          <h2 className="text-sm font-medium mb-1.5">How we use it</h2>
          <ul className="mt-2 space-y-1 text-sm text-muted list-disc pl-5 marker:text-faint">
            <li>Run tournaments and keep leaderboards and rankings accurate.</li>
            <li>Credit each score to the right player.</li>
            <li>Show your name and avatar to other players, which is how leaderboards work.</li>
            <li>Send the Discord and browser notifications you have turned on, and answers to things you asked us.</li>
            <li>Detect and prevent cheating and abuse, and keep the service secure.</li>
          </ul>
        </section>

        <div className="mb-6 rounded border border-border bg-surface/50 px-4 py-3">
          <h2 className="text-sm font-medium mb-1.5">If you don't log in (guests)</h2>
          <p className="text-sm text-muted leading-relaxed">
            You can look around Arcaid without logging in. We then store no identity for you: all that remains is
            the random device id in your browser's localStorage, and clearing your browser storage removes it.
            Posting a score, comment or rating needs a login. Some scores posted before logins were required still
            stand under the name that was typed.
          </p>
        </div>

        <section className="mb-6">
          <h2 className="text-sm font-medium mb-1.5">Who we share it with</h2>
          <p className="text-sm text-muted leading-relaxed">
            We do not sell your data or run advertising trackers. We share only what's needed with the
            services that make Arcaid work:
          </p>
          <ul className="mt-2 space-y-1 text-sm text-muted list-disc pl-5 marker:text-faint">
            <li><strong className="font-medium text-primary">Discord</strong>, to sign you in, send notifications and post results in a room's server.</li>
            <li><strong className="font-medium text-primary">Google</strong>, to sign you in if you choose it. Our pages also load their fonts from Google.</li>
            <li><strong className="font-medium text-primary">AtGames</strong>, to link your account or join an AtGames tournament, when you ask for it.</li>
            <li><strong className="font-medium text-primary">iScored</strong>, to sync names and scores in rooms that use it.</li>
            <li><strong className="font-medium text-primary">Cloudflare and our hosting provider</strong>, which carry the site's traffic and run its server.</li>
          </ul>
          <p className="mt-3 text-sm text-muted leading-relaxed">
            Your display name, avatar, scores and community activity are visible to other players by design. The
            administrators of a room can also see what happened in it, such as when you played a game there.
          </p>
          <p className="mt-3 text-sm text-muted leading-relaxed">
            Your <strong className="font-medium text-primary">country, state and birth decade</strong> are shown to
            nobody unless you switch on the board for each one. While a switch is on, anyone can open that board,
            logged in or not, and see your name on it, so they learn that one fact about you (a state also tells
            them the country). The youngest players share one board, so nobody can see which of those decades they
            chose. These facts are never shown beside your name anywhere else. Switching a board off takes you off
            it at once.
          </p>
        </section>

        <section className="mb-6">
          <h2 className="text-sm font-medium mb-1.5">Retention and deleting your account</h2>
          <p className="text-sm text-muted leading-relaxed">
            We keep your personal data while your account is active. You can remove it at any time from{' '}
            <strong className="font-medium text-primary">Account Settings → Delete Account</strong>, or by
            asking the site operator to delete it for you (see Contact).
          </p>
          <div className="mt-3 rounded border border-border bg-surface/50 px-4 py-3">
            <p className="text-sm text-muted leading-relaxed">
              <strong className="font-medium text-primary">What deletion does.</strong> We remove your
              personal data: your profile, avatar, display name, linked names, country, state and birth decade,
              preferences, logins, browser notification address, room memberships, comments, tips, ratings, the
              tables you own, who you follow and who follows you, score-proof photos, attempts and game starts,
              queued picks, votes in polls that are still open, paired devices and any log files. A device you
              shared stays paired for the other players on it. Your{' '}
              <strong className="font-medium text-primary">scores stay on the leaderboards under the game
              handle you used</strong>, but the link to your account is
              removed. This keeps old leaderboards and rankings intact. If that name is your real name, contact
              us before you delete.
            </p>
          </div>
          <p className="mt-3 text-sm text-muted leading-relaxed">
            A few records are kept after deletion, and we list them here so you know they exist: security logs of
            account deletions and administrator actions (these hold an account ID and an IP address); bans, and the
            link between your Google and Discord logins, so that a ban cannot be avoided by starting again; a
            marker holding your account ID for each automatic score that was deleted, so it does not come back; and
            the words of reports you sent, without your name.
            Two more are kept for a short time and do not name you: for up to two days, a scrambled code
            that stops logins from before the deletion, and for up to nine days, the times a player who is
            gone was playing on a shared cabinet, so their late scores are not given to someone else.
          </p>
          <p className="mt-3 text-sm text-muted leading-relaxed">
            Backups are copies of the whole site, so older ones still hold what you deleted until newer ones
            replace them. We use them only to repair the site.
          </p>
        </section>

        <section className="mb-6">
          <h2 className="text-sm font-medium mb-1.5">Your choices</h2>
          <p className="text-sm text-muted leading-relaxed">
            From Account Settings you can set or clear your display name, manage your notification
            preferences, set, hide or clear your country, state and birth decade, and delete your account. Logging out clears your login tokens from your browser.
          </p>
        </section>

        <section className="mb-6">
          <h2 className="text-sm font-medium mb-1.5">Changes to this policy</h2>
          <p className="text-sm text-muted leading-relaxed">
            We may update this policy from time to time. Material changes will be reflected here with a
            new "last updated" date.
          </p>
        </section>

        <section className="mb-2">
          <h2 className="text-sm font-medium mb-1.5">Contact</h2>
          <p className="text-sm text-muted leading-relaxed">
            Questions about your data or this policy? Reach the administrators of your room, or the site
            operator, through the community's Discord.
          </p>
        </section>

        <div className="mt-8 pt-6 border-t border-border flex items-center justify-between text-sm">
          <Link to="/terms" className="text-neon-cyan hover:underline no-underline">
            Terms of Service →
          </Link>
          <Link to="/" className="text-muted hover:text-neon-cyan no-underline">
            Home
          </Link>
        </div>
      </main>
    </div>
  );
}
