# Unsubscribe secret — introduce, retire, rotate (OPE-1346)

One-click unsubscribe links in outbound footers are signed with a secret and
verified by the main app. **CAN-SPAM requires a delivered link to keep working
for 30 days after the send**, so a key may only stop being _accepted_ once
every link signed with it is older than that.

Signing and verifying are separate rules (`packages/utils/src/email-unsubscribe.ts`):

|                                         | secrets, in order                                                                        |
| --------------------------------------- | ---------------------------------------------------------------------------------------- |
| **sign** (MCP Worker, footers)          | `UNSUBSCRIBE_SECRET`, else `INTERNAL_API_KEY`. Never `UNSUBSCRIBE_SECRET_PREVIOUS`.      |
| **verify** (main app, `/unsubscribe/*`) | `UNSUBSCRIBE_SECRET`, `INTERNAL_API_KEY` (unless retired), `UNSUBSCRIBE_SECRET_PREVIOUS` |

The two Workers must hold the **same** `UNSUBSCRIBE_SECRET`: the MCP Worker signs,
the main app verifies.

Before any step: run from the repo root with the project's `.env` sourced, and
confirm `npx wrangler whoami` shows **John Tarbox - Account `e6011e48…`**.

## (a) Introduce a dedicated `UNSUBSCRIBE_SECRET`

One value is generated and piped into both Workers. It is never printed.

```bash
set -a; . ./.env; set +a; npx wrangler whoami
openssl rand -hex 32 \
  | tee >(npx wrangler secret put UNSUBSCRIBE_SECRET --name meetmeatthefair-app >&2) \
  | (cd mcp-server && npx wrangler secret put UNSUBSCRIBE_SECRET --name meetmeatthefair-mcp)
```

Effect: new mail is signed with it. Every link already delivered still verifies
through `INTERNAL_API_KEY`. Nothing breaks.

Check: names only, never values.

```bash
npx wrangler secret list --name meetmeatthefair-app | grep -c UNSUBSCRIBE_SECRET
(cd mcp-server && npx wrangler secret list --name meetmeatthefair-mcp | grep -c UNSUBSCRIBE_SECRET)
```

## (b) Wait 30+ days

Mail signed with `INTERNAL_API_KEY` stops being sent at step (a). After 30 days
the newest such link is out of its CAN-SPAM window.

## (c) Retire `INTERNAL_API_KEY` from unsubscribe verification

```bash
echo 1 | npx wrangler secret put UNSUBSCRIBE_RETIRE_INTERNAL_KEY --name meetmeatthefair-app
```

Effect: `/unsubscribe/*` stops accepting links signed with `INTERNAL_API_KEY`, so
that key no longer guards anything a recipient holds and **can be rotated**. The
switch is ignored while `UNSUBSCRIBE_SECRET` is unset, so it can never leave the
system with no signer.

## Rotating `UNSUBSCRIBE_SECRET` itself later

1. Put the **current** value into `UNSUBSCRIBE_SECRET_PREVIOUS` on the main app,
   so links signed with it keep verifying.
2. Set a new `UNSUBSCRIBE_SECRET` on both Workers, using step (a)'s command.
3. After 30+ days, delete `UNSUBSCRIBE_SECRET_PREVIOUS`.

⚠️ Step 1 needs the current value, and Cloudflare will not reveal a secret. There
is no ordering of these keys that keeps old links working without it: the main
app verifies with what it holds. If the value is lost, either rotate only after
30 days with no outbound mail, or accept that links delivered in the last 30
days will read "Invalid unsubscribe link". If you want rotation to stay
possible, store the value from step (a) in a password manager at the time,
for example by piping it to `pass insert -m mmatf/unsubscribe-secret` as a third
`tee` target.

## Newsletter links (OPE-1758)

The newsletter signs with its own key, built from `UNSUBSCRIBE_SECRET` plus a
newsletter-only suffix, so a vendor-footer token can never open as a newsletter
"all lists" token. Without `UNSUBSCRIBE_SECRET` it falls back to
`NEWSLETTER_UNSUBSCRIBE_SECRET`, then `AUTH_SECRET`
(`src/lib/email/newsletter-unsubscribe-token.ts`).

The main app accepts newsletter links signed with any of: the scoped
`UNSUBSCRIBE_SECRET`, the scoped `UNSUBSCRIBE_SECRET_PREVIOUS`,
`NEWSLETTER_UNSUBSCRIBE_SECRET`, `AUTH_SECRET`. Once `UNSUBSCRIBE_SECRET` has been
set for 30+ days, set `UNSUBSCRIBE_RETIRE_AUTH_SECRET=1` on the main app. From then
on `AUTH_SECRET` no longer opens newsletter links, and it can be rotated freely.

## Rotating `AUTH_SECRET` (sessions)

Auth.js v5 reads `AUTH_SECRET_1`, `AUTH_SECRET_2`, `AUTH_SECRET_3` as well as
`AUTH_SECRET`. The newest set value signs new sessions; the others still decrypt
existing ones. So: put the new value into `AUTH_SECRET_1` on the main app. After
the longest session lifetime has passed, move it into `AUTH_SECRET` and delete
`AUTH_SECRET_1`. Do this only after `UNSUBSCRIBE_RETIRE_AUTH_SECRET=1`, or
newsletter links sent before `UNSUBSCRIBE_SECRET` existed stop working.

Newsletter **approve** links (the one-tap "send to everyone" button in a preview
email) are also signed with `AUTH_SECRET` unless `NEWSLETTER_APPROVE_SECRET` is
set. They live 72 hours. The approve page accepts a link signed with any of
`NEWSLETTER_APPROVE_SECRET`, `NEWSLETTER_APPROVE_SECRET_PREVIOUS`, `AUTH_SECRET`,
`AUTH_SECRET_1..3` and `NEXTAUTH_SECRET`, so a link minted before the swap still
opens while the old key sits in `AUTH_SECRET_1`. When you move the new key into
`AUTH_SECRET` and delete `AUTH_SECRET_1`, wait until no preview from the last 72
hours is still unapproved, or set `NEWSLETTER_APPROVE_SECRET` first (72+ hours
ahead) so approve links no longer depend on `AUTH_SECRET` at all.

## Rotating `INTERNAL_API_KEY` (no downtime, old value not needed)

Both Workers send `X-Internal-Key` to each other, and Cloudflare deploys secrets to
each Worker separately. A plain swap therefore leaves a window where one side sends
a key the other refuses. The code avoids that (`packages/utils/src/internal-key.ts`):

- Receivers accept `INTERNAL_API_KEY` **or** `INTERNAL_API_KEY_NEXT`.
- Senders send `INTERNAL_API_KEY_NEXT` only while `INTERNAL_API_KEY_SEND_NEXT=1`.

Steps, each on **both** Workers (`meetmeatthefair-app` and `meetmeatthefair-mcp`),
checking `GET /api/health` and an internal call between steps:

1. Set `INTERNAL_API_KEY_NEXT` = the new value. Both sides now accept old and new.
2. Set `INTERNAL_API_KEY_SEND_NEXT` = `1`. Both sides now send the new value.
3. Set `INTERNAL_API_KEY` = the new value.
4. Delete `INTERNAL_API_KEY_SEND_NEXT`, then `INTERNAL_API_KEY_NEXT`.

To roll back at any step, undo the steps in reverse order.

⚠️ Vendor-footer unsubscribe links fall back to `INTERNAL_API_KEY` while
`UNSUBSCRIBE_SECRET` is unset (see the table at the top). Do step (a) and wait
30 days before rotating `INTERNAL_API_KEY`. Otherwise links already sent stop working.
