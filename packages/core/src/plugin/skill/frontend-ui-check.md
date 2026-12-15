# Frontend UI Check

Use for a rendered UI change, not as a substitute for unit tests. Load the `browser` skill before the first browser call and follow its current tab, snapshot, and tool instructions.

1. Start the app's normal dev server and record the exact URL and expected UI state. If comparing before and after, capture the baseline before editing; never claim a before screenshot from memory.
2. Open the page in the in-app browser with an explicit tab ID. Inspect the accessibility snapshot and take a screenshot at the target viewport. Check hierarchy, spacing, typography, clipping, focus visibility, contrast, loading/empty/error states, and responsive widths relevant to the change.
3. Exercise the changed interaction through snapshot refs: pointer, keyboard, validation, navigation, and persistence where applicable. Refresh the snapshot after a state change; stale refs are not proof that an action succeeded.
4. Inspect console errors and the affected network requests. Open response details when an API call fails; an HTTP error response is not a transport failure. Check screenshots of the final state, at the same viewport as the baseline if comparing.
5. Run the relevant code checks and report the observed interaction, console/network result, and any remaining visual issue. If the browser is disconnected, state that the visual gate was not run; do not describe it as passed.

Do not submit a purchase, publish content, delete user data, or send a message as part of a UI check without explicit authorization.
