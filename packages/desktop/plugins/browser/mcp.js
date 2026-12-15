// The browser's tools on the app's client MCP server (`browser_*`): the agent lists, opens,
// navigates, shows and closes the session's pages, reads a page's accessibility tree with `@eN`
// references, highlights one, runs JavaScript, takes a screenshot and sends raw DevTools
// commands. Each answers for the session whose agent called it.

const mcp = {};

const MAX_TEXT_BYTES = 32 * 1024;
const UNSUPPORTED = "The browser isn't available on this platform yet in Anvil Code";

const ACTIONABLE = new Set([
    "button",
    "link",
    "textbox",
    "searchbox",
    "combobox",
    "listbox",
    "checkbox",
    "radio",
    "option",
    "tab",
    "menuitem",
    "menuitemcheckbox",
    "menuitemradio",
    "switch",
    "slider",
    "spinbutton",
]);

function truncate(s) {
    let bytes = 0;
    let cutIndex = 0;
    let cutBytes = 0;
    let truncated = false;
    let i = 0;
    while (i < s.length) {
        const cp = s.codePointAt(i);
        const step = cp > 0xffff ? 2 : 1;
        const cpBytes = cp <= 0x7f ? 1 : cp <= 0x7ff ? 2 : cp <= 0xffff ? 3 : 4;
        if (!truncated) {
            if (bytes + cpBytes <= MAX_TEXT_BYTES) {
                cutIndex = i + step;
                cutBytes = bytes + cpBytes;
            } else {
                truncated = true;
            }
        }
        bytes += cpBytes;
        i += step;
    }
    if (!truncated) {
        return s;
    }
    return `${s.slice(0, cutIndex)}… [truncated ${bytes - cutBytes} bytes]`;
}

const QUOTE_MAP = {
    "\\": "\\\\",
    '"': '\\"',
    "\n": "\\n",
    "\r": "\\r",
    "\t": "\\t",
};

// A name as Rust's `{:?}` quotes it.
function quote(s) {
    const escaped = s.replace(/[\\"\n\r\t]/g, (ch) => QUOTE_MAP[ch]);
    return `"${escaped}"`;
}

function compact(v) {
    if (typeof v === "string") {
        return truncate(v);
    }
    return v;
}

mcp.create = function (ctx, Browser, Layout) {
    // Each page's `@eN` references from its last snapshot, and the next number to hand out.
    const refs = new Map();
    let nextRef = 1;

    function id(tab) {
        const n = Number(tab.Id);
        return Number.isFinite(n) ? n : 0;
    }

    function page(tab) {
        return { tabID: id(tab), url: tab.Url(), title: tab.Title() };
    }

    // The page `args.tabID` names, else the session's: a missing one raises the tool's error.
    function target(args, sid) {
        const wanted = args.tabID;
        const tab = wanted != null ? Browser.Get(String(wanted)) : Browser.Active(sid);
        if (tab == null) {
            throw new Error(wanted != null ? `No browser tab with tabID ${wanted}` : "No open browser tab");
        }
        return tab;
    }

    // Sessions whose agent used these tools: such a session's next turn may well open a page again,
    // so the engine starts as the turn begins when none of its pages is open (every turn would
    // start it for the many that never open one).
    const used = new Set();
    let watchingSessions = false;
    function ensureSessionWatch() {
        if (watchingSessions) {
            return;
        }
        // Listen for `session.execution.started` across all servers instead of `Sessions.Changed`
        // so browser MCP sessions never subscribe to per-delta session sweeps. Re-firing on
        // steer/compaction is harmless because `Browser.Prepare(30)` is idempotent.
        ctx.GetService("Server").OnEvent("session.execution.started", { server: "*" }).Connect((event) => {
            const sid = event && event.data && typeof event.data === "object" ? event.data.sessionID : null;
            if (typeof sid === "string" && used.has(sid) && Browser.Tabs(sid).length === 0) {
                Browser.Prepare(30);
            }
        });
        watchingSessions = true;
    }

    function checkEngine() {
        if (!Browser.Available()) {
            throw new Error(UNSUPPORTED);
        }
        const eng = Browser.Engine();
        if (eng.state === "unsupported") {
            throw new Error(UNSUPPORTED);
        }
        if (eng.state === "failed") {
            throw new Error(eng.message || "Browser engine failed to start");
        }
    }

    async function waitEngine(created) {
        const startedAt = Date.now();
        let startingSince = null;
        while (true) {
            const st = Browser.Engine().state;
            if (st === "downloading" || st === "verifying") {
                startingSince = null;
                if (Date.now() - startedAt >= 300000) {
                    break;
                }
                await task.wait(0.2);
                continue;
            }
            if (st === "starting") {
                const now = Date.now();
                if (startingSince == null) {
                    startingSince = now;
                }
                if (now - startingSince >= 30000 || now - startedAt >= 300000) {
                    break;
                }
                await task.wait(0.05);
                continue;
            }
            break;
        }
        const eng = Browser.Engine();
        if (eng.state === "ready") {
            return;
        }
        if (eng.state === "downloading" || eng.state === "verifying") {
            throw new Error("Browser engine is still downloading; try again in a moment");
        }
        if (created != null) {
            created.Close();
        }
        if (eng.state === "unsupported") {
            throw new Error(UNSUPPORTED);
        }
        if (eng.state === "failed") {
            throw new Error(eng.message || "Browser engine failed to start");
        }
        if (eng.state === "starting") {
            throw new Error("Browser engine is still starting; try again in a moment");
        }
        throw new Error("Browser engine isn't installed yet in Anvil Code");
    }

    // Answer once the page says where it went (it changed address and stopped loading, was refused
    // after `beforeRejected`, or failed), as Desktop's navigate answers after the load; at most 10 s.
    // When `idleGraceTicks` is set (reusing a tab already at the target URL), exit after that
    // grace if loading never flips true (e.g. instant local/mock/same-document navigation).
    async function waitLoad(tab, before, beforeRejected, idleGraceTicks = null) {
        let loaded = tab.Loading();
        for (let i = 0; i < 100; i++) {
            const st = Browser.Engine().state;
            if (st === "failed" || st === "unsupported") {
                break;
            }
            if (tab.Rejected() > beforeRejected || tab.LoadError() != null || ((loaded || tab.Url() !== before) && !tab.Loading())) {
                break;
            }
            if (idleGraceTicks != null && !loaded && i >= idleGraceTicks) {
                break;
            }
            await task.wait(0.1);
            loaded = loaded || tab.Loading();
        }
    }

    function refusalMessage(code) {
        if (code === "browser.address.credentials") {
            return "URLs with a user name or password are not supported. Remove them from the URL.";
        }
        if (code === "browser.address.home") {
            return "Local file previews are disabled when the session folder is your home directory. Open a project folder instead.";
        }
        if (code === "browser.address.broad_workspace") {
            return "Local file previews are disabled because this session's folder is too broad. Open a project folder instead.";
        }
        if (code === "browser.address.workspace") {
            return "Only HTTP, HTTPS, about:blank, and file URLs inside the workspace are supported.";
        }
        if (code === "browser.preview.restricted") {
            return "This preview tried to load files it is not allowed to read.";
        }
        if (code === "browser.preview.unsupported") {
            return "This preview requires an updated browser engine.";
        }
        if (code === "browser.controlled.inherited_permission") {
            return "Controlled browser actions are blocked on this site because it holds a profile permission.";
        }
        if (code === "browser.passkeys.unrestricted") {
            return "This tab's page was stopped: passkeys could not be turned off for it, which a tab the agent drives requires.";
        }
        return "Only HTTP, HTTPS, and about:blank URLs are supported.";
    }

    function normalizeUrl(raw, sid) {
        try {
            return Browser.NormalizeUrl(raw, sid);
        } catch (err) {
            let msg = String(err && err.message !== undefined ? err.message : err).replace(/^runtime error: /, "");
            const firstLine = /^([^\r\n]+)/.exec(msg);
            throw new Error(firstLine ? firstLine[1] : msg);
        }
    }

    const handlers = {};

    function handle(name, call) {
        handlers[name] = call;
    }

    handle("browser_tabs", (_, sid) => {
        const tabs = [];
        for (const tab of Browser.Tabs(sid)) {
            tabs.push({
                tabID: id(tab),
                url: tab.Url(),
                title: tab.Title(),
                loading: tab.Loading(),
                canGoBack: tab.CanGoBack(),
                canGoForward: tab.CanGoForward(),
            });
        }
        const focused = Browser.Active(sid);
        return { open: Layout.RegionOpen(sid), focusedTabID: focused ? id(focused) : null, tabs };
    });

    handle("browser_open", async (args, sid) => {
        checkEngine();
        const normalized = normalizeUrl(typeof args.url === "string" ? args.url : "about:blank", sid);
        if (typeof Browser.OpenOrReuseAgentTabAsync === "function") {
            const opened = await Browser.OpenOrReuseAgentTabAsync({ url: normalized, sessionId: sid, background: true });
            if (opened == null) {
                throw new Error(UNSUPPORTED);
            }
            const { tab, reused, beforeUrl, beforeRejected } = opened;
            if (reused) {
                await waitEngine(null);
                await waitLoad(tab, beforeUrl, beforeRejected, 12);
                if (tab.Rejected() > beforeRejected) {
                    throw new Error(refusalMessage(tab.Refusal() || "browser.address.web"));
                }
                return { tabID: id(tab), url: tab.Url() };
            }
            await waitEngine(tab);
            if (normalized !== "about:blank") {
                await waitLoad(tab, "", 0);
            }
            if (tab.Rejected() > 0) {
                const refused = tab.Refusal() || "browser.address.web";
                tab.Close();
                throw new Error(refusalMessage(refused));
            }
            return { tabID: id(tab), url: tab.Url() };
        }
        const tab = await Browser.OpenAsync({ url: normalized, sessionId: sid, background: true });
        if (tab == null) {
            throw new Error(UNSUPPORTED);
        }
        await waitEngine(tab);
        if (normalized !== "about:blank") {
            await waitLoad(tab, "", 0);
        }
        if (tab.Rejected() > 0) {
            const refused = tab.Refusal() || "browser.address.web";
            tab.Close();
            throw new Error(refusalMessage(refused));
        }
        return { tabID: id(tab), url: tab.Url() };
    });

    handle("browser_navigate", async (args, sid) => {
        const url = typeof args.url === "string" ? args.url : "";
        if (/^\s*$/.test(url)) {
            throw new Error("Missing 'url'");
        }
        checkEngine();
        if (args.tabID != null && Browser.Get(String(args.tabID)) == null) {
            throw new Error(`No browser tab with tabID ${args.tabID}`);
        }
        const normalized = normalizeUrl(url, sid);
        const tab = args.tabID != null ? Browser.Get(String(args.tabID)) : Browser.Active(sid);
        if (tab == null) {
            const opened = await Browser.OpenAsync({ url: normalized, sessionId: sid, background: true });
            if (opened == null) {
                throw new Error(UNSUPPORTED);
            }
            await waitEngine(opened);
            if (normalized !== "about:blank") {
                await waitLoad(opened, "", 0);
            }
            if (opened.Rejected() > 0) {
                const refused = opened.Refusal() || "browser.address.web";
                opened.Close();
                throw new Error(refusalMessage(refused));
            }
            return { tabID: id(opened), url: opened.Url() };
        }
        const before = tab.Url();
        const beforeRejected = tab.Rejected();
        tab.Navigate(normalized);
        tab.Show({ sessionId: sid, background: true });
        await task.wait(0.05);
        await waitEngine(null);
        await waitLoad(tab, before, beforeRejected);
        if (tab.Rejected() > beforeRejected) {
            throw new Error(refusalMessage(tab.Refusal() || "browser.address.web"));
        }
        return { tabID: id(tab), url: tab.Url() };
    });

    handle("browser_focus", (args, sid) => {
        if (args.tabID == null) {
            throw new Error("Missing 'tabID'");
        }
        const tab = Browser.Get(String(args.tabID));
        if (tab == null) {
            throw new Error(`No browser tab with tabID ${args.tabID}`);
        }
        tab.Show({ sessionId: sid, background: true });
        return page(tab);
    });

    handle("browser_close", (args, sid) => {
        const tab = target(args, sid);
        tab.Close();
        return { closedTabID: id(tab) };
    });

    handle("browser_snapshot", async (args, sid) => {
        const tab = target(args, sid);
        const depth = Math.max(1, Math.min(32, typeof args.depth === "number" ? Math.floor(args.depth) : 8));
        const tree = await tab.DevtoolsAsync("Accessibility.getFullAXTree", { depth });
        const mine = new Map();
        refs.set(tab.Id, mine);
        const lines = [];
        const nodes = typeof tree === "object" && tree !== null && Array.isArray(tree.nodes) ? tree.nodes : [];
        const limit = Math.min(nodes.length, 450);
        for (let n = 0; n < limit; n++) {
            const node = nodes[n];
            if (node.ignored !== true) {
                const role = typeof node.role === "object" && node.role !== null && typeof node.role.value === "string" ? node.role.value : "node";
                const name = typeof node.name === "object" && node.name !== null && typeof node.name.value === "string" ? node.name.value.trim() : "";
                const value = typeof node.value === "object" && node.value !== null && node.value.value != null ? String(node.value.value).trim() : "";
                const actionable = ACTIONABLE.has(role);
                let prefix = "";
                if (actionable && typeof node.backendDOMNodeId === "number") {
                    const ref = `@e${nextRef}`;
                    nextRef += 1;
                    mine.set(ref, node.backendDOMNodeId);
                    prefix = `${ref} `;
                }
                if (actionable || name !== "" || value !== "") {
                    let suffix = "";
                    if (value !== "" && value !== name) {
                        suffix += ` value=${quote(value.slice(0, 120))}`;
                    }
                    if (Array.isArray(node.properties)) {
                        for (let p = 0; p < node.properties.length; p++) {
                            const prop = node.properties[p];
                            if (prop && prop.name === "checked" && prop.value && prop.value.value != null) {
                                suffix += ` checked=${String(prop.value.value)}`;
                            } else if (prop && prop.name === "disabled" && prop.value && prop.value.value === true) {
                                suffix += " disabled";
                            }
                        }
                    }
                    lines.push(`${prefix}[${role}] ${quote(name)}${suffix}`);
                }
            }
        }
        const out = page(tab);
        out.snapshot = truncate(lines.join("\n"));
        return out;
    });

    handle("browser_highlight", (args, sid) => {
        const tab = target(args, sid);
        const raw = typeof args.ref === "string" ? args.ref.trim() : "";
        if (raw === "") {
            tab.Highlight(null);
            return { tabID: id(tab) };
        }
        const key = `@${raw.replace(/^@+/, "")}`;
        const tabRefs = refs.get(tab.Id);
        const node = tabRefs ? tabRefs.get(key) : undefined;
        if (node == null) {
            throw new Error(`Unknown ref '${key}' for tab ${id(tab)}; run browser_snapshot first`);
        }
        tab.Highlight(node);
        return { tabID: id(tab), ref: key, backendNodeId: node };
    });

    handle("browser_evaluate", async (args, sid) => {
        if (typeof args.expression !== "string") {
            throw new Error("Missing 'expression'");
        }
        const tab = target(args, sid);
        const answer = await tab.DevtoolsAsync("Runtime.evaluate", { expression: args.expression, returnByValue: true, awaitPromise: true });
        if (typeof answer !== "object" || answer === null) {
            return { tabID: id(tab) };
        }
        const exc = answer.exceptionDetails;
        if (typeof exc === "object" && exc !== null) {
            const detail =
                typeof exc.exception === "object" && exc.exception !== null && typeof exc.exception.description === "string"
                    ? exc.exception.description
                    : typeof exc.text === "string" ? exc.text
                    : "Evaluation failed";
            throw new Error(detail);
        }
        const result = typeof answer.result === "object" && answer.result !== null ? answer.result : {};
        let value;
        if (result.value != null) {
            value = compact(result.value);
        } else if (typeof result.description === "string") {
            value = truncate(result.description);
        } else {
            value = result;
        }
        return { tabID: id(tab), value };
    });

    handle("browser_screenshot", async (args, sid) => {
        const format = args.format === "jpeg" || args.format === "jpg" ? "jpeg" : args.format === "webp" ? "webp" : "png";
        const tab = target(args, sid);
        const shot = await tab.DevtoolsAsync("Page.captureScreenshot", { format });
        const data = typeof shot === "object" && shot !== null && typeof shot.data === "string" ? shot.data : "";
        if (data === "") {
            throw new Error("Screenshot returned no image data");
        }
        const meta = page(tab);
        return {
            text: `{"tabID":${id(tab)},"url":${quote(meta.url)},"title":${quote(meta.title)},"format":"${format}"}`,
            image: data,
            mimeType: `image/${format}`,
        };
    });

    handle("browser_files", (args, sid) => {
        const tab = target(args, sid);
        return { tabID: id(tab), files: tab.Files() };
    });

    handle("browser_file", async (args, sid) => {
        const tab = target(args, sid);
        const file = await tab.ReadFileAsync(String(args.fileID));
        if (file.text != null) {
            return { text: truncate(file.text) };
        }
        return { name: file.name, mime: file.mime, bytes: file.bytes, base64: file.base64 };
    });

    handle("browser_cdp", async (args, sid) => {
        const method = typeof args.method === "string" ? args.method : "";
        if (/^\s*$/.test(method)) {
            throw new Error("Missing 'method'");
        }
        const tab = target(args, sid);
        if (!Browser.Engine().policy) {
            throw new Error("browser_cdp requires an updated browser engine that enforces URL policy.");
        }
        const params = typeof args.params === "object" && args.params !== null ? args.params : {};
        const sessionId = typeof args.sessionId === "string" ? args.sessionId : undefined;
        const result = await tab.DevtoolsAsync(method, params, sessionId);
        // An answer that is one long `data` string is an image (a screenshot through CDP).
        if (typeof result === "object" && result !== null && typeof result.data === "string" && result.data.length > 256) {
            const keys = Object.keys(result);
            if (keys.length === 1 && keys[0] === "data") {
                const meta = page(tab);
                return {
                    text: `{"tabID":${id(tab)},"url":${quote(meta.url)},"title":${quote(meta.title)}}`,
                    image: result.data,
                    mimeType: "image/png",
                };
            }
        }
        return { tabID: id(tab), result: compact(result) };
    });

    function requirePolicy() {
        if (!Browser.Engine().policy) {
            throw new Error("This browser tool requires an updated browser engine that enforces URL policy.");
        }
    }

    function refNode(tab, rawRef) {
        const key = `@${String(rawRef).trim().replace(/^@+/, "")}`;
        const tabRefs = refs.get(tab.Id);
        const node = tabRefs ? tabRefs.get(key) : undefined;
        if (node == null) {
            throw new Error(`Unknown ref '${key}' for tab ${id(tab)}; run browser_snapshot first`);
        }
        return node;
    }

    async function quadCenter(tab, backendNodeId) {
        try {
            await tab.DevtoolsAsync("DOM.scrollIntoViewIfNeeded", { backendNodeId });
        } catch (_err) {
            // Continue even if already visible or detached check catches below
        }
        const quadsRes = await tab.DevtoolsAsync("DOM.getContentQuads", { backendNodeId });
        if (quadsRes && Array.isArray(quadsRes.quads) && quadsRes.quads.length > 0) {
            const q = quadsRes.quads[0];
            if (Array.isArray(q) && q.length >= 8) {
                return {
                    x: Math.round((q[0] + q[2] + q[4] + q[6]) / 4),
                    y: Math.round((q[1] + q[3] + q[5] + q[7]) / 4),
                    backendNodeId,
                };
            }
        }
        const boxRes = await tab.DevtoolsAsync("DOM.getBoxModel", { backendNodeId });
        if (boxRes && boxRes.model && Array.isArray(boxRes.model.content) && boxRes.model.content.length >= 8) {
            const c = boxRes.model.content;
            return {
                x: Math.round((c[0] + c[2] + c[4] + c[6]) / 4),
                y: Math.round((c[1] + c[3] + c[5] + c[7]) / 4),
                backendNodeId,
            };
        }
        return { x: null, y: null, backendNodeId };
    }

    async function selectorCenter(tab, selector) {
        const expr = `(() => { const el = document.querySelector(${JSON.stringify(String(selector))}); if (!el) return null; el.scrollIntoView({ block: "center", inline: "center" }); const r = el.getBoundingClientRect(); return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2), w: r.width, h: r.height }; })()`;
        const res = await tab.DevtoolsAsync("Runtime.evaluate", { expression: expr, returnByValue: true });
        const v = res && res.result ? res.result.value : null;
        if (!v || typeof v.x !== "number" || typeof v.y !== "number") {
            throw new Error(`No visible element matching selector ${JSON.stringify(selector)}`);
        }
        return { x: v.x, y: v.y, backendNodeId: null };
    }

    async function clickCoords(tab, x, y, button, doubleClick) {
        await tab.DevtoolsAsync("Input.dispatchMouseEvent", { type: "mouseMoved", x, y });
        const count = doubleClick ? 2 : 1;
        for (let c = 1; c <= count; c++) {
            await tab.DevtoolsAsync("Input.dispatchMouseEvent", { type: "mousePressed", x, y, button, clickCount: c, buttons: button === "right" ? 2 : 1 });
            await tab.DevtoolsAsync("Input.dispatchMouseEvent", { type: "mouseReleased", x, y, button, clickCount: c, buttons: 0 });
        }
    }

    const KEY_MAP = {
        enter: { key: "Enter", code: "Enter", vk: 13, text: "\r" },
        return: { key: "Enter", code: "Enter", vk: 13, text: "\r" },
        tab: { key: "Tab", code: "Tab", vk: 9, text: "\t" },
        escape: { key: "Escape", code: "Escape", vk: 27, text: "" },
        esc: { key: "Escape", code: "Escape", vk: 27, text: "" },
        backspace: { key: "Backspace", code: "Backspace", vk: 8, text: "" },
        delete: { key: "Delete", code: "Delete", vk: 46, text: "" },
        space: { key: " ", code: "Space", vk: 32, text: " " },
        arrowup: { key: "ArrowUp", code: "ArrowUp", vk: 38, text: "" },
        up: { key: "ArrowUp", code: "ArrowUp", vk: 38, text: "" },
        arrowdown: { key: "ArrowDown", code: "ArrowDown", vk: 40, text: "" },
        down: { key: "ArrowDown", code: "ArrowDown", vk: 40, text: "" },
        arrowleft: { key: "ArrowLeft", code: "ArrowLeft", vk: 37, text: "" },
        left: { key: "ArrowLeft", code: "ArrowLeft", vk: 37, text: "" },
        arrowright: { key: "ArrowRight", code: "ArrowRight", vk: 39, text: "" },
        right: { key: "ArrowRight", code: "ArrowRight", vk: 39, text: "" },
        home: { key: "Home", code: "Home", vk: 36, text: "" },
        end: { key: "End", code: "End", vk: 35, text: "" },
        pageup: { key: "PageUp", code: "PageUp", vk: 33, text: "" },
        pagedown: { key: "PageDown", code: "PageDown", vk: 34, text: "" },
    };

    async function pressNamedKey(tab, rawKey, modifiers) {
        const low = String(rawKey).trim().toLowerCase();
        const spec = KEY_MAP[low] || {
            key: String(rawKey),
            code: rawKey.length === 1 && /[a-z]/i.test(rawKey) ? `Key${rawKey.toUpperCase()}` : String(rawKey),
            vk: rawKey.length === 1 ? rawKey.toUpperCase().charCodeAt(0) : 0,
            text: rawKey.length === 1 ? rawKey : "",
        };
        const mods = typeof modifiers === "number" ? modifiers : 0;
        const base = { key: spec.key, code: spec.code, windowsVirtualKeyCode: spec.vk, nativeVirtualKeyCode: spec.vk, modifiers: mods };
        await tab.DevtoolsAsync("Input.dispatchKeyEvent", Object.assign({ type: spec.text ? "keyDown" : "rawKeyDown" }, base, spec.text ? { text: spec.text, unmodifiedText: spec.text } : {}));
        await tab.DevtoolsAsync("Input.dispatchKeyEvent", Object.assign({ type: "keyUp" }, base));
    }

    handle("browser_click", async (args, sid) => {
        requirePolicy();
        const tab = target(args, sid);
        const button = args.button === "right" ? "right" : "left";
        const dbl = args.doubleClick === true;
        let pt;
        if (typeof args.ref === "string" && args.ref.trim() !== "") {
            const nodeId = refNode(tab, args.ref);
            pt = await quadCenter(tab, nodeId);
            if (pt.x == null || pt.y == null) {
                const resolved = await tab.DevtoolsAsync("DOM.resolveNode", { backendNodeId: nodeId });
                if (resolved && resolved.object && resolved.object.objectId) {
                    await tab.DevtoolsAsync("Runtime.callFunctionOn", { objectId: resolved.object.objectId, functionDeclaration: "function() { this.click(); }" });
                    return page(tab);
                }
                throw new Error(`Element ${args.ref} has no clickable layout box`);
            }
        } else if (typeof args.selector === "string" && args.selector.trim() !== "") {
            pt = await selectorCenter(tab, args.selector);
        } else if (typeof args.x === "number" && typeof args.y === "number") {
            pt = { x: args.x, y: args.y };
        } else {
            throw new Error("Pass 'ref', 'selector', or numeric 'x' and 'y'");
        }
        await clickCoords(tab, pt.x, pt.y, button, dbl);
        const out = page(tab);
        out.x = pt.x;
        out.y = pt.y;
        return out;
    });

    handle("browser_fill", async (args, sid) => {
        requirePolicy();
        if (typeof args.text !== "string") {
            throw new Error("Missing 'text'");
        }
        const tab = target(args, sid);
        const doClear = args.clear !== false;
        let nodeId = null;
        if (typeof args.ref === "string" && args.ref.trim() !== "") {
            nodeId = refNode(tab, args.ref);
            const pt = await quadCenter(tab, nodeId);
            if (pt.x != null && pt.y != null) {
                await clickCoords(tab, pt.x, pt.y, "left", false);
            }
            await tab.DevtoolsAsync("DOM.focus", { backendNodeId: nodeId });
        } else if (typeof args.selector === "string" && args.selector.trim() !== "") {
            const pt = await selectorCenter(tab, args.selector);
            await clickCoords(tab, pt.x, pt.y, "left", false);
            const doc = await tab.DevtoolsAsync("DOM.getDocument", { depth: 1 });
            if (doc && doc.root && typeof doc.root.nodeId === "number") {
                const q = await tab.DevtoolsAsync("DOM.querySelector", { nodeId: doc.root.nodeId, selector: args.selector });
                if (q && typeof q.nodeId === "number" && q.nodeId > 0) {
                    await tab.DevtoolsAsync("DOM.focus", { nodeId: q.nodeId });
                }
            }
        } else {
            throw new Error("Pass 'ref' or 'selector'");
        }
        if (doClear) {
            if (nodeId != null) {
                const resolved = await tab.DevtoolsAsync("DOM.resolveNode", { backendNodeId: nodeId });
                if (resolved && resolved.object && resolved.object.objectId) {
                    await tab.DevtoolsAsync("Runtime.callFunctionOn", {
                        objectId: resolved.object.objectId,
                        functionDeclaration: "function() { if ('value' in this) { this.value = ''; } else if (this.isContentEditable) { this.textContent = ''; } this.dispatchEvent(new Event('input', { bubbles: true })); }",
                    });
                }
            } else if (typeof args.selector === "string") {
                await tab.DevtoolsAsync("Runtime.evaluate", {
                    expression: `(() => { const el = document.querySelector(${JSON.stringify(args.selector)}); if (!el) return; if ('value' in el) el.value = ''; else if (el.isContentEditable) el.textContent = ''; el.dispatchEvent(new Event('input', { bubbles: true })); })()`,
                });
            }
        }
        if (args.text.length > 0) {
            await tab.DevtoolsAsync("Input.insertText", { text: args.text });
        }
        if (args.submit === true) {
            await pressNamedKey(tab, "Enter", 0);
        }
        const out = page(tab);
        out.filled = args.text.length;
        return out;
    });

    handle("browser_press", async (args, sid) => {
        requirePolicy();
        if (typeof args.key !== "string" || args.key.trim() === "") {
            throw new Error("Missing 'key'");
        }
        const tab = target(args, sid);
        await pressNamedKey(tab, args.key, args.modifiers);
        return page(tab);
    });

    handle("browser_scroll", async (args, sid) => {
        requirePolicy();
        const tab = target(args, sid);
        if (typeof args.ref === "string" && args.ref.trim() !== "") {
            const nodeId = refNode(tab, args.ref);
            await tab.DevtoolsAsync("DOM.scrollIntoViewIfNeeded", { backendNodeId: nodeId });
            return page(tab);
        }
        const dir = typeof args.direction === "string" ? args.direction : "down";
        const amt = Math.max(20, Math.min(5000, typeof args.amount === "number" ? Math.round(args.amount) : 500));
        let deltaX = 0;
        let deltaY = 0;
        if (dir === "down") deltaY = amt;
        else if (dir === "up") deltaY = -amt;
        else if (dir === "right") deltaX = amt;
        else if (dir === "left") deltaX = -amt;
        const metrics = await tab.DevtoolsAsync("Page.getLayoutMetrics", {});
        const vp = metrics && (metrics.cssVisualViewport || metrics.layoutViewport) ? (metrics.cssVisualViewport || metrics.layoutViewport) : { clientWidth: 1000, clientHeight: 700 };
        const x = Math.round((vp.clientWidth || 1000) / 2);
        const y = Math.round((vp.clientHeight || 700) / 2);
        await tab.DevtoolsAsync("Input.dispatchMouseEvent", { type: "mouseWheel", x, y, deltaX, deltaY });
        return page(tab);
    });

    handle("browser_wait", async (args, sid) => {
        const tab = target(args, sid);
        const timeoutMs = Math.max(100, Math.min(30000, typeof args.timeoutMs === "number" ? Math.round(args.timeoutMs) : 5000));
        const hasText = typeof args.text === "string" && args.text !== "";
        const hasGone = typeof args.textGone === "string" && args.textGone !== "";
        const hasSel = typeof args.selector === "string" && args.selector !== "";
        if (!hasText && !hasGone && !hasSel) {
            await task.wait(timeoutMs / 1000);
            const out = page(tab);
            out.met = true;
            out.elapsedMs = timeoutMs;
            return out;
        }
        const expr = `(() => { const txt = document.body ? (document.body.innerText || '') : ''; const okText = ${hasText ? `txt.includes(${JSON.stringify(args.text)})` : "true"}; const okGone = ${hasGone ? `!txt.includes(${JSON.stringify(args.textGone)})` : "true"}; const okSel = ${hasSel ? `Boolean(document.querySelector(${JSON.stringify(args.selector)}))` : "true"}; return okText && okGone && okSel; })()`;
        const started = Date.now();
        while (true) {
            const res = await tab.DevtoolsAsync("Runtime.evaluate", { expression: expr, returnByValue: true });
            if (res && res.result && res.result.value === true) {
                const out = page(tab);
                out.met = true;
                out.elapsedMs = Date.now() - started;
                return out;
            }
            if (Date.now() - started >= timeoutMs) {
                const out = page(tab);
                out.met = false;
                out.elapsedMs = Date.now() - started;
                return out;
            }
            await task.wait(0.15);
        }
    });

    return {
        call(name, args, context) {
            const fn = handlers[name];
            if (typeof fn !== "function") {
                throw new Error(`Unknown browser tool '${name}'`);
            }
            used.add(context.sessionId);
            ensureSessionWatch();
            return fn(args, context.sessionId);
        },
    };
};

module.exports = mcp;
