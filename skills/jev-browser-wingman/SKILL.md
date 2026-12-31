---
name: jev-browser-wingman
description: Hand a browsing goal to the wingman via browse_step: ordered steps, pick when it returns a step, resume from progress, reading, tabs and dialogs, and what each status means.
---

# Handing browser work to jev-browser-wingman

jev-browser-wingman runs the in-page part of a browsing goal for you. One `browse_step` call observes the page,
decides each action, acts, and moves through your ordered steps until they are done or a limit is hit. It returns
one compact result instead of a snapshot and a decision per action.

## How to call browse_step

Pass the goal and the ordered remaining steps, with every web address, file path and text in `values`:

    browse_step({ goal: "Finish the order", steps: ["open Shipping", "type the value named zip into ZIP", "go back to the cart", "click Checkout"], values: { zip: "..." } })

Keep secrets out of `goal` and `steps`. Bindings are typed locally and never sent to the decision service, and a value bound in one call stays redacted in every later call until the server restarts.
Name a binding in the step that types it; a missing binding is reported by name.

## When it returns a step to you

A `step_review` result names the part of your step the wingman was working on when it handed back (a sub-part of a
compound step, so not always your exact text), up to three candidate elements with their `role` and `name`, and why
it did not act. `progress.step_index` tells you which of your own steps it was in, and `page` holds the part of the page around it. Call `wingman_read` if you need more. Then call again with the same
goal, steps and values plus `pick`:

    pick: { role: "textbox", name: "ZIP", action: "fill", value: "zip" }

Add `nth` when several elements share the role and name. The wingman acts on exactly that element, then continues.

## Reading

You say what to read; wingman never guesses it.

- Act, then read: add `read: true`, or `read: "total price"` for the matching parts, to the same `browse_step` call. The
  finished result carries the page in `page`. One call instead of two.
- Only read: `wingman_read`, with `find` for the matching parts of a long page, or `offset` to continue from `next_offset`.
- One yes/no question: `wingman_check` answers it as a probability and returns no page text.

Reading is local. `wingman_check` and `browse_step` send page text to the decision service; `wingman_read` does not.

## Tabs, dialogs, screenshots, dragging

`wingman_page` does these. Start there when no page is open: `{ action: "open", url: "https://..." }`. The tab you open or
select stays yours: later calls work in it even when another session brings its own tab to the front, and they follow a
new tab your page opens. Other actions: `tabs`, `select`, `close`, `screenshot`, `dialog`, `drag`, `click_at`, `console`.

`open` gives your tab its own window. A tab marked `in_use` belongs to another conversation, so open your own instead.
The browser's owner may add a plugin with `takenTabs` and `turn`, which mark those tabs and make acting calls wait
their turn on a site. A call that is refused ends `blocked` with `lock-held`, and `note` says why.

A call that ends `blocked` with reason `dialog-open` carries the dialog's text in `page`. Answer it with `dialog` and
`accept` true or false, then call `browse_step` again.

## What stays with you

You plan the goal and steps and supply every value. Sign-in and two-factor steps need the user. Right-clicks,
modifier-held clicks and keys outside the wingman's set have no wingman path.

## Handoff mode

You need no other browser tool. If one is registered through `with-browser`, `forced` mode, the default, withholds its
page actions and navigation, so those go through `browse_step`.
In `optional` mode both paths stay open, and a result's note may tell you to do a step with your own browser tools.

## What each status means

| Status | Meaning | What to do |
| --- | --- | --- |
| done | Every step is done | Report the result; do not re-verify with raw tools |
| fallback | Returned early: a step it could not decide (`step_review`), a budget limit, an action this setup cannot do, or no browser or key | With `step_review`, re-call with `pick`; otherwise follow the note, or re-call with the same arguments to resume from `progress` |
| blocked | Captcha, open dialog or covering overlay | Clear it (answer a dialog with `wingman_page`, or `pick` the overlay's dismiss button), then call again |
| ambiguous | An element or value was unclear | Re-call with `pick`, a more specific step, the missing value, or `url_match` |
| login | A sign-in wall | Ask the user to sign in, then call again |
| error | Tool or decision fault; `invalid-input` names the argument to fix | Fix what the note names, or retry once |
| needs_confirmation | An irreversible action is pending (only when the optional gate is on) | Ask the user, then re-call with the same arguments and the confirm_token |

A `post-action` note can appear on a `fallback` or `error` result: it means
the step's action already ran. Do not repeat it or reload; call again with
only the steps after that one.

## wingman_do

In `optional` mode one more tool is listed. `wingman_do` runs one bounded goal on the open page and never navigates.
