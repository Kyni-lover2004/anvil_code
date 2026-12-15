## [API](https://opencode.ai/docs/build/api)

Prefer built-in tools (`tools.opencode.*` in `search(...)`). Fall back to `fetch("opencode:///api/...")` only when needed; it uses the server's auth and session directory (`sessionID` is in scope):

```js
const session = await (await fetch(`opencode:///api/session/${sessionID}`)).json()
```

Read `skill://opencode/api.md`, then the specific group doc it links.
