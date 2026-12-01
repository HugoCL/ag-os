# 08: Retire the old Shell styles

**What to build:** Nothing a person can see changes. The stylesheet holds only tokens, the base rules and the `ui/` components, so the next change has one place to go.

**Blocked by:** [04](./04-read-and-write-a-chat-in-precise.md), [05](./05-show-what-the-agent-did.md), [06](./06-show-generated-views-and-drafts.md), [07](./07-restyle-apps-and-sharing.md)

**Status:** done

- [ ] Confirm prerequisites are on `main`. (01 to 05 are on `main`. This branch stacks on 07, pull request #82, which stacks on 06, pull request #77. Both wait for review; this line waits for them to merge.)
- [x] Remove every rule in `theme.css` that no element uses, including the element selectors for `button`, `textarea` and `select`, and the old layout classes. `theme.css` and `legacy.css` are gone. A probe on every captured screen found which old declarations still decided a value; those moved to `agents.css`, a new `signed-out.css` and `ui.css`. The fonts, page colours, box sizing and the default focus ring stay as base rules in a `base` cascade layer at the top of `ui.css`.
- [x] No component sets a colour, radius, shadow or font except through a token. Search the Shell for hex values and `px` radii and remove what is left. `agents.css` had the last `999px` radius and the old `--space`. `stylesheets.test.ts` now fails on a literal colour, radius or font name. Open: three 1px rings in `ui.css` are written as `box-shadow` with a token colour (an invalid field, the selected tab and segment, the chosen preset). They are not elevation shadows, so they stay.
- [x] Update `packages/shell/presets/README.md`, `docs/architecture.md` and the Shell notes in `AGENTS.md` where they describe the theme or the layout. `AGENTS.md` has no note on the theme or the layout, so it is unchanged.
- [x] Unit. Run `pnpm check`. `pnpm check` needs Linux, so CI on the pull request is its evidence. On macOS, lint, typecheck, the Shell build, the Shell tests and `skills:check` pass.
- [x] Live. Capture every screen recorded in 01 to 07 and compare with those captures. Any difference is a regression to fix here. Every capture script from 01 to 07, the scratch harness and a new script for the states they miss ran on the parent build and on this branch, at least twice each. Every screenshot matches a parent run pixel for pixel, except dates, refs and link ids, and seven shots with transitions or animations. Three of those never match; for them, every element's computed style matches the parent apart from values caught mid-animation.
