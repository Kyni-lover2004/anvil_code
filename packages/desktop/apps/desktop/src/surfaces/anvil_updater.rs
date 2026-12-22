//! One update transaction per process, shared by the sidebar, menu and Settings.
//! Background workers publish events. Only a UI tick can consume restart consent and quit.
use std::cell::RefCell;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use super::updater::MenuItem;
use crate::App;
use opencode_feature_updater::StateView;
use rune::{Tx, WakeKey};

mod install;
mod release;

use install::Stage;
use opencode_feature_updater::platform::StageStep;
use release::Asset;

const INTERVAL: Duration = Duration::from_secs(600);
const WAKE: WakeKey = WakeKey::new(0x414e_5649_4c55_5044);
static AUTO: AtomicBool = AtomicBool::new(true);
static REVISION: AtomicU64 = AtomicU64::new(1);
static STATE: Mutex<State> = Mutex::new(State::Idle);
static WAKER: Mutex<Option<rune::Waker>> = Mutex::new(None);

#[derive(Clone)]
struct Transfer {
    done: u64,
    asset: Arc<Asset>,
    stage: StageStep,
}

enum State {
    Idle,
    Checking,
    Current(Instant),
    Available(Arc<Asset>),
    Downloading(Transfer),
    Staged(Arc<Stage>),
    Asking(Arc<Stage>),
    Paused(Arc<Stage>),
    Approved(Arc<Stage>),
    Installing,
    Error(String, Instant),
}

enum Event {
    Tick(Instant),
    Check,
    Click,
    Checked(Result<Option<Asset>, String>, Instant),
    Progress(u64),
    Phase(StageStep),
    Prepared(Stage),
    Consent(bool),
    Failed(String, Instant),
}

enum Action {
    None,
    Check,
    Download(Arc<Asset>),
    Ask,
    Install(Arc<Stage>),
}

fn step(state: &mut State, event: Event) -> Option<Action> {
    let (next, action) = match (&*state, event) {
        (State::Idle, Event::Tick(_))
        | (State::Idle | State::Current(_) | State::Error(..), Event::Check) => {
            (State::Checking, Action::Check)
        }
        (State::Current(t) | State::Error(_, t), Event::Tick(now)) if now >= *t => {
            (State::Checking, Action::Check)
        }
        (State::Error(..), Event::Click) => (State::Checking, Action::Check),
        (State::Checking, Event::Checked(Ok(None), now)) => {
            (State::Current(now + INTERVAL), Action::None)
        }
        (State::Checking, Event::Checked(Ok(Some(asset)), _)) => {
            (State::Available(Arc::new(asset)), Action::None)
        }
        (State::Checking, Event::Checked(Err(error), now)) | (_, Event::Failed(error, now)) => {
            (State::Error(error, now + INTERVAL), Action::None)
        }
        (State::Available(asset), Event::Click) => (
            State::Downloading(Transfer {
                done: 0,
                asset: asset.clone(),
                stage: StageStep::Downloading { delta: false },
            }),
            Action::Download(asset.clone()),
        ),
        (State::Downloading(prev), Event::Progress(n))
            if n > prev.done && n <= prev.asset.bytes =>
        {
            (
                State::Downloading(Transfer {
                    done: n,
                    ..prev.clone()
                }),
                Action::None,
            )
        }
        (State::Downloading(prev), Event::Phase(stage)) => (
            State::Downloading(Transfer {
                stage,
                ..prev.clone()
            }),
            Action::None,
        ),
        (State::Downloading(_), Event::Prepared(stage)) => {
            (State::Staged(Arc::new(stage)), Action::None)
        }
        (State::Staged(stage), Event::Tick(_)) => (State::Asking(stage.clone()), Action::Ask),
        (State::Asking(stage), Event::Consent(false)) => {
            (State::Paused(stage.clone()), Action::None)
        }
        (State::Paused(stage), Event::Click) => (State::Asking(stage.clone()), Action::Ask),
        (State::Asking(stage), Event::Consent(true)) => {
            (State::Approved(stage.clone()), Action::None)
        }
        (State::Approved(stage), Event::Tick(_)) => {
            (State::Installing, Action::Install(stage.clone()))
        }
        _ => return None,
    };
    *state = next;
    Some(action)
}

fn send(event: Event) -> Action {
    let action = step(&mut STATE.lock().unwrap_or_else(|e| e.into_inner()), event);
    let Some(action) = action else {
        return Action::None;
    };
    REVISION.fetch_add(1, Ordering::Release);
    let wake = WAKER.lock().unwrap_or_else(|e| e.into_inner()).clone();
    if let Some(wake) = wake {
        wake();
    }
    action
}

fn fail(msg: String) {
    eprintln!("Anvil updater: {msg}");
    send(Event::Failed(msg, Instant::now()));
}

fn progress(n: u64) {
    send(Event::Progress(n));
}

fn ask() {
    let Some(handle) = crate::windows::any_app_handle() else {
        send(Event::Consent(false));
        return;
    };
    handle.request_quit_then(
        rune::QuitReason::Update,
        Box::new(|ok| {
            send(Event::Consent(ok));
        }),
    );
}

fn run(action: Action) {
    let spawned = match action {
        Action::Check => std::thread::Builder::new()
            .name("anvil-check".into())
            .spawn(|| {
                send(Event::Checked(release::check(), Instant::now()));
            }),
        Action::Download(asset) => std::thread::Builder::new()
            .name("anvil-download".into())
            .spawn(move || match install::prepare(&asset) {
                Ok(stage) => {
                    run(send(Event::Prepared(stage)));
                }
                Err(error) => fail(error),
            }),
        Action::Ask => return ask(),
        Action::None | Action::Install(_) => return,
    };
    if let Err(e) = spawned {
        fail(e.to_string());
    }
}

pub(crate) fn active() -> bool {
    option_env!("OPENCODE_RUNE_BUNDLE_ID") == Some("com.anvilcode.desktop")
}

pub(crate) fn enabled() -> bool {
    active()
        && !opencode_feature_updater::is_suppressed()
        && crate::updater::build_commit().is_some()
        && !crate::dirs::rooted()
        && cfg!(any(windows, target_os = "macos"))
}

pub(crate) fn revision() -> u64 {
    REVISION.load(Ordering::Acquire)
}

pub(crate) fn auto(enabled: bool) {
    if AUTO.swap(enabled, Ordering::AcqRel) != enabled {
        REVISION.fetch_add(1, Ordering::Release);
    }
}

pub(crate) fn click() {
    if enabled() {
        run(send(Event::Click));
    }
}

pub(crate) fn view() -> StateView {
    let mut view = StateView {
        phase: "idle",
        version: None,
        progress: None,
        error: None,
        stage: None,
        bytes_downloaded: None,
        total_bytes: None,
        staging_version: None,
        supports_install_on_quit: false,
    };
    if !enabled() {
        view.phase = "disabled";
        return view;
    }
    let guard = STATE.lock().unwrap_or_else(|e| e.into_inner());
    view.phase = match &*guard {
        State::Idle => "idle",
        State::Checking => "checking",
        State::Current(_) => "up-to-date",
        State::Available(asset) => {
            view.version = Some(asset.commit[..8].to_owned());
            "ready"
        }
        State::Downloading(t) => {
            view.version = Some(t.asset.commit[..8].to_owned());
            view.progress = Some(t.done as f64 / t.asset.bytes as f64);
            view.stage = Some(t.stage);
            view.bytes_downloaded = Some(t.done);
            view.total_bytes = Some(t.asset.bytes);
            "downloading"
        }
        State::Paused(stage) => {
            view.version = Some(stage.version.clone());
            "ready"
        }
        State::Staged(_) | State::Asking(_) | State::Approved(_) | State::Installing => {
            "installing"
        }
        State::Error(err, _) => {
            view.error = Some(err.clone());
            "error"
        }
    };
    view
}

pub(crate) fn button() -> Option<(&'static str, String, bool, Option<f32>)> {
    let ru = opencode_i18n::locale().id() == "ru";
    let label = |en, russian| if ru { russian } else { en };
    let guard = STATE.lock().unwrap_or_else(|e| e.into_inner());
    let mut meter = None;
    let (title, detail, busy) = match &*guard {
        State::Available(asset) => (
            label("Update and restart", "Обновить и перезапустить"),
            format!("Anvil Code · {}", &asset.commit[..8]),
            false,
        ),
        State::Downloading(t) => {
            meter = Some(t.done as f32 / t.asset.bytes as f32);
            let title = match t.stage {
                StageStep::Verifying => label("Verifying…", "Проверка…"),
                StageStep::Unpacking => label("Unpacking…", "Распаковка…"),
                _ if t.done == 0 => label("Connecting…", "Подключение…"),
                _ => label("Downloading…", "Загрузка…"),
            };
            let mb = |bytes: u64| bytes as f64 / 1e6;
            (
                title,
                format!(
                    "{}% · {:.1} / {:.1} {}",
                    t.done * 100 / t.asset.bytes,
                    mb(t.done),
                    mb(t.asset.bytes),
                    label("MB", "МБ")
                ),
                true,
            )
        }
        State::Paused(_) => (
            label("Restart to apply", "Перезапустить"),
            label("Update ready", "Обновление готово").into(),
            false,
        ),
        State::Staged(_) | State::Asking(_) => (
            label("Update ready", "Обновление готово"),
            label("Confirm restart", "Подтвердите перезапуск").into(),
            true,
        ),
        State::Approved(_) | State::Installing => (
            label("Restarting…", "Перезапуск…"),
            "Anvil Code".into(),
            true,
        ),
        State::Error(e, _) => (
            label("Retry update", "Повторить проверку"),
            e.clone(),
            false,
        ),
        _ => return None,
    };
    Some((title, detail, busy, meter))
}

type Callback = Box<dyn FnOnce(Option<StateView>)>;
thread_local! {
    static WAITING: RefCell<Vec<(u64, Callback)>> = const { RefCell::new(Vec::new()) };
}

pub(crate) fn check_with(done: impl FnOnce(Option<StateView>) + 'static) -> Option<u64> {
    static NEXT: AtomicU64 = AtomicU64::new(1);
    if enabled() {
        run(send(Event::Check));
    }
    let current = view();
    if current.phase != "checking" {
        done(Some(current));
        return None;
    }
    let id = NEXT.fetch_add(1, Ordering::Relaxed);
    WAITING.with_borrow_mut(|w| w.push((id, Box::new(done))));
    Some(id)
}

pub(crate) fn forget(id: u64) {
    WAITING.with_borrow_mut(|w| w.retain(|(ticket, _)| *ticket != id));
}

#[derive(Default)]
pub(crate) struct Observer {
    seen: u64,
    deadline: Option<Instant>,
}
pub(crate) static OBSERVER: opencode_kernel::Slot<Observer> = opencode_kernel::Slot::new();

pub(crate) fn poll(s: &mut App, tx: &mut Tx) -> bool {
    if !enabled() {
        return false;
    }
    if let Some(waker) = (*s.waker).clone() {
        *WAKER.lock().unwrap_or_else(|e| e.into_inner()) = Some(waker);
    }
    let now = Instant::now();
    let revision_at_start = revision();
    let observer = s.kernel.slots.untracked(&OBSERVER);
    if observer.seen == revision_at_start && observer.deadline.is_none_or(|t| t > now) {
        return false;
    }
    let lease = opencode_storage::holds_profile();
    let auto = AUTO.load(Ordering::Acquire) && lease == Some(true);
    let mut deadline = None;
    let due = {
        let state = STATE.lock().unwrap_or_else(|e| e.into_inner());
        match &*state {
            State::Staged(_) | State::Approved(_) => true,
            State::Idle if lease.is_none() => {
                deadline = Some(now + Duration::from_secs(1));
                false
            }
            State::Idle => auto,
            State::Current(t) | State::Error(_, t) if auto && *t > now => {
                deadline = Some(*t);
                false
            }
            State::Current(_) | State::Error(..) => auto,
            _ => false,
        }
    };
    if let Some(t) = deadline {
        tx.wake_after_key(WAKE, t - now);
    }
    // Store only the revision observed before reading STATE. A worker can finish while this
    // tick is running. Its new revision must still schedule consent or the next check.
    let changed = observer.seen != revision_at_start;
    *s.kernel.slots.get_mut(&OBSERVER) = Observer {
        seen: revision_at_start,
        deadline,
    };
    if due {
        match send(Event::Tick(now)) {
            Action::Install(stage) => match install::launch(&stage) {
                Ok(()) => {
                    crate::background_notice::mark_relaunch();
                    tx.quit();
                }
                Err(err) => {
                    tx.cancel_quit();
                    fail(err);
                }
            },
            action => run(action),
        }
    }
    if !changed && !due {
        return false;
    }
    let current = view();
    if current.phase != "checking" {
        let callbacks = WAITING.with_borrow_mut(std::mem::take);
        for (_, done) in callbacks {
            done(Some(view()));
        }
    }
    crate::plugin_host::notify_updater_state_changed(s, tx);
    tx.instant();
    true
}

pub(crate) fn menu_item() -> MenuItem {
    let v = view();
    match v.phase {
        "checking" => MenuItem::Checking,
        "downloading" => MenuItem::Downloading,
        "installing" => MenuItem::Preparing,
        "ready" => MenuItem::Restart(v.version.unwrap_or_default()),
        _ => MenuItem::Check,
    }
}

// All entry points (including the native fallback while plugins load) use the same feed.
pub(crate) fn check(s: &App, done: impl FnOnce(Option<StateView>) + 'static) -> Option<u64> {
    if active() {
        return check_with(done);
    }
    opencode_feature_updater::check_with(s, done)
}

pub(crate) fn cancel_check(s: &App, ticket: u64) {
    if active() {
        forget(ticket);
        return;
    }
    opencode_feature_updater::forget_check(s, ticket);
}

pub(crate) fn install_with(s: &App, done: impl FnOnce(Option<String>) + 'static) {
    if active() {
        click();
        done(None);
        return;
    }
    opencode_feature_updater::install_with(s, done);
}

pub(crate) fn state_view(s: &App) -> Option<StateView> {
    if active() {
        return Some(view());
    }
    opencode_feature_updater::state_view(s)
}
