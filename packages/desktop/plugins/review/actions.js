// Per-file review actions: Keep accepts a file's changes and hides it from the change list,
// Undo restores the file to its turn-start snapshot through the server's revert endpoint.

const ui = require("@opencode/ui");

const actions = {};

function keptMap(env) {
    if (env.kept == null) {
        env.kept = {};
    }
    return env.kept;
}

function pendingSet(env) {
    if (env.pending == null) {
        env.pending = new Set();
    }
    return env.pending;
}

actions.kept = function (env, sid) {
    const map = keptMap(env);
    let set = map[sid];
    if (set == null) {
        set = new Set();
        map[sid] = set;
    }
    return set;
};

actions.isKept = function (env, sid, path) {
    return actions.kept(env, sid).has(path);
};

// The changed paths shown in session `sid`'s tree and arrows, when each file is a path or an object.
actions.allowed = function (env, sid, files) {
    const kept = actions.kept(env, sid);
    const out = [];
    for (const file of files) {
        const path = typeof file === "string" ? file : file.path;
        if (path != null && !kept.has(path)) {
            out.push(path);
        }
    }
    return out;
};

actions.mark = function (env, sid, path, keep) {
    const kept = actions.kept(env, sid);
    if (keep) {
        kept.add(path);
    } else {
        kept.delete(path);
    }
    if (env.changed != null) {
        env.changed.Fire();
    }
};

actions.pending = function (env, sid, path, action) {
    return pendingSet(env).has(`${sid}\n${path}\n${action}`);
};

// Runs `action` ("keep" or "undo") on `path`. Keep hides the path; Undo clears it and refetches
// the diff. Errors show in a toast and leave the list unchanged.
actions.run = async function (env, sid, doc, path, action, after) {
    const key = `${sid}\n${path}\n${action}`;
    const pending = pendingSet(env);
    if (pending.has(key)) {
        return false;
    }
    pending.add(key);
    if (env.changed != null) {
        env.changed.Fire();
    }
    let res;
    try {
        res = await env.Server.RequestAsync("POST", `/api/session/${env.Server.EncodeUri(sid)}/revert/file`, {
            path,
            action,
        });
    } catch (err) {
        res = { ok: false, status: 0, error: String(err) };
    }
    pending.delete(key);
    if (res == null || !res.ok) {
        if (env.Toast != null) {
            const why = (res && (res.error || res.text)) || "";
            env.Toast.Error(env.I18n.T("rune.review.actionFailed"), why);
        }
        if (env.changed != null) {
            env.changed.Fire();
        }
        return false;
    }
    if (action === "keep") {
        actions.mark(env, sid, path, true);
    } else {
        actions.mark(env, sid, path, false);
        if (doc != null && typeof doc.Retry === "function") {
            doc.Retry();
        }
    }
    if (after != null) {
        after();
    }
    return true;
};

function button(env, opts) {
    const children = [
        ui.icon(opts.icon, { size: 13, color: opts.disabled ? "icon-weak" : "icon-base" }),
        ui.text(opts.text, { size: 12, weight: "medium", lineHeight: 15, color: "text-chrome", noWrap: true }),
    ];
    if (opts.command) {
        children.push(ui.keybind({ command: opts.command }));
    }
    return ui.row(
        {
            key: opts.key,
            h: 26,
            px: 8,
            radius: 6,
            center: true,
            gap: 4,
            role: "button",
            label: opts.label,
            help: opts.label,
            fill: "surface-2",
            border: "border-weak",
            borderWidth: 0.5,
            hover: opts.disabled ? undefined : "surface-hover",
            press: opts.disabled ? undefined : "surface-press",
            hoverTransition: "instant",
            disabled: opts.disabled,
            onPress: opts.disabled ? undefined : opts.onPress,
        },
        children
    );
}

// The Keep / Undo buttons for file `path` in session `sid`, or null without a file.
// `showKeys` adds the commands' keycaps in the wide toolbar; the narrow header leaves them out.
actions.controls = function (env, sid, doc, path, after, showKeys) {
    if (path == null || path === "") {
        return null;
    }
    const busy = actions.pending(env, sid, path, "keep") || actions.pending(env, sid, path, "undo");
    const keep = button(env, {
        key: `review-keep-${path}`,
        icon: "check",
        text: env.I18n.T("rune.review.keep"),
        label: env.I18n.T("rune.review.keepFile"),
        command: showKeys ? "review.keep" : undefined,
        disabled: busy,
        onPress: async () => {
            await actions.run(env, sid, doc, path, "keep", after);
        },
    });
    const undo = button(env, {
        key: `review-undo-${path}`,
        icon: "close",
        text: env.I18n.T("rune.review.undo"),
        label: env.I18n.T("rune.review.undoFile"),
        command: showKeys ? "review.undo" : undefined,
        disabled: busy,
        onPress: async () => {
            await actions.run(env, sid, doc, path, "undo", after);
        },
    });
    return ui.row({ key: "review-file-actions", gap: 6, align: "center", shrink: true }, [keep, undo]);
};

module.exports = actions;
