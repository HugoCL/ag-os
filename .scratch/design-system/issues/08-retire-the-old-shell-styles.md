# 08: Retire the old Shell styles

**What to build:** Nothing a person can see changes. The stylesheet holds only tokens, the base rules and the `ui/` components, so the next change has one place to go.

**Blocked by:** [04](./04-read-and-write-a-chat-in-precise.md), [05](./05-show-what-the-agent-did.md), [06](./06-show-generated-views-and-drafts.md), [07](./07-restyle-apps-and-sharing.md)

**Status:** ready-for-agent

- [ ] Confirm prerequisites are on `main`.
- [ ] Remove every rule in `theme.css` that no element uses, including the element selectors for `button`, `textarea` and `select`, and the old layout classes.
- [ ] No component sets a colour, radius, shadow or font except through a token. Search the Shell for hex values and `px` radii and remove what is left.
- [ ] Update `packages/shell/presets/README.md`, `docs/architecture.md` and the Shell notes in `AGENTS.md` where they describe the theme or the layout.
- [ ] Unit. Run `pnpm check`.
- [ ] Live. Capture every screen recorded in 01 to 07 and compare with those captures. Any difference is a regression to fix here.
