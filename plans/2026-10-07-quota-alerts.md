# Configurable quota alerts

## Context

llm-runway is polled by status bars and already records successful live readings
in SQLite. The user wants notify-send notifications when remaining quotas fall
below independently configured 5-hour, weekly, and monthly percentages, a
configurable re-trigger interval, and a lightning marker next to low percentages.

## Approach

- Opt in with `--notify` or `LLM_RUNWAY_NOTIFY=1`.
- Configure remaining-percentage thresholds with `LLM_RUNWAY_ALERT_5H`,
  `LLM_RUNWAY_ALERT_WEEK`, and `LLM_RUNWAY_ALERT_MONTH` (defaults 20, 15, 10).
  Apply the weekly threshold to Claude's model-specific weekly meters as well.
- Configure repeats with `LLM_RUNWAY_ALERT_REPEAT_SECONDS` (default 3600).
  Zero means once until recovery or a new quota cycle.
- Mark readings strictly below their threshold with `⚡` in live output.
- Persist notification state in a separate table in the existing SQLite database,
  independently of history recording. Serialize notification decisions across
  concurrent status-bar invocations. Only record successful delivery; failed
  notifications report to stderr without changing balance output.
- Recovery to or above the threshold re-arms alerts. Recognize reset cycles using
  the existing two-hour reset-time tolerance for OpenCode's imprecise readings.
- Fetch no additional data; only alert from successful live provider results.
  Stats, graphs, help, and profile listing do not send notifications.

## Files to change

- `alerts.js`: configuration, low-quota predicate, persistent delivery logic.
- `llm-runway.js`: formatting, live-result integration, help text.
- `README.md`: configuration, repeat/recovery behavior, Polybar example.
- `package.json`: syntax check for the new module and alert tests.
- `alerts.test.js`: isolated SQLite and injected notifier tests.

## Verification

Run syntax checks and Node tests covering independent thresholds, strict boundary,
first low reading, suppressed repeats, timed repeats, zero repeat interval,
recovery, quota resets, missing meters, delivery failures, and persistent state.
Check CLI help and live formatting with mocked provider responses, without
sending real desktop notifications or querying production provider accounts.

## Follow-up: persistent configuration and local setup

The user asked for a configuration file and enabling the feature on their system.
The active local Polybar polls `/home/munen/src/200ok/llm-runway/llm-runway.js`
every 600 seconds; the feature currently exists only in this worktree.

- Load `$XDG_CONFIG_HOME/llm-runway/config.json` (default
  `~/.config/llm-runway/config.json`), optionally overridden by `LLM_RUNWAY_CONFIG`.
- Put enabled, thresholds (5h/week/month), and repeatSeconds in a notifications
  object. Preserve environment overrides and the --notify flag.
- Missing default config keeps existing behavior; malformed config or a missing
  explicitly selected file reports an actionable error.
- Create the user's config with enabled alerts, thresholds 20/15/10, and a
  1800-second repeat interval. Install a snapshot of this package locally and
  point Polybar at that stable installation rather than a temporary worktree.
- Verify JSON loading, override precedence, CLI behavior, and desktop delivery.
- User configuration is managed by GNU Stow: credential-free settings belong in
  `~/dotfiles`, credentials in `~/dotfiles_private`. Store the new JSON in
  `~/dotfiles/llm-runway/.config/llm-runway/config.json` and stow that package.
  Polybar's existing config is already a symlink into `~/dotfiles/polybar`.
