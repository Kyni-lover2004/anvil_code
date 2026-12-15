//! Settings › Experimental (`settings/experimental/experimental.tsx`): Organize vertical sidebar,
//! New question UI, and Rune's own Readability, Styled menus (macOS) and Snooze tabs; then the host's Developer section (Rewind).

use opencode_i18n::{key, t};
use opencode_ui::palette::Pal;
use opencode_ui::popup::PopupHost;
use rune::{El, Tx, col};

use super::{header, page};
use crate::host::SettingsHost;
use crate::jobs::{SettingsJob, SettingsRequest};
use crate::preferences::{self, ChoiceCurrent, ChoiceWrite, PreferenceKey, PreferencePage, PreferenceRow, RowDescription, map_options};
use crate::{AgentFlags, Choice as _, Organize, Settings, change_settings, list};

fn legacy_sidebar(st: &Settings, _: &dyn SettingsHost) -> bool {
    !st.new_navigation_enabled()
}

fn new_navigation_available(_: &Settings, _: &dyn SettingsHost) -> bool {
    crate::new_navigation::available()
}

/// The one list is a way to show the preset menu, so its switch shows with Model favorites on.
fn model_presets_list_visible(st: &Settings, _: &dyn SettingsHost) -> bool {
    st.model_presets()
}

fn question_composer_visible(_: &Settings, _: &dyn SettingsHost) -> bool {
    crate::question_composer_available()
}

/// Handwritten one-time migration and seeding for the New navigation experiment (`opencode#67793`).
fn set_new_navigation(s: &mut dyn SettingsHost, enable: bool, tx: &mut Tx) {
    if enable && !s.settings().new_navigation.seeded {
        s.migrate_new_navigation();
    }
    change_settings(s, |x| {
        if enable && !x.new_navigation.seeded {
            x.new_navigation = crate::new_navigation::seed(
                x.tab_layout,
                x.sidebar_organize,
                x.navigation,
                x.tab_grouping,
                &x.new_navigation,
            );
        } else {
            x.new_navigation.enabled = enable;
        }
    });
    s.sync_tab_layout(tx);
}

fn pick_organize(s: &mut dyn SettingsHost, id: &str, tx: &mut Tx) {
    change_settings(s, |x| x.sidebar_organize = Organize::parse(Some(id)));
    s.sync_tab_layout(tx);
}

fn update_agent_flag(s: &mut dyn SettingsHost, edit: fn(&mut AgentFlags, bool), on: bool) {
    change_settings(s, |x| edit(&mut x.agent_flags, on));
    let flags = s.settings().agent_flags;
    flags.sync_active();
    s.spawn_job(SettingsJob::ActiveServer(SettingsRequest::SetExperimentalFlags { body: flags.patch_payload() }));
}

fn set_flag_todo(s: &mut dyn SettingsHost, on: bool, _: &mut Tx) { update_agent_flag(s, |f, v| f.todo = v, on); }
fn set_flag_home_memory(s: &mut dyn SettingsHost, on: bool, _: &mut Tx) { update_agent_flag(s, |f, v| f.home_memory = v, on); }
fn set_flag_codemode(s: &mut dyn SettingsHost, on: bool, _: &mut Tx) { update_agent_flag(s, |f, v| f.codemode_agents = v, on); }
fn set_flag_session_search(s: &mut dyn SettingsHost, on: bool, _: &mut Tx) { update_agent_flag(s, |f, v| f.session_search = v, on); }

const fn exp_switch(
    target: &'static str,
    control: &'static str,
    title: opencode_i18n::Key,
    description: opencode_i18n::Key,
    get: fn(&Settings) -> bool,
    write: fn(&mut Settings, bool),
    keywords: &'static str,
) -> PreferenceRow {
    PreferenceRow::switch(PreferencePage::Experimental, PreferenceKey::new(target, control), title, description, get, write).keywords(keywords)
}

/// Static descriptors shared between the Experimental page and Settings search (`search::index`).
pub const PREFERENCES: &[PreferenceRow] = &[
    PreferenceRow::switch_host_tx(
        PreferencePage::Experimental,
        PreferenceKey::new("settings-new-navigation", "new-navigation-switch"),
        key!("navigation.experiment.title"),
        key!("navigation.experiment.description"),
        |s| s.new_navigation.enabled,
        set_new_navigation,
    )
    .keywords("new navigation sidebar tabs sessions experiment")
    .visible(new_navigation_available),
    exp_switch("settings-tab-groups", "tab-groups-switch", key!("settings.experimental.row.tabGroups.title"), key!("settings.experimental.row.tabGroups.description"), Settings::tab_groups, |x, on| x.tab_groups = Some(on), "tab groups server project colors drag organize search sessions")
        .visible(legacy_sidebar),
    exp_switch("settings-sidebar-sections", "sidebar-sections-switch", key!("rune.settings.experimental.row.sidebarSections.title"), key!("rune.settings.experimental.row.sidebarSections.description"), Settings::sidebar_sections, |x, on| x.sidebar_sections = Some(on), "sections select multiple batch group headers collapse side tabs")
        .visible(legacy_sidebar),
    PreferenceRow::select(
        PreferencePage::Experimental,
        PreferenceKey::new("settings-sidebar-organize", "settings-sidebar-organize-select"),
        key!("settings.experimental.row.sidebarOrganize.title"),
        RowDescription::Static(key!("settings.experimental.row.sidebarOrganize.description")),
        |_| map_options(Organize::options(), Organize::name, Organize::label),
        ChoiceCurrent::Static(|s| s.sidebar_organize.effective().name()),
        ChoiceWrite::Host(pick_organize),
    )
    .keywords("vertical side tabs projects recents organize sidebar")
    .visible(legacy_sidebar),
    exp_switch("settings-question-composer", "question-composer-switch", key!("settings.experimental.row.questionComposer.title"), key!("settings.experimental.row.questionComposer.description"), Settings::question_composer, |x, on| x.question_composer = Some(on), "question answers composer dock redesign")
        .visible(question_composer_visible),
    exp_switch("settings-new-code-mode-timeline", "new-code-mode-timeline-switch", key!("settings.experimental.row.newCodeModeTimeline.title"), key!("settings.experimental.row.newCodeModeTimeline.description"), Settings::new_code_mode_timeline, |x, on| x.new_code_mode_timeline = Some(on), "new code mode timeline flatten execute scripts tools"),
    exp_switch("settings-transcript-media", "transcript-media-switch", key!("settings.experimental.row.transcriptMedia.title"), key!("settings.experimental.row.transcriptMedia.description"), Settings::transcript_media, |x, on| x.transcript_media = Some(on), "media images video audio gallery screenshots timeline transcript"),
    exp_switch("settings-model-presets", "model-presets-switch", key!("settings.experimental.row.modelPresets.title"), key!("settings.experimental.row.modelPresets.description"), Settings::model_presets, |x, on| x.model_presets = Some(on), "model picker selector presets effort variant speed fast provider loadout"),
    exp_switch("settings-model-presets-list", "model-presets-list-switch", key!("rune.settings.experimental.row.modelPresetsList.title"), key!("rune.settings.experimental.row.modelPresetsList.description"), Settings::model_presets_list, |x, on| x.model_presets_list = Some(on), "model picker favorites recent one list single views all presets")
        .visible(model_presets_list_visible),
    exp_switch("settings-model-roles", "model-roles-switch", key!("settings.experimental.row.modelRoles.title"), key!("settings.experimental.row.modelRoles.description"), Settings::model_roles, |x, on| x.model_roles = Some(on), "roles subagents general explore title model overrides"),
    exp_switch("settings-timeline-tiles", "timeline-tiles-switch", key!("rune.settings.experimental.row.timelineTiles.title"), key!("rune.settings.experimental.row.timelineTiles.description"), Settings::timeline_tiles, |x, on| x.timeline_tiles = Some(on), "timeline icon tiles squircle pip subagent script shell notice"),
    exp_switch("settings-readability", "readability-switch", key!("rune.settings.experimental.row.readability.title"), key!("rune.settings.experimental.row.readability.description"), Settings::readability, |x, on| x.readability = Some(on), "readability contrast line width measure typography halation font"),
    exp_switch("settings-snooze-tabs", "snooze-tabs-switch", key!("rune.settings.experimental.row.snoozeTabs.title"), key!("rune.settings.experimental.row.snoozeTabs.description"), Settings::snooze_tabs, |x, on| x.snooze_tabs = Some(on), "snooze later remind hide tabs away come back timer"),
    #[cfg(target_os = "macos")]
    exp_switch("settings-styled-menus", "styled-menus-switch", key!("rune.settings.experimental.row.styledMenus.title"), key!("rune.settings.experimental.row.styledMenus.description"), Settings::styled_menus, |x, on| x.styled_menus = Some(on), "styled menus drawn popover native nsmenu context menu"),
    PreferenceRow::switch_host_tx(
        PreferencePage::Experimental,
        PreferenceKey::new("settings-agent-flag-todo", "agent-flag-todo-switch"),
        key!("anvil.settings.experimental.agentFlags.todo.title"),
        key!("anvil.settings.experimental.agentFlags.todo.description"),
        |s| s.agent_flags.todo,
        set_flag_todo,
    )
    .keywords("todo todowrite checklist planner tasks agent"),
    PreferenceRow::switch_host_tx(
        PreferencePage::Experimental,
        PreferenceKey::new("settings-agent-flag-home-memory", "agent-flag-home-memory-switch"),
        key!("anvil.settings.experimental.agentFlags.homeMemory.title"),
        key!("anvil.settings.experimental.agentFlags.homeMemory.description"),
        |s| s.agent_flags.home_memory,
        set_flag_home_memory,
    )
    .keywords("memory home_memory cross-project notes docs scripts skills"),
    PreferenceRow::switch_host_tx(
        PreferencePage::Experimental,
        PreferenceKey::new("settings-agent-flag-codemode", "agent-flag-codemode-switch"),
        key!("anvil.settings.experimental.agentFlags.codeModeAgents.title"),
        key!("anvil.settings.experimental.agentFlags.codeModeAgents.description"),
        |s| s.agent_flags.codemode_agents,
        set_flag_codemode,
    )
    .keywords("codemode full_codemode subagents llm repl wait timeout"),
    PreferenceRow::switch_host_tx(
        PreferencePage::Experimental,
        PreferenceKey::new("settings-agent-flag-session-search", "agent-flag-session-search-switch"),
        key!("anvil.settings.experimental.agentFlags.sessionSearch.title"),
        key!("anvil.settings.experimental.agentFlags.sessionSearch.description"),
        |s| s.agent_flags.session_search,
        set_flag_session_search,
    )
    .keywords("session search sqlite_fts session_tools history"),
];

pub fn view<H: SettingsHost + PopupHost + 'static>(s: &H, p: &Pal) -> El {
    let rows = preferences::render_rows(s, p, PREFERENCES);
    let developer = s.developer_section(p).map(|section| super::revealable(s, p, "record-glitches", 0.0, section));
    let body = col()
        .w_full()
        .gap(32.0)
        .child(list(p, "experimental-list", super::rows(s, p, 20.0, rows)))
        .children(developer);
    page(p, "settings-experimental-page", header(p, t!("settings.tab.experimental"), t!("settings.experimental.description")), body)
}
