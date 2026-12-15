//! Interactive Folder Color and Secondary / Accent Color swatch pickers for
//! Settings › Appearance, styled in Anvil Code's nocturnal aesthetic.

use opencode_ui::anvil_colors::{
    ACCENT_PRESETS, ColorPreset, DEFAULT_ACCENT, DEFAULT_FOLDER, FOLDER_PRESETS,
    normalize_accent_spec, normalize_folder_spec,
};
use opencode_ui::focus::FocusExt;
use opencode_ui::palette::Pal;
use rune::{Color, Cursor, El, TextStyle, Tx, col, el, icon, row, text};
use rune_theme_opencode::icons as ic;

use crate::host::SettingsHost;
use crate::setting_with;

const LABEL_TY: TextStyle = TextStyle::new(11.5, 500.0).lh(15.0).tracking(-0.02);
const CAP_TY: TextStyle = TextStyle::new(11.0, 500.0).lh(14.0).tracking(-0.01);

fn is_ru() -> bool {
    opencode_i18n::locale().id().starts_with("ru")
}

fn preset_label(p: &ColorPreset, ru: bool) -> &'static str {
    if ru { p.label_ru } else { p.label_en }
}

fn swatch_color(preset: &ColorPreset, p: &Pal, is_folder: bool) -> Color {
    let hex = if is_folder {
        if p.dark { preset.dark_fill_hex } else { preset.light_fill_hex }
    } else if p.dark {
        preset.swatch_hex
    } else {
        preset.light_fill_hex
    };
    rune::color::hex(hex).unwrap_or(p.accent)
}

#[allow(clippy::too_many_arguments)]
fn swatch_row<H: SettingsHost + 'static>(
    p: &Pal,
    key_prefix: &'static str,
    presets: &'static [ColorPreset],
    active_id: &str,
    default_id: &'static str,
    is_folder: bool,
    on_pick: fn(&mut dyn SettingsHost, &str, &mut Tx),
) -> El {
    let ru = is_ru();
    let mut chips = row().key(format!("{key_prefix}-swatches")).gap(7.0).center_y().flex_wrap();
    for preset in presets {
        let selected = active_id.eq_ignore_ascii_case(preset.id);
        let fill = swatch_color(preset, p, is_folder);
        let title = preset_label(preset, ru);
        let id = preset.id;
        let inner = if is_folder {
            el().size(18.0, 18.0)
                .radius(5.0)
                .center()
                .fill(fill.alpha(if p.dark { 0.16 } else { 0.14 }))
                .child(icon(&ic::FOLDER, 12.5).color(fill))
        } else {
            el().size(18.0, 18.0)
                .radius(9.0)
                .center()
                .fill(fill)
                .children(selected.then(|| {
                    icon(&ic::CHECK_SMALL, 12.0).color(if p.dark {
                        rune::color::hex("#141414").unwrap_or(Color::BLACK)
                    } else {
                        Color::WHITE
                    })
                }))
        };
        let chip = row()
            .key(format!("{key_prefix}-{}", preset.id))
            .role("radio")
            .label_static(title)
            .help(title)
            .help_above()
            .focusable(true)
            .focus_selected(selected)
            .focus_default(p)
            .size(28.0, 28.0)
            .radius(8.0)
            .center()
            .cursor(Cursor::Pointer)
            .fill(if selected { p.layer2 } else { p.bg_base })
            .border(
                if selected { 1.5 } else { 0.5 },
                if selected { fill } else { p.border },
            )
            .hover(p.layer2)
            .press(p.pressed)
            .on_press(move |s: &mut H, tx: &mut Tx| on_pick(s, id, tx))
            .child(inner);
        chips = chips.child(chip);
    }

    let active_label = presets
        .iter()
        .find(|pr| pr.id.eq_ignore_ascii_case(active_id))
        .map_or(active_id, |pr| preset_label(pr, ru));
    let mut wrap = col().gap(8.0).items_end().child(chips);
    let mut meta = row().gap(8.0).center_y().child(
        text(active_label.to_owned())
            .font(LABEL_TY)
            .color(p.muted)
            .single_line(),
    );
    if !active_id.eq_ignore_ascii_case(default_id) {
        let reset_lbl = if ru { "Сброс" } else { "Reset" };
        meta = meta.child(
            row()
                .key(format!("{key_prefix}-reset"))
                .role("button")
                .label_static(reset_lbl)
                .h(20.0)
                .px(7.0)
                .radius(5.0)
                .center()
                .cursor(Cursor::Pointer)
                .fill(p.layer2)
                .border(0.5, p.border)
                .hover(p.hover)
                .press(p.pressed)
                .focus_default(p)
                .on_press(move |s: &mut H, tx: &mut Tx| on_pick(s, default_id, tx))
                .child(text(reset_lbl).font(CAP_TY).color(p.text)),
        );
    }
    wrap = wrap.child(meta);
    wrap
}

fn pick_folder(s: &mut dyn SettingsHost, id: &str, tx: &mut Tx) {
    s.set_folder_color(id, tx);
}

fn pick_accent(s: &mut dyn SettingsHost, id: &str, tx: &mut Tx) {
    s.set_accent_color(id, tx);
}

pub(crate) fn folder_color_row<H: SettingsHost + 'static>(s: &H, p: &Pal) -> (&'static str, El) {
    let ru = is_ru();
    let title = if ru { "Цвет папок" } else { "Folder color" };
    let desc = if ru {
        "Оттенок иконок папок проектов в боковой панели и шапке"
    } else {
        "Tint for project folder icons in the sidebar and session header"
    };
    let active = normalize_folder_spec(&s.settings().folder_color);
    let about = text(desc)
        .font(super::BODY)
        .color(p.muted)
        .wrap();
    let control = swatch_row::<H>(p, "settings-folder-color", FOLDER_PRESETS, &active, DEFAULT_FOLDER, true, pick_folder);
    (
        "settings-folder-color",
        setting_with(p, "settings-folder-color", title, about, control, false),
    )
}

pub(crate) fn accent_color_row<H: SettingsHost + 'static>(s: &H, p: &Pal) -> (&'static str, El) {
    let ru = is_ru();
    let title = if ru { "Второй цвет" } else { "Secondary color" };
    let desc = if ru {
        "Акцентный цвет переключателей, активных рамок, ссылок и курсора"
    } else {
        "Accent color for switches, active badges, links, and cursor highlights"
    };
    let active = normalize_accent_spec(&s.settings().accent_color);
    let about = text(desc)
        .font(super::BODY)
        .color(p.muted)
        .wrap();
    let control = swatch_row::<H>(p, "settings-accent-color", ACCENT_PRESETS, &active, DEFAULT_ACCENT, false, pick_accent);
    (
        "settings-accent-color",
        setting_with(p, "settings-accent-color", title, about, control, false),
    )
}
