pub mod automations;
pub mod browser;
pub mod code_view;
pub mod egg;
pub mod files;
pub mod glitch;
#[cfg(feature = "office")]
pub mod office;
pub mod review;
pub mod terminal;
pub mod updater;

#[cfg(not(target_arch = "wasm32"))]
pub mod anvil_updater;
