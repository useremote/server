//! Remote Server's colors. Its own test binary: the theme is process wide.

use remote_ui::kumo::color::Color;
use remote_ui::kumo::theme::Mode;
use remote_ui::kumo::Theme;

/// WCAG's contrast between two opaque colors.
fn contrast(a: Color, b: Color) -> f32 {
    let (a, b) = (a.luminance(), b.luminance());
    (a.max(b) + 0.05) / (a.min(b) + 0.05)
}

#[test]
fn the_purple_accent_reads_in_both_themes() {
    remote_ui::init_server();
    for mode in [Mode::Light, Mode::Dark] {
        let t = Theme::get(mode);
        let bg = |name| t.utility_color("bg", name).unwrap();
        assert_eq!(bg("kumo-brand").hex(), "#7c3aed", "{mode:?}");
        for fill in ["kumo-brand", "kumo-brand-hover"] {
            assert!(contrast(bg(fill), Color::WHITE) >= 4.5, "a button's label on {fill}, {mode:?}");
        }
        assert!(contrast(t.utility_color("text", "kumo-placeholder").unwrap(), bg("kumo-control")) >= 4.5, "a field's placeholder, {mode:?}");
        for surface in ["kumo-canvas", "kumo-base", "kumo-recessed"] {
            for text in ["kumo-brand", "kumo-default", "kumo-subtle", "kumo-warning", "kumo-danger"] {
                let ratio = contrast(t.utility_color("text", text).unwrap(), bg(surface));
                assert!(ratio >= 4.5, "{text} on {surface}, {mode:?}: {ratio:.2}");
            }
            assert!(contrast(bg("kumo-brand"), bg(surface)) >= 3.0, "the accent on {surface}, {mode:?}");
        }
    }
}
