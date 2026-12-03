# Giraffe: read this before changing anything a user sees

Any person or coding agent reads this first, whatever tools you build with. The psychology playbook, step by step, is in the handover doc.

## The bar
- The leader is **Poke**. Every reply, flow and screen is judged side by side with Poke doing the same job. If ours is not as good, it is not done.
- Match every capability the named rivals ship, and beat each on something you can count: fewer messages, fewer decisions, fewer things to manage.
- Attraction and earning come before pure usefulness: a reply that feels good and brings people back beats one that is merely correct.

## Done, for anything a user sees
1. It names the number it should move (people who come back next week, trial starts, paid plans, cash after 30 days), read in Stripe or the server's own records.
2. **Look:** a model that runs the real app judges it: each changed screen or chat from a real run, next to Poke's; light and dark, Thai and English. It uses the repo's own runner, `.claude/skills/giraffes-verify` (the dev chat page, driven like a person texting), and the impeccable skill from the handover doc's kit. UI and UX are yours to decide; Beam says you get this better than he does.
3. Beam has seen a proof pack on the pull request or ticket, for his own calls (below). He reads on a phone, not code:
   - **Playbook:** the playbook steps as a checklist: present, missing (say why) or changed.
   - **Money** (only when plans, prices or checkout change): one test customer end to end in Stripe test mode, with screenshots in Stripe and the server's records.
   - **Second check:** a model that did not write the change runs the flow. Required for money and privacy.
4. Before launch, done means it holds up next to Poke and follows the playbook. After launch, it means the weekly numbers move.

## What earns
- 299 baht is the lowest price anyone sees. Plus is 699 baht for 3 people, then 199 each. A 14-day trial. Prices live in Stripe, never in code.
- Each person's AI runs on the plan they already pay for.

## Hard lines
- Thai PDPA, Thai consumer law, and LINE, Telegram and app-store policy are the line. Go up to it, not over.
- No fake timers, no fake user counts, no medical claims.
- Never write that it is fine to skip the app or take a break.
- Messages never name vendors, data sources or AI models beyond the plan the person chose. Saying it uses AI is fine.
- Do not fork Open Instinct or MausBot; copy single modules with their notices. The code is AGPL.

## Tools
The psychology skills to install, and which to use for which job, are in the handover doc's "The psychology kit". The hard lines beat any skill's advice.

## What goes to Beam before it ships
Prices, paywall offers and timing, the psychology choices (the playbook, onboarding steps, notification wording) and the order of big work. He also holds the aim: the app is built to pull people in, and beautiful UI is a priority. Ask on the Linear ticket. UI/UX and how it is built are yours.

This split is the handover lead's reading of what Beam said on 3 December, not his own words. If it looks wrong, ask him on the ticket.
