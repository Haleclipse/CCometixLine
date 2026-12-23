use super::{Ctx, Metric, MetricMeta, OptKind, OptSpec, Options, Reading};
use crate::style::{Category, IconKey};
use crate::widgets::WidgetKind;

fn meta(
    id: &'static str,
    category: Category,
    name: &'static str,
    summary: &'static str,
    icon: IconKey,
    templates: [&'static str; 3],
    fields: &'static [&'static str],
) -> MetricMeta {
    MetricMeta {
        id,
        category,
        name,
        summary,
        icon,
        widget: WidgetKind::Text,
        templates,
        fields,
        levels: &[],
        min_cc: None,
        needs_mod: false,
        options: &[],
        stateful: false,
        priority: 3,
    }
}

pub(super) fn metrics() -> Vec<Metric> {
    vec![
        Metric {
            meta: MetricMeta {
                priority: 5,
                options: &[OptSpec {
                    key: "effort",
                    kind: OptKind::Flag,
                    default: "true",
                    summary: "Add the reasoning effort while thinking is on",
                }],
                ..meta(
                    "model",
                    Category::Identity,
                    "Model",
                    "Model name, corrected by the model registry, with its reasoning effort",
                    IconKey::Model,
                    [
                        "{name}[ · {effort}][ · {paced}]",
                        "{name}[ · {effort}]",
                        "{family}",
                    ],
                    &["name", "family", "id", "effort", "paced"],
                )
            },
            compute: model,
        },
        Metric {
            meta: MetricMeta {
                priority: 2,
                ..meta(
                    "output_style",
                    Category::Identity,
                    "Output style",
                    "Output style name; hidden for the default style unless show_default = true",
                    IconKey::OutputStyle,
                    ["{name}", "{name}", "{name}"],
                    &["name"],
                )
            },
            compute: output_style,
        },
        Metric {
            meta: MetricMeta {
                priority: 4,
                ..meta(
                    "vim",
                    Category::Identity,
                    "Vim mode",
                    "Vim editor mode while vim mode is on",
                    IconKey::Vim,
                    ["{mode}", "{mode}", "{short}"],
                    &["mode", "short"],
                )
            },
            compute: vim,
        },
        Metric {
            meta: meta(
                "agent",
                Category::Identity,
                "Agent",
                "Agent name when started with --agent",
                IconKey::Agent,
                ["{name}", "{name}", "{name}"],
                &["name"],
            ),
            compute: agent,
        },
        Metric {
            meta: MetricMeta {
                priority: 2,
                ..meta(
                    "session_name",
                    Category::Session,
                    "Session name",
                    "Name from /rename or the generated title; max_len (default 30)",
                    IconKey::SessionName,
                    ["{name}", "{name}", "{name}"],
                    &["name"],
                )
            },
            compute: session_name,
        },
        Metric {
            meta: MetricMeta {
                priority: 1,
                ..meta(
                    "cc_version",
                    Category::System,
                    "Claude Code version",
                    "Version of the running Claude Code",
                    IconKey::Version,
                    ["{version}", "{version}", "{version}"],
                    &["version"],
                )
            },
            compute: cc_version,
        },
        Metric {
            meta: MetricMeta {
                priority: 1,
                stateful: true,
                ..meta(
                    "update",
                    Category::System,
                    "Update",
                    "A newer ccline is published; links to its release notes",
                    IconKey::Update,
                    ["{version} available", "{version}", "{version}"],
                    &["version", "current"],
                )
            },
            compute: update,
        },
    ]
}

fn model(ctx: &Ctx, opts: &Options) -> Option<Reading> {
    let pace = ctx.state.bridge.as_ref().map(|b| &b.pace);
    // Under quota pacing the agent may run on another model than the
    // session's, which is the only one Claude Code reports.
    let moved = pace
        .and_then(|p| p.model.as_deref())
        .map(|id| ctx.registry.resolve(id, None, None));
    let resolved = moved.as_ref().or(ctx.model())?;
    let family = resolved.name.split_whitespace().next().unwrap_or_default();
    let mut r = Reading::default()
        .set("name", &resolved.name)
        .set("family", family)
        .set("id", ctx.running_model().unwrap_or_default());
    if pace.is_some_and(|p| p.model.is_some() || p.effort.is_some()) {
        r = r.set("paced", "paced");
    }
    let with_effort = opts.get("effort").and_then(|v| v.as_bool()).unwrap_or(true);
    if with_effort && let Some(level) = effort(ctx) {
        r = r.set("effort", level);
    }
    Some(r)
}

/// The reasoning effort as `Low`, `Med`, `High`, `xHigh` or `Max`, for
/// models that have one. Thinking and effort go together: with thinking off
/// there is none to show.
fn effort(ctx: &Ctx) -> Option<String> {
    if ctx.input.thinking.as_ref().and_then(|t| t.enabled) == Some(false) {
        return None;
    }
    let paced = ctx
        .state
        .bridge
        .as_ref()
        .and_then(|b| b.pace.effort.as_deref());
    let level = paced
        .or_else(|| ctx.input.effort.as_ref()?.level.as_deref())?
        .to_lowercase();
    Some(match level.as_str() {
        "low" => "Low".into(),
        "medium" => "Med".into(),
        "high" => "High".into(),
        "xhigh" => "xHigh".into(),
        "max" => "Max".into(),
        other => {
            let mut c = other.chars();
            c.next()
                .map(|f| f.to_uppercase().chain(c).collect())
                .unwrap_or_default()
        }
    })
}

fn output_style(ctx: &Ctx, opts: &Options) -> Option<Reading> {
    let name = ctx.input.output_style.as_ref()?.name.as_deref()?;
    let show_default = opts
        .get("show_default")
        .and_then(|v| v.as_bool())
        .unwrap_or(false);
    if name.eq_ignore_ascii_case("default") && !show_default {
        return None;
    }
    Some(Reading::default().set("name", name))
}

fn vim(ctx: &Ctx, _: &Options) -> Option<Reading> {
    let mode = ctx.input.vim.as_ref()?.mode.as_deref().unwrap_or("INSERT");
    let short = match mode {
        "VISUAL LINE" => "VL".to_string(),
        m => m.chars().next().map(String::from).unwrap_or_default(),
    };
    Some(Reading::default().set("mode", mode).set("short", short))
}

fn agent(ctx: &Ctx, _: &Options) -> Option<Reading> {
    Some(Reading::default().set("name", ctx.input.agent.as_ref()?.name.as_deref()?))
}

fn session_name(ctx: &Ctx, opts: &Options) -> Option<Reading> {
    let name = ctx.input.session_name.as_deref()?;
    let max = opts
        .get("max_len")
        .and_then(|v| v.as_integer())
        .unwrap_or(30)
        .max(4) as usize;
    Some(Reading::default().set("name", crate::render::width::truncate(name, max)))
}

fn cc_version(ctx: &Ctx, _: &Options) -> Option<Reading> {
    Some(Reading::default().set("version", ctx.input.version.as_deref()?))
}

fn update(ctx: &Ctx, _: &Options) -> Option<Reading> {
    use crate::state::update::{CURRENT, RELEASES};
    let latest = ctx.state.latest_version.as_deref()?;
    Some(
        Reading::default()
            .set("version", format!("v{latest}"))
            .set("current", format!("v{CURRENT}"))
            .link(Some(format!("{RELEASES}/tag/v{latest}"))),
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::input::Input;
    use crate::metrics::{find, read};
    use crate::models::Registry;
    use crate::style::GlyphTier;
    use chrono::FixedOffset;

    /// The model item at `level` (0 full, 1 compact) for `json`.
    fn model_text(json: &str, opts: &str, level: usize) -> String {
        let input = Input::parse(json).unwrap();
        let reg = Registry::default();
        let ctx = Ctx::new(
            &input,
            &reg,
            0,
            FixedOffset::east_opt(0).unwrap(),
            GlyphTier::Unicode,
        );
        let m = find("model").unwrap();
        let opts: Options = toml::from_str(opts).unwrap();
        let r = read(m, &ctx, &opts).unwrap();
        crate::widgets::template::render(m.meta.templates[level], &r)
            .iter()
            .map(|p| p.text.as_str())
            .collect()
    }

    const OPUS: &str = r#""model": {"id": "claude-opus-4-8", "display_name": "Opus 4.8"}"#;

    #[test]
    fn shows_the_model_the_agent_moved_to() {
        let json = format!(
            r#"{{{OPUS}, "effort": {{"level": "xhigh"}}, "thinking": {{"enabled": true}}}}"#
        );
        let input = Input::parse(&json).unwrap();
        let reg = Registry::default();
        let text = |pace: &str| {
            let bridge = serde_json::from_str(&format!(r#"{{"v": 1, "pace": {pace}}}"#)).unwrap();
            let tz = FixedOffset::east_opt(0).unwrap();
            let ctx = Ctx::new(&input, &reg, 0, tz, GlyphTier::Unicode).with_state(
                crate::state::StateView {
                    bridge: Some(std::rc::Rc::new(bridge)),
                    ..Default::default()
                },
            );
            let m = find("model").unwrap();
            let r = read(m, &ctx, &Options::new()).unwrap();
            crate::widgets::template::render(m.meta.templates[0], &r)
                .iter()
                .map(|p| p.text.as_str())
                .collect::<String>()
        };
        assert_eq!(text("{}"), "Opus 4.8 · xHigh");
        assert_eq!(
            text(r#"{"model": "claude-sonnet-5-6", "effort": "low"}"#),
            "Sonnet 5.6 · Low · paced"
        );
        assert_eq!(text(r#"{"effort": "medium"}"#), "Opus 4.8 · Med · paced");
    }

    #[test]
    fn the_agents_effort_needs_none_of_the_sessions() {
        let input = Input::parse(&format!("{{{OPUS}}}")).unwrap();
        let reg = Registry::default();
        let bridge = serde_json::from_str(r#"{"v": 1, "pace": {"effort": "low"}}"#).unwrap();
        let tz = FixedOffset::east_opt(0).unwrap();
        let ctx =
            Ctx::new(&input, &reg, 0, tz, GlyphTier::Unicode).with_state(crate::state::StateView {
                bridge: Some(std::rc::Rc::new(bridge)),
                ..Default::default()
            });
        assert_eq!(effort(&ctx).as_deref(), Some("Low"));
    }

    #[test]
    fn model_carries_the_effort_while_thinking() {
        let on = format!(
            r#"{{{OPUS}, "effort": {{"level": "high"}}, "thinking": {{"enabled": true}}}}"#
        );
        assert_eq!(model_text(&on, "", 0), "Opus 4.8 · High");
        assert_eq!(model_text(&on, "", 1), "Opus 4.8 · High");
        for (level, shown) in [
            ("low", "Low"),
            ("medium", "Med"),
            ("xhigh", "xHigh"),
            ("max", "Max"),
        ] {
            let json = format!(r#"{{{OPUS}, "effort": {{"level": "{level}"}}}}"#);
            assert_eq!(model_text(&json, "", 0), format!("Opus 4.8 · {shown}"));
        }
        assert_eq!(model_text(&on, "effort = false", 0), "Opus 4.8");
        let off = format!(
            r#"{{{OPUS}, "effort": {{"level": "high"}}, "thinking": {{"enabled": false}}}}"#
        );
        assert_eq!(model_text(&off, "", 0), "Opus 4.8");
        let none = format!(r#"{{{OPUS}}}"#);
        assert_eq!(model_text(&none, "", 0), "Opus 4.8");
    }
}
