# Third-party notices

## Symplex 0.60.1

- Project: Symplex, exact symbolic mathematics for Rust
- Source: https://github.com/cgorski/symplex
- Crate: https://crates.io/crates/symplex/0.60.1
- License: MIT OR Apache-2.0
- Usage: Course AI general-purpose symbolic mathematics backend
- Version policy: exact version pin; review upstream changes and run the full golden corpus before upgrading
- Local changes: Course AI uses an adapter and does not modify the upstream crate

The corresponding upstream license texts are included in:
- course-ai/src-tauri/licenses/symplex/LICENSE-MIT
- course-ai/src-tauri/licenses/symplex/LICENSE-APACHE

The Symplex package metadata specifies Rust 1.93.0 or newer. Its API is pre-1.0 and is kept behind the Course AI Math IR/backend boundary.

## fsrs-rs (crate `fsrs`) 7.0.0

- Project: FSRS-rs, the Free Spaced Repetition Scheduler for Rust (scheduler and optimizer)
- Source: https://github.com/open-spaced-repetition/fsrs-rs
- Crate: https://crates.io/crates/fsrs/7.0.0
- License: BSD-3-Clause
- Usage: Course AI review scheduling (FSRS-6 parameters) and training parameters from the user's own review history (`commands/srs_model.rs`, `commands/srs_params.rs`)
- Local changes: none; Course AI calls the published crate

The upstream license text is included in:
- course-ai/src-tauri/licenses/fsrs-rs/LICENSE
