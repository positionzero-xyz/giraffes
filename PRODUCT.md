# Giraffe: read this before changing anything a user sees

Any person or coding agent reads this first. It holds whatever tools you build with.

## The bar
- The leader is **Poke**. Every reply, flow and screen is judged side by side with Poke doing the same job. If ours is not as good, it is not done.
- Match every capability the named rivals ship, down to small details, and beat each on something you can count: fewer messages, fewer decisions, fewer things to manage.
- Attraction and earning come before pure usefulness. A reply that feels good and brings people back beats one that is merely correct.

## Done, for anything a user sees
1. It names the number it should move: people who come back the next day or week, trial starts, paid plans, or cash after 30 days. Read them in Stripe and in the server's own records.
2. It has been put side by side with Poke.
3. Beam has seen it, through a proof pack on the pull request or ticket. He reads on a phone, not code:
   - **Look:** each changed screen from a real run on a phone or emulator, next to Poke's screen for the same step; light and dark, Thai and English.
   - **Playbook:** the steps in the Giraffe playbook (handover doc, part "The psychology kit") as a checklist, each present, missing (say why) or changed, with the screenshot that shows it.
   - **Money** (only when plans, prices or checkout change): one pretend customer end to end in Stripe test mode (sign up, trial, pay, cancel), with screenshots of the same customer in Stripe and in the server's records.
   - **Second check:** a model that did not write the change runs the flow and confirms the above. Required for money and privacy.
4. Before real users, "done" means it holds up next to Poke and follows the playbook. After launch it means the weekly numbers: people who come back the next week (server records), trial starts, paid plans and cash after 30 days (Stripe).

## What earns
- Prices: 299 baht is the lowest price anyone sees. Plus is 699 baht for 3 people, then 199 each. A 14-day trial. Prices live in Stripe, never in code.
- Each person's AI runs on the plan they already pay for. Someone with no plan gets help opening a cheap one.
- Testers wait for Beam's word that the app is good enough.
- What brings people back (check-ins, reminders, routines) has no research of its own yet. Start from what Poke does.

## Hard lines
- The law (Thai PDPA and consumer law) and LINE, Telegram and app-store policy are the line. Go up to it, not over.
- No fake timers, no fake user counts, no medical claims.
- Never write that it is fine to skip the app or take a break.
- Messages never name vendors, data sources or AI models beyond the plan the person chose. Saying it uses AI is fine.
- Do not fork Open Instinct or MausBot; copy single modules with their notices. The code is AGPL.

## The psychology kit
Install these skills from their public sources (the handover doc's "The psychology kit" lists each source, licence and the playbook for this app). Which one for which job:
- Daily loop, streaks, reminders: `hooked-ux`, `marketing-psychology`.
- Onboarding and any screen that asks for a yes: `influence-psychology`, `revenue-centric-design`.
- Paywall timing, trial, save offers: `paywall-upgrade-cro`; plan value: `100m-offers`.
- Sharing: `contagious`.
- Any words a user sees: `copywriting`, then `copychief` as a second review.
- Studying the leader: `funnel-teardown` (structure only), `angle-finder` on its reviews.
- Any finished screen: `impeccable` against the leader's screen; motion: `design-motion-principles`.
The hard lines above beat any skill's advice.

## What goes to Beam before it ships
New or changed screens and flows, paywall timing and prices, onboarding, notification and paywall wording, and the order of big work. Ask on the Linear ticket. How it is built is yours.
