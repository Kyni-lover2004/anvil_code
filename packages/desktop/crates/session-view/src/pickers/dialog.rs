//! The model picker: Desktop's `DialogSelectModel` (`providers/models/select-dialog.tsx:629-1124`,
//! `select-dialog.css`), a dialog centred over the scrim rather than a popover on the composer.
//!
//! - **The dialog** (`select-dialog.css:40-45`, `shell/commands/dialog.css:6-12`): 480 wide
//!   and 480 tall, less 24 and 96 in a small window, 12 pt corners on `bg-base`, floating.
//! - **The search** (`select-dialog.css:49-96`): Search models, with Connect an integration and
//!   Manage models at its end, and a hairline under it.
//! - **The list** (`select-dialog.css:98-187`): Favorites, Recent, then each provider, under
//!   headers that stick for the whole list; 28 pt rows with the check before the name, and on
//!   the lit row its effort, "Default ›", whose flyout ([`super::flyout`]) opens beside it.

use std::any::TypeId;
use std::collections::HashMap;
use std::hash::{Hash, Hasher};
use std::ops::Range;

use opencode_kit::model::{effort_label, is_default_effort};
use rune::{Color, El, Icon, Span, Spring, TextStyle, Transition, Tx, col, el, icon, rich, row, text};
use rune_theme_opencode::icons as ic;
use rustc_hash::FxHasher;

use super::hover::ModelHover as _;
use super::{FAVORITES, FREE, Item, Kind, ModelAction, PickerHost, RECENT, WorkspaceRole, effort_style, flyout, hover, workspace};
use crate::palette::{Elevate as _, Pal};
use crate::popover::{self as pop, LIST};
use crate::style::UI;

const PILL_TEXT: TextStyle = TextStyle::new(11.5, 500.0).lh(14.0).features("\"tnum\"");
const COUNT_TEXT: TextStyle = TextStyle::new(10.5, 500.0).lh(13.0).features("\"tnum\"");
const NOTE_TEXT: TextStyle = TextStyle::new(11.0, 460.0).lh(14.0);
const BAR_H: f32 = 39.0;

/// `<Dialog size="large" fit>` (`select-dialog.tsx`): the large size, 32 short of a narrower window
/// and 96 short of a shorter one (the scrim's padding). It fits its rows up to the size's
/// height, its top edge where the full-height dialog's would be (`dialog.css:166-176`).
const SIZE: crate::dialog::DialogSize = crate::dialog::DialogSize::Large;
/// `search-list-empty`: "No model results" in the middle of 120 pt.
const EMPTY_H: f32 = 120.0;
/// `model-dialog-variant`: the lit row's effort is at most 120 wide.
const VARIANT_W: f32 = 120.0;
/// The favorite star after a model's name: smaller than the 16 pt slot, so it sits at the
/// name's cap height rather than over it.
const STAR: f32 = 12.0;

static STAR_FILLED: Icon = Icon {
    name: "star-filled",
    view: 16.0,
    body: r#"<path d="M8 2.25L9.85 6L13.98 6.6L10.99 9.52L11.69 13.63L8 11.69L4.31 13.63L5.01 9.52L2.02 6.6L6.15 6Z" fill="currentColor" stroke="currentColor" stroke-linejoin="round"/>"#,
};

/// A favorite model's star, where it isn't already under Favorites (a search lists each model
/// under its provider). Desktop's dialog shows no mark here, so a search can't tell which of a
/// model's providers is the favorite without opening its flyout; this mark is Rune's addition.
pub(super) fn favorite_star(p: &Pal) -> El {
    icon(&STAR_FILLED, STAR).key("favorite").color(p.icon_muted)
}

/// The scrim, the dialog and the lit model's flyout, while the model picker is open.
pub fn layer<S: PickerHost>(s: &S, p: &Pal) -> Vec<El> {
    // A press on the scrim closes it and hands focus back to the composer, as Desktop's picker
    // does on an outside click.
    let scrim = col().key("picker-model-scrim").absolute(0.0, 0.0).w_full().h_full().px(16.0).py(48.0).center()
        .fill(p.scrim)
        .transition(Transition::none())
        .focusable(false)
        .on_press(|s: &mut S, tx: &mut Tx| {
            tx.instant();
            s.close_picker(true);
        })
        // Desktop's dialog: Tab cycles its search, Connect and Manage; Escape or a press outside
        // closes it and the composer takes the keys back. The modal is the scrim rather than the
        // dialog, as Desktop's overlay holds both, so the pointer over the scrim still reaches the
        // flyout's watch (`hover::watch`) and the flyout drawn after it.
        .escape_band(rune::EscapeBand::MODAL)
        .modal_tx(true, |s: &mut S, tx: &mut Tx| {
            tx.instant();
            if s.pickers().header_menu.is_open() {
                workspace::dispatch_header_menu(s, workspace::HeaderMenuEvent::Close, tx);
            } else {
                s.close_picker(true);
            }
        })
        // The size's box holds the fitting dialog at its top; the room under it is the scrim's.
        .child(col().key("picker-model-box").w_full().max_w(SIZE.width(f32::INFINITY)).h(SIZE.height(f32::INFINITY)).shrink().min_h(0.0).child(dialog(s, p)));
    let mut out = vec![hover::watch::<S>(scrim)];
    out.extend(flyout::view(s, p));
    out
}

fn dialog<S: PickerHost>(s: &S, p: &Pal) -> El {
    let pk = s.pickers();
    let active_desc = flyout::active_option_key(s)
        .or_else(|| s.picker_active().map(|k| format!("option-{k}")));
    let field = pop::search_field(p, "picker-search", &pk.search, opencode_i18n::t!("dialog.model.search.placeholder"))
        .label_static(opencode_i18n::t!("dialog.model.search.placeholder"))
        .active_descendant(active_desc.unwrap_or_default())
        .on_edit(|s: &mut S| &mut s.pickers_mut().search)
        .on_input_change(|s: &mut S, _: &mut Tx| s.pickers_mut().query_changed())
        .on_input_key(|s: &mut S, ev, tx| s.picker_key(ev, tx) || s.picker_search_key(ev, tx));
    let trailing: Vec<El> = s.picker_model_actions().into_iter().map(|a| model_action::<S>(p, a)).collect();
    let filter_bar = provider_bar(s, p);
    let bar_h = if filter_bar.is_some() { BAR_H } else { 0.0 };
    col()
        .key("picker-model")
        .role("dialog")
        .label_static(opencode_i18n::t!("dialog.model.select.title"))
        .w_full()
        .shrink()
        .min_h(0.0)
        .radius(LIST.radius())
        .fill(p.bg_base)
        .elevate(p.overlay)
        .transition(Transition::none())
        .motion(Spring::NONE)
        .instant_changes()
        // Presses on its own space stay in it, off the scrim.
        .on_press(|_: &mut S| {})
        .on_key(|s: &mut S, ev, tx| workspace::header_menu_key(s, ev, tx))
        .child(
            col()
                .w_full()
                .shrink()
                .min_h(0.0)
                .clip_rounded(LIST.radius())
                .child(pop::search_row(p, "picker-search-row", field, trailing))
                .children(filter_bar)
                .child(list(s, p, bar_h)),
        )
}

fn switch_provider_filter<S: PickerHost>(s: &mut S, target: Option<String>, tx: &mut Tx) {
    tx.instant();
    let pk = s.pickers_mut();
    pk.provider_filter = target;
    pk.clear_items_cache();
    pk.active.clear();
    pk.hover = hover::Hover::fresh();
    if let Some(first) = s.picker_items().first().map(|i| i.key.clone()) {
        s.pickers_mut().activate(first.clone());
        s.flyout_event(hover::machine::Event::Highlight { id: &first, option: None }, tx);
    }
    tx.focus("picker-search", false);
}

fn filter_pill<S: PickerHost>(
    p: &Pal,
    key: String,
    label: String,
    count: usize,
    active: bool,
    emerald: bool,
    glyph: Option<&'static Icon>,
    target: Option<String>,
) -> El {
    let (fill, border, ink, count_col) = if active {
        if emerald {
            let em = if p.dark { Color::srgb(0x72da9e) } else { Color::srgb(0x186a3b) };
            (em.alpha(0.16), em.alpha(0.38), em, em.alpha(0.85))
        } else {
            (p.layer2, p.border, p.text, p.muted)
        }
    } else if emerald {
        let em = if p.dark { Color::srgb(0x72da9e) } else { Color::srgb(0x186a3b) };
        (em.alpha(0.07), em.alpha(0.18), em.alpha(0.9), em.alpha(0.75))
    } else {
        (p.layer1, p.border_muted, p.muted, p.faint)
    };
    row()
        .key(key)
        .role("button")
        .label(label.clone())
        .h(26.0)
        .px(8.0)
        .gap(5.0)
        .center_y()
        .radius(6.0)
        .fill(fill)
        .hover(if active { fill } else { p.hover })
        .press(p.pressed)
        .border(0.5, border)
        .transition(Transition::none())
        .on_press(move |s: &mut S, tx: &mut Tx| switch_provider_filter(s, target.clone(), tx))
        .children(glyph.map(|g| icon(g, 12.0).color(if active { ink } else { p.icon_muted })))
        .child(text(label).font(PILL_TEXT).color(ink).max_w(135.0).truncate())
        .child(text(count.to_string()).font(COUNT_TEXT).color(count_col))
}

fn provider_bar<S: PickerHost>(s: &S, p: &Pal) -> Option<El> {
    let pk = s.pickers();
    let mut order: Vec<String> = Vec::new();
    let mut names: HashMap<String, String> = HashMap::new();
    let mut counts: HashMap<String, usize> = HashMap::new();
    let mut total = 0usize;
    let mut free_count = 0usize;
    for m in pk.catalog.models.iter() {
        if m.is_speed() || !pk.visible(m) {
            continue;
        }
        total += 1;
        if m.free() {
            free_count += 1;
        }
        let pid = m.provider();
        if let Some(c) = counts.get_mut(pid) {
            *c += 1;
        } else {
            order.push(pid.to_owned());
            names.insert(pid.to_owned(), m.group.to_string());
            counts.insert(pid.to_owned(), 1);
        }
    }
    if order.len() <= 1 && free_count == 0 {
        return None;
    }
    order.sort_by(|a, b| {
        let ra = pk.catalog.provider_order.iter().position(|x| x == a).unwrap_or(usize::MAX);
        let rb = pk.catalog.provider_order.iter().position(|x| x == b).unwrap_or(usize::MAX);
        let na = names.get(a).map_or(a.as_str(), String::as_str);
        let nb = names.get(b).map_or(b.as_str(), String::as_str);
        ra.cmp(&rb).then_with(|| na.to_lowercase().cmp(&nb.to_lowercase()))
    });
    let current = pk.provider_filter.as_deref();
    let mut pills = row().key("picker-provider-pills").px(10.0).py(6.0).gap(6.0).center_y();
    pills = pills.child(filter_pill::<S>(
        p,
        "provider-pill-all".into(),
        "All".into(),
        total,
        current.is_none(),
        false,
        None,
        None,
    ));
    for pid in order {
        let raw_name = names.get(&pid).map_or(pid.as_str(), String::as_str);
        let label = effort_style::short_provider_name(raw_name).to_owned();
        let count = counts.get(&pid).copied().unwrap_or(0);
        let active = current == Some(pid.as_str());
        let glyph = super::mark::icon_for(&pid, None, None);
        let next = if active { None } else { Some(pid.clone()) };
        pills = pills.child(filter_pill::<S>(
            p,
            format!("provider-pill-{pid}"),
            label,
            count,
            active,
            false,
            glyph,
            next,
        ));
    }
    if free_count > 0 {
        let active = current == Some(FREE);
        let next = if active { None } else { Some(FREE.to_owned()) };
        pills = pills.child(filter_pill::<S>(
            p,
            "provider-pill-free".into(),
            opencode_i18n::t!("model.tag.free").to_owned(),
            free_count,
            active,
            true,
            None,
            next,
        ));
    }
    Some(
        col()
            .key("picker-provider-bar")
            .w_full()
            .h(BAR_H)
            .child(el().key("picker-provider-scroll").w_full().h(38.0).scroll_x().child(pills))
            .child(pop::divider(p, "picker-provider-rule")),
    )
}

/// Exact total height of `items` under `stuck_headers`, used to clamp stale scroll windows when
/// filtering shrinks the list before the scroll reset commits.
fn exact_list_height(items: &[Item], has_ws_header: bool) -> f32 {
    if items.is_empty() {
        return LIST.inset + EMPTY_H;
    }
    let mut h = LIST.inset;
    let mut count = 0usize;
    let mut group = "";
    for item in items {
        if item.group != group {
            let content_h = if has_ws_header && item.workspace == Some(WorkspaceRole::Lead) {
                workspace::lead_header_height(item)
            } else {
                pop::HEADER_H
            };
            h += LIST.head + content_h + if count == 0 { 0.0 } else { LIST.row_gap };
            count += 1;
            group = &item.group;
        }
        h += LIST.row_h + if count == 0 { 0.0 } else { LIST.row_gap };
        count += 1;
    }
    h
}

/// The results under its search, as tall as their rows up to the dialog's height.
fn list<S: PickerHost>(s: &S, p: &Pal, bar_h: f32) -> El {
    let pk = s.pickers();
    let items = s.picker_items();
    let active = s.picker_active();
    let selected = pk.standard_key(&s.picker_current(Kind::Model));
    let ws_header = s.picker_workspace_header();
    let flyout_model = pk.hover.flyout_model();
    let max_vp_h = (SIZE.height(f32::INFINITY) - (pop::SEARCH_H + bar_h + 2.0 * LIST.inset + 1.0)).max(200.0);
    let total_h = exact_list_height(&items, ws_header.is_some());
    let window = pop::ViewportWindow::read("picker-scroll", "picker-options", max_vp_h).clamped(total_h, max_vp_h);
    let mut group_counts: HashMap<&str, usize> = HashMap::new();
    for item in &items {
        *group_counts.entry(item.group.as_str()).or_insert(0) += 1;
    }
    let mut list = pop::List::new("picker-options", LIST).stuck_headers(p).windowed(window);
    let mut group = "";
    for item in &items {
        let mut is_first_in_group = false;
        if item.group != group {
            let heading = if item.heading.is_empty() { item.group.as_str() } else { item.heading.as_str() };
            let key = format!("group-{}", item.group);
            if item.workspace == Some(WorkspaceRole::Lead)
                && let Some(info) = ws_header.as_ref()
            {
                let first_row_key = Some(format!("option-{}", item.key));
                let h = workspace::lead_header_height(item);
                list.custom_header(p, key, workspace::lead_header(s, p, info, item, first_row_key), h);
            } else {
                let count = group_counts.get(item.group.as_str()).copied().unwrap_or(0);
                list.custom_header(p, key, section_header(p, &item.group, heading, count), pop::HEADER_H);
            }
            group = &item.group;
            is_first_in_group = true;
        }
        let lit = active.as_deref() == Some(item.key.as_str());
        let has_flyout = flyout_model == Some(item.key.as_str());
        let pin = has_flyout || (is_first_in_group && ws_header.is_some() && item.workspace == Some(WorkspaceRole::Lead));
        let is_selected = item.key == selected;
        let query = &pk.search.text;
        list.option_lazy(lit, pin, || memo_model_row(s, p, item, lit, is_selected, query, has_flyout));
    }
    if items.is_empty() {
        list.other(el().key("picker-empty").w_full().h(EMPTY_H).center().transition(Transition::none())
            .child(text(opencode_i18n::t!("dialog.model.empty")).font(UI).color(p.muted)), EMPTY_H);
    }
    list.slide(s.knobs(), p, &pk.search.text);
    list.on_scroll_offset(hover::watch_scroll(s));
    hover::scroll::<S>(list.build("picker-scroll", f32::MAX).shrink().min_h(0.0))
}

fn section_header(p: &Pal, group_id: &str, heading: &str, count: usize) -> El {
    let is_free = group_id == FREE;
    let is_fav = group_id == FAVORITES;
    let is_recent = group_id == RECENT;
    let label = if is_fav || is_recent || is_free {
        heading.to_owned()
    } else {
        effort_style::short_provider_name(heading).to_owned()
    };
    let ink = if is_free {
        if p.dark { Color::srgb(0x72da9e) } else { Color::srgb(0x186a3b) }
    } else {
        p.muted
    };
    let lead = if is_fav {
        Some(icon(&STAR_FILLED, 11.0).color(if p.dark { Color::srgb(0xebc26b) } else { Color::srgb(0xb88014) }))
    } else if is_free {
        Some(el().size(6.0, 6.0).radius(3.0).fill(ink))
    } else if !is_recent {
        super::mark::icon_for(group_id, None, None).map(|g| icon(g, 11.5).color(p.icon_muted))
    } else {
        None
    };
    row()
        .w_full()
        .gap(6.0)
        .center_y()
        .children(lead)
        .child(text(label).font(pop::HEADER).color(ink).shrink().truncate())
        .child(text(format!("{count}")).font(COUNT_TEXT).color(p.faint))
        .child(rune::hairline(p.border_muted).grow(1.0).min_w(12.0))
}

struct ModelRowInputs {
    lit: bool,
    selected: bool,
    starred: bool,
    mark: Option<Range<usize>>,
    budget: Option<(String, bool)>,
    effort: Option<(String, String)>,
}

fn memo_model_row<S: PickerHost>(
    s: &S,
    p: &Pal,
    item: &Item,
    lit: bool,
    selected: bool,
    query: &str,
    has_flyout: bool,
) -> El {
    let starred = item.group != FAVORITES && s.pickers().prefs.is_favorite(&item.key);
    let budget = s.model_budget(&item.key);
    let effort = lit.then(|| {
        let raw = s.model_effort(&item.key).unwrap_or_default();
        let label = if is_default_effort(&raw) { opencode_i18n::t!("common.default").to_owned() } else { effort_label(&raw) };
        (raw, label)
    });
    let mark = search_match(&item.label, query);
    let mut h = FxHasher::default();
    (TypeId::of::<S>(), p.theme, p.generation, p.dark, p.forced, p.readable).hash(&mut h);
    (opencode_i18n::locale().id(), opencode_i18n::direction() as u8).hash(&mut h);
    (item.key.as_str(), item.label.as_str(), item.group.as_str(), item.note.as_str(), item.free, item.latest).hash(&mut h);
    (lit, selected, starred, has_flyout).hash(&mut h);
    (
        mark.as_ref().map(|r| (r.start, r.end)),
        budget.as_ref().map(|(label, reached)| (label.as_str(), *reached)),
        effort.as_ref().map(|(raw, label)| (raw.as_str(), label.as_str())),
    )
        .hash(&mut h);
    let inputs = ModelRowInputs { lit, selected, starred, mark, budget, effort };
    // `rune::memo` assigns its ID as the root element's key, preserving `option-*` lookups.
    rune::memo(format!("option-{}", item.key), h.finish(), || model_row(s, p, item, inputs))
}

/// A model's row with maker icon, clean name, right-aligned provider/free tags, and lit effort pill.
fn model_row<S: PickerHost>(s: &S, p: &Pal, item: &Item, inputs: ModelRowInputs) -> El {
    let ModelRowInputs { lit, selected, starred, mark, budget, effort } = inputs;
    let key = item.key.clone();
    let pick = key.clone();
    let name = match mark {
        Some(r) => rich(item.label.clone(), vec![Span::new(r.start, r.end).color(p.accent)]),
        None => text(item.label.clone()),
    };
    let (provider_id, model_id) = item.key.split_once(':').unwrap_or((item.group.as_str(), item.key.as_str()));
    let maker = super::mark::icon_for(provider_id, None, Some(model_id))
        .map(|g| icon(g, 14.0).color(if selected { p.text } else { p.icon_muted }));
    // The Free group's header already says so (`select-dialog.tsx:1136`).
    let show_free_badge = item.free && item.group != FREE;
    let words = row().key("name").grow(1.0).shrink().min_w(0.0).gap(6.0).center_y()
        .children(maker)
        .child(name.key("label").font(UI).color(p.text).shrink().truncate())
        .children(starred.then(|| favorite_star(p)))
        .children(show_free_badge.then(|| effort_style::free_badge(p, opencode_i18n::t!("model.tag.free"))))
        .children(item.latest.then(|| effort_style::latest_badge(p, opencode_i18n::t!("model.tag.latest"))));
    let source_pill = (!item.note.is_empty()).then(|| {
        let short = effort_style::short_provider_name(&item.note);
        row()
            .key("note")
            .h(18.0)
            .px(6.0)
            .max_w(140.0)
            .center_y()
            .radius(4.0)
            .fill(p.layer1)
            .border(0.5, p.border_muted)
            .child(text(short.to_owned()).font(NOTE_TEXT).color(p.muted).shrink().truncate_fade())
    });
    let variant = effort.as_ref().map(|(raw, label)| {
        let vis = effort_style::visual(p, raw);
        row()
            .key("variant")
            .h(20.0)
            .px(6.0)
            .gap(4.0)
            .shrink()
            .min_w(0.0)
            .max_w(VARIANT_W)
            .center_y()
            .radius(5.0)
            .fill(vis.pill_bg)
            .border(0.5, vis.pill_border)
            .child(effort_style::bars_icon(p, raw))
            .child(text(label.clone()).font(PILL_TEXT).color(vis.ink).shrink().truncate())
            .child(icon(&ic::CHEVRON_RIGHT, 12.0).mirror_in_rtl().color(if vis.tier > 0 { vis.accent } else { p.icon_muted }))
    });
    // `Role::ListBoxOption` is a leaf in Rune's accessibility tree, so include budget, provider
    // note, tags, and current effort in the row's accessible description.
    let mut desc_parts: Vec<&str> = Vec::new();
    if starred {
        desc_parts.push(opencode_i18n::t!("rune.model.favorited"));
    }
    if !item.note.is_empty() {
        desc_parts.push(&item.note);
    }
    if show_free_badge {
        desc_parts.push(opencode_i18n::t!("model.tag.free"));
    }
    if item.latest {
        desc_parts.push(opencode_i18n::t!("model.tag.latest"));
    }
    if let Some((_, label)) = effort.as_ref() {
        desc_parts.push(label);
    }
    if let Some((label, _)) = budget.as_ref() {
        desc_parts.push(label.as_str());
    }
    let mut r = row()
        .role("option")
        .label(item.label.clone())
        .checked(selected)
        .transition(Transition::none())
        .h(LIST.row_h)
        .w_full()
        .pl(LIST.pad_l)
        .pr(LIST.pad_r)
        .gap(LIST.gap)
        .center_y()
        .radius(LIST.row_radius)
        .on_press(move |s: &mut S, tx: &mut Tx| s.choose_picker_tx(&pick, tx))
        .child(row().key("check").size(pop::SLOT, pop::SLOT).center().children(selected.then(|| icon(&ic::CHECK, pop::SLOT).color(p.accent))))
        .child(words)
        .children(source_pill)
        .children((!lit).then_some(budget.as_ref()).flatten().map(|(label, reached)|
            text(label.clone()).font(UI).color(if *reached { p.v2.danger.fg } else { p.faint })))
        .children(variant);
    if !desc_parts.is_empty() {
        r = r.description(desc_parts.join(", "));
    }
    // The pointer on it, and its hover change (not `on_hover`: its commit would animate the
    // highlight from row to row), are the flyout's (`hover::row`).
    hover::row::<S>(r, &key).children(flyout::anchor(s, &key))
}

/// Where the query first shows in a model's name, ignoring case: the one stretch Desktop's
/// `SearchHighlight` marks (`search-list.tsx:385-411`). None when it isn't there as typed, or
/// when lowercasing moves the name's offsets.
fn search_match(name: &str, query: &str) -> Option<std::ops::Range<usize>> {
    let query = query.trim();
    // All-ASCII fast path: `to_lowercase` is `to_ascii_lowercase` there, so an in-place ASCII
    // case-insensitive scan finds the same first stretch without lowercasing two `String`s per row.
    if name.is_ascii() && query.is_ascii() {
        let (hay, needle) = (name.as_bytes(), query.as_bytes());
        if needle.is_empty() {
            return None;
        }
        return hay.windows(needle.len()).position(|w| w.eq_ignore_ascii_case(needle)).map(|at| at..at + needle.len());
    }
    let needle = query.to_lowercase();
    let hay = name.to_lowercase();
    if needle.is_empty() || hay.len() != name.len() {
        return None;
    }
    hay.find(&needle).map(|at| at..at + needle.len())
}

/// A `ghost-muted` button at the search's end (`select-dialog.tsx:1010-1034`): it closes the
/// dialog and opens Manage models, or hands Connect to the host. Its tooltip sits above it
/// (`Tooltip placement="top" gutter={4}`).
fn model_action<S: PickerHost>(p: &Pal, action: ModelAction) -> El {
    let (key, glyph) = match action {
        ModelAction::Connect => ("picker-connect", &ic::PLUS),
        ModelAction::Manage => ("picker-manage", &ic::OUTLINE_SLIDERS),
    };
    pop::search_button::<S>(p, key, glyph, action.label(), move |s: &mut S, tx: &mut Tx| {
        tx.instant();
        s.close_picker(false);
        match action {
            ModelAction::Manage => s.pickers_mut().open_manage(),
            ModelAction::Connect => s.picker_model_action(action, tx),
        }
    })
    .help_above()
}
