//! Banner buttons can be read in both themes. Its own test binary: the theme is process wide.

use remote_ui::kumo::color::{parse_css_color, Color};
use remote_ui::kumo::node::Node;
use remote_ui::{banner_action, banner_btn, Tone};

#[test]
fn a_filled_alert_button_reads_hovered_or_not() {
    remote_ui::init();
    let Node::El(b) = banner_btn("go", Tone::Alert, banner_action(Tone::Alert, true, "Reconnect", None, false, false)) else { panic!("no button") };
    // The label is white over the gradient; hovering starts the gradient at `bg`.
    for shade in ["bg", "gradient-start", "gradient-end"] {
        let value = &b.vars.iter().find(|(k, _)| *k == format!("kumo-button-emphasis-{shade}")).unwrap().1;
        let fill = parse_css_color(value, &|_| None).unwrap_or_else(|| panic!("{shade}: {value}"));
        let ratio = (Color::WHITE.luminance() + 0.05) / (fill.luminance() + 0.05);
        assert!(ratio >= 4.5, "{shade}: {ratio:.2}");
    }
}
