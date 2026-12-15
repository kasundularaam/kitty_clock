// Kitty Clock: a flip clock drawn on the desktop wallpaper layer.
//
// Targets GNOME Shell 50 (ES modules, St/Clutter 18).
// GNOME Shell caches this file for the whole session, so after editing the
// options below, log out and back in. (Edits to stylesheet.css apply with
// `gnome-extensions disable` then `enable` kitty-clock@local.)
//
// Layout:
//
//   12 34                    hours and minutes, tops aligned
//
//   PM                       AM/PM at the left, above the date
//      Tuesday, December 15  small date at the bottom, centred at DATE_CENTER

import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Graphene from 'gi://Graphene';
import Pango from 'gi://Pango';
import St from 'gi://St';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import {Extension} from 'resource:///org/gnome/shell/extensions/extension.js';

// ---- Options: edit these -------------------------------------------------
const USE_24_HOUR = false;         // false = 12-hour clock with AM/PM
const SHOW_DATE = true;            // small date at the bottom
const DATE_CENTER = 0.25;          // where the date's centre goes, as a fraction of the screen width
const DATE_FORMAT = '%A, %B %-d';  // GLib.DateTime.format() codes
const FLIP_ANIMATION = true;       // hours and minutes flip when they change

// The part of the wallpaper the clock stays out of, as [left, top, width,
// height] fractions of the screen. The default is the cat in the cat
// wallpaper. Use [0, 0, 0, 0] to let the clock use the whole screen.
const KEEP_CLEAR = [0.526, 0.41, 0.474, 0.59];
// --------------------------------------------------------------------------

// Sizes, relative to the hours' font size.
const MINUTES_SIZE = 0.62;  // at most; smaller if needed to stay clear
const PERIOD_SIZE = 0.074;  // AM/PM
const DATE_SIZE = 0.045;    // date; at most
const DIGIT_GAP = 0.14;     // between hours and minutes
const FOOTER_GAP = 0.07;    // at least, between the hours and AM/PM
const PERIOD_GAP = 0.12;    // between AM/PM and the date below it
const CARD_PAD = 0.02;      // flip-card edge around the digits
const SEAM = 0.012;         // the split line through the digits
const MARGIN = 0.04;        // from screen edges and the keep-clear area, fraction of screen height
const FLIP_MS = 600;
const MEASURE_PX = 1000;

// Measure texts as St renders them in `styleClass`, using one hidden
// throwaway label at a 1000px font (font engines round glyph extents to
// whole pixels, so a big size keeps that error tiny). Pango metrics scale
// with the font size, so the results are fractions of the font size.
// (Reading the font description from a label instead crashes GNOME Shell
// 50, so don't.)
function measure(parent, styleClass, texts) {
    const label = new St.Label({
        style_class: styleClass,
        style: `font-size: ${MEASURE_PX}px;`,
        visible: false,
        reactive: false,
    });
    label.clutter_text.ellipsize = Pango.EllipsizeMode.NONE;
    parent.add_child(label);
    label.ensure_style();

    // CSS px are multiplied by the UI scale factor; extents are in Pango
    // units.
    const size = MEASURE_PX * St.ThemeContext.get_for_stage(global.stage).scale_factor * Pango.SCALE;
    const metrics = texts.map(text => {
        label.text = text;
        const layout = label.clutter_text.get_layout();
        const [ink, logical] = layout.get_extents();
        return {
            width: logical.width / size,
            height: logical.height / size,
            inkLeft: (ink.x - logical.x) / size,
            inkRight: (ink.x + ink.width - logical.x) / size,
            inkTop: (ink.y - logical.y) / size,
            inkBottom: (ink.y + ink.height - logical.y) / size,
            baseline: layout.get_baseline() / size,
        };
    });
    label.destroy();
    return metrics;
}

function periodNames() {
    return [1, 13].map(hour => (GLib.DateTime.new_local(2000, 1, 1, hour, 0, 0)
        .format('%p') ?? '').toUpperCase());
}

// Dates covering every weekday and month name, to size the date for the
// longest one.
function dateSamples() {
    const samples = [];
    for (let month = 1; month <= 12; month++) {
        for (let day = 22; day <= 31; day++) {
            const date = GLib.DateTime.new_local(2000, month, day, 12, 0, 0);
            if (date)
                samples.push(date.format(DATE_FORMAT) ?? '');
        }
    }
    return samples;
}

const most = (list, f) => Math.max(0, ...list.map(f));

// One half of a card. The content is a copy of the digits, taller than the
// card and centred on it, so the half shows only its part of the digits
// (clipped at the seam). Flaps are opaque so they hide the digits behind
// them while they flip.
function makeHalf(isTop, isFlap) {
    const actor = new St.Widget({clip_to_allocation: true, reactive: false});
    if (isFlap)
        actor.add_style_class_name('kitty-clock-flap');
    const content = new St.Widget({
        layout_manager: new Clutter.BinLayout(),
        reactive: false,
    });
    const label = new St.Label({
        style_class: 'kitty-clock-digits',
        x_align: Clutter.ActorAlign.CENTER,
        y_align: Clutter.ActorAlign.CENTER,
        x_expand: true,
        y_expand: true,
        reactive: false,
    });
    label.clutter_text.ellipsize = Pango.EllipsizeMode.NONE;
    content.add_child(label);
    actor.add_child(content);
    return {actor, content, label, isTop};
}

// A split-flap card: static top and bottom halves, plus two flaps that
// rotate over them when the value changes. It has no background of its own.
class FlipCard {
    constructor() {
        this.actor = new St.Widget({reactive: false});
        this._top = makeHalf(true, false);
        this._bottom = makeHalf(false, false);
        this._topFlap = makeHalf(true, true);
        this._bottomFlap = makeHalf(false, true);
        this._topFlap.actor.pivot_point = new Graphene.Point({x: 0.5, y: 1});
        this._bottomFlap.actor.pivot_point = new Graphene.Point({x: 0.5, y: 0});
        this._halves = [this._top, this._bottom, this._topFlap, this._bottomFlap];
        for (const half of this._halves)
            this.actor.add_child(half.actor);

        this._value = null;
        this._snap();
    }

    // `font` is in actor pixels; `fontCss` is the CSS font-size string.
    // `digitOffset` moves the digits so their ink is centred on the seam.
    setGeometry(width, height, font, fontCss, digitOffset, lineHeight) {
        this.actor.set_size(width, height);
        const seam = Math.max(2, Math.round(font * SEAM));
        const halfHeight = Math.floor((height - seam) / 2);
        const contentHeight = Math.max(2 * height, Math.ceil(lineHeight) + 2);
        for (const half of this._halves) {
            const y = half.isTop ? 0 : height - halfHeight;
            half.actor.set_position(0, y);
            half.actor.set_size(width, halfHeight);
            half.content.set_position(0, Math.round((height - contentHeight) / 2) - y);
            half.content.set_size(width, contentHeight);
            half.label.set_style(fontCss);
            half.label.translation_y = digitOffset;
        }
    }

    setValue(text) {
        if (text === this._value)
            return;

        const old = this._value;
        this._value = text;
        if (FLIP_ANIMATION && old !== null)
            this._flip(old, text);
        else
            this._snap();
    }

    // Show the current value with no flap in motion.
    _snap() {
        for (const flap of [this._topFlap, this._bottomFlap]) {
            flap.actor.remove_all_transitions();
            flap.actor.hide();
        }
        this._top.label.text = this._value ?? '';
        this._bottom.label.text = this._value ?? '';
    }

    async _flip(oldText, newText) {
        this._snap(); // finish any flip still in progress

        this._top.label.text = newText;     // revealed as the top flap falls
        this._bottom.label.text = oldText;  // covered when the bottom flap lands
        this._topFlap.label.text = oldText;
        this._bottomFlap.label.text = newText;

        // easeAsync(), unlike ease(), returns a promise; it rejects with
        // CANCELLED when the flip is interrupted.
        try {
            const topFlap = this._topFlap.actor;
            topFlap.rotation_angle_x = 0;
            topFlap.show();
            await topFlap.easeAsync({
                rotation_angle_x: -90,
                duration: FLIP_MS / 2,
                mode: Clutter.AnimationMode.EASE_IN_QUAD,
            });
            topFlap.hide();

            const bottomFlap = this._bottomFlap.actor;
            bottomFlap.rotation_angle_x = 90;
            bottomFlap.show();
            await bottomFlap.easeAsync({
                rotation_angle_x: 0,
                duration: FLIP_MS / 2,
                mode: Clutter.AnimationMode.EASE_OUT_QUAD,
            });
        } catch (e) {
            // Cancelled by a newer flip or by disable(): nothing left to do.
            if (!e.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED))
                logError(e, 'kitty-clock flip');
            return;
        }
        this._snap();
    }
}

export default class KittyClockExtension extends Extension {
    enable() {
        // The hours text the layout was made for: its width sets where the
        // minutes go.
        this._layoutHours = null;

        // Covers the primary monitor; everything is placed in _relayout().
        this._clock = new St.Widget({reactive: false});

        this._hours = new FlipCard();
        this._minutes = new FlipCard();
        this._clock.add_child(this._hours.actor);
        this._clock.add_child(this._minutes.actor);

        if (!USE_24_HOUR) {
            this._periodLabel = new St.Label({
                style_class: 'kitty-clock-period',
                reactive: false,
            });
            this._periodLabel.clutter_text.ellipsize = Pango.EllipsizeMode.NONE;
            this._clock.add_child(this._periodLabel);
        }

        if (SHOW_DATE) {
            // In a box, so the date stays centred whatever its length.
            this._dateBox = new St.Widget({
                layout_manager: new Clutter.BinLayout(),
                reactive: false,
            });
            this._dateLabel = new St.Label({
                style_class: 'kitty-clock-date',
                x_align: Clutter.ActorAlign.CENTER,
                x_expand: true,
                reactive: false,
            });
            this._dateLabel.clutter_text.ellipsize = Pango.EllipsizeMode.NONE;
            this._dateBox.add_child(this._dateLabel);
            this._clock.add_child(this._dateBox);
        }

        // Wallpaper layer: above the background image, below every window
        // (including the desktop-icons window). New wallpaper actors are
        // always inserted at the bottom of this group, so the clock stays
        // visible when the wallpaper or monitor layout changes.
        Main.layoutManager._backgroundGroup.add_child(this._clock);

        this._monitorsChangedId = Main.layoutManager.connect(
            'monitors-changed', () => this._relayout());
        // The usable area changes with the top bar and the dock.
        this._workareasChangedId = global.display.connect(
            'workareas-changed', () => this._relayout());

        this._tick();
        this._timeoutId = GLib.timeout_add_seconds(
            GLib.PRIORITY_DEFAULT, 1, () => this._tick());
        GLib.Source.set_name_by_id(this._timeoutId, '[kitty-clock] tick');
    }

    disable() {
        if (this._timeoutId) {
            GLib.source_remove(this._timeoutId);
            this._timeoutId = 0;
        }

        if (this._monitorsChangedId) {
            Main.layoutManager.disconnect(this._monitorsChangedId);
            this._monitorsChangedId = 0;
        }

        if (this._workareasChangedId) {
            global.display.disconnect(this._workareasChangedId);
            this._workareasChangedId = 0;
        }

        // Destroying the clock destroys every card, flap and label inside
        // it, and stops any flip in progress.
        this._clock?.destroy();
        this._clock = null;
        this._hours = null;
        this._minutes = null;
        this._periodLabel = null;
        this._dateBox = null;
        this._dateLabel = null;
        this._layoutHours = null;
    }

    _relayout() {
        const layoutManager = Main.layoutManager;
        const monitor = layoutManager.primaryMonitor;
        if (!monitor || this._layoutHours === null) {
            this._clock.hide();
            return;
        }
        this._clock.show();
        this._clock.set_position(monitor.x, monitor.y);
        this._clock.set_size(monitor.width, monitor.height);

        // St multiplies CSS px by the UI scale factor; actor sizes are not.
        const scale = St.ThemeContext.get_for_stage(global.stage).scale_factor;
        const fontCss = px => `font-size: ${(px / scale).toFixed(2)}px;`;

        // The usable box: the work area (no top bar or dock) minus a margin,
        // in monitor coordinates.
        const margin = Math.round(MARGIN * monitor.height);
        const wa = layoutManager.getWorkAreaForMonitor(layoutManager.primaryIndex);
        const left = wa.x - monitor.x + margin;
        const top = wa.y - monitor.y + margin;
        const right = wa.x - monitor.x + wa.width - margin;
        const bottom = wa.y - monitor.y + wa.height - margin;

        // The hours, AM/PM and date stay left of the keep-clear area; the
        // minutes stay above it.
        const [kx, ky, kw, kh] = KEEP_CLEAR;
        const keep = kw > 0 && kh > 0;
        const clearRight = keep ? Math.min(right, kx * monitor.width - margin) : right;
        const clearBottom = keep ? Math.min(bottom, ky * monitor.height - margin) : bottom;

        // Text metrics, as fractions of the font size, so any font fits.
        // Tops align on flat-topped digits (1, 4, 7); round ones overshoot a
        // little, as the font intends.
        const [digits, pair, flat, hoursText] = measure(this._clock,
            'kitty-clock-digits', ['0123456789', '00', '147', this._layoutHours]);
        const periods = this._periodLabel
            ? measure(this._clock, 'kitty-clock-period', periodNames()) : [];
        const dates = this._dateLabel
            ? measure(this._clock, 'kitty-clock-date', dateSamples()) : [];

        const pairWidth = pair.inkRight - pair.inkLeft;
        const inkHeight = digits.inkBottom - digits.inkTop;
        const ascent = m => m.baseline - m.inkTop;
        const descent = m => m.inkBottom - m.baseline;

        // AM/PM above the date, relative to the hours' font size.
        const hasFooter = periods.length + dates.length > 0;
        const footerHeight =
            (periods.length ? PERIOD_SIZE * (most(periods, ascent) + most(periods, descent)) : 0) +
            (dates.length ? DATE_SIZE * (most(dates, ascent) + most(dates, descent)) : 0) +
            (periods.length && dates.length ? PERIOD_GAP : 0);

        // Hours: as big as fits beside the keep-clear area, with room for the
        // minutes beside them and AM/PM and the date below. Sized for two
        // digits so the size never changes.
        const hoursFont = Math.min(
            (clearRight - left) / pairWidth,
            (right - left) / ((1 + MINUTES_SIZE) * pairWidth + DIGIT_GAP),
            (bottom - top) / (inkHeight + (hasFooter ? FOOTER_GAP + footerHeight : 0)));
        // Minutes: smaller, ending above the keep-clear area.
        const minutesFont = Math.min(MINUTES_SIZE * hoursFont, (clearBottom - top) / inkHeight);
        const periodFont = PERIOD_SIZE * hoursFont;

        // Hours and minutes in a row, tops aligned on the ink. The minutes
        // follow the hours' actual width (one or two digits).
        const hoursX = left - hoursText.inkLeft * hoursFont;
        const minutesX = left + (hoursText.inkRight - hoursText.inkLeft + DIGIT_GAP) * hoursFont -
            pair.inkLeft * minutesFont;

        const digitOffset = font => Math.round(font *
            (digits.height / 2 - (digits.inkTop + digits.inkBottom) / 2));
        const placeCard = (card, font, x, widthEm) => {
            const pad = Math.ceil(CARD_PAD * font);
            const height = Math.ceil(inkHeight * font) + 2 * pad;
            card.setGeometry(Math.round(widthEm * font), height, font,
                fontCss(font), digitOffset(font), digits.height * font);
            card.actor.set_position(Math.round(x),
                Math.round(top - (flat.inkTop - digits.inkTop) * font) - pad);
        };
        placeCard(this._hours, hoursFont, hoursX, hoursText.width);
        placeCard(this._minutes, minutesFont, minutesX, pair.width);

        // The date sits on the bottom margin, centred at DATE_CENTER; the
        // longest date must fit between the left margin and the keep-clear
        // area. AM/PM sits above it, at the hours' left edge.
        const dateCenter = DATE_CENTER * monitor.width;
        const dateHalfRoom = Math.max(1, Math.min(dateCenter - left, clearRight - dateCenter));
        let dateFont = DATE_SIZE * hoursFont;
        if (dates.length)
            dateFont = Math.min(dateFont, 2 * dateHalfRoom / most(dates, m => m.width));
        const dateBaseline = bottom - most(dates, descent) * dateFont;
        const periodBaseline = dates.length
            ? dateBaseline - most(dates, ascent) * dateFont - PERIOD_GAP * hoursFont
            : bottom - most(periods, descent) * periodFont;

        if (this._periodLabel) {
            this._periodLabel.set_style(fontCss(periodFont));
            this._periodLabel.set_position(
                Math.round(left - periods[0].inkLeft * periodFont),
                Math.round(periodBaseline - periods[0].baseline * periodFont));
        }
        if (this._dateLabel) {
            this._dateLabel.set_style(fontCss(dateFont));
            this._dateBox.set_position(Math.round(dateCenter - dateHalfRoom),
                Math.round(dateBaseline - dates[0].baseline * dateFont));
            this._dateBox.width = Math.round(2 * dateHalfRoom);
        }
    }

    _tick() {
        // Read the wall clock on every tick so the time never drifts.
        const now = GLib.DateTime.new_now_local();
        const hours = now.format(USE_24_HOUR ? '%H' : '%-I') ?? '';
        if (hours !== this._layoutHours) {
            // The hours' width may have changed (e.g. 9 -> 10): the minutes move.
            this._layoutHours = hours;
            this._relayout();
        }
        this._hours.setValue(hours);
        this._minutes.setValue(now.format('%M') ?? '');
        if (this._periodLabel)
            this._periodLabel.text = (now.format('%p') ?? '').toUpperCase();
        if (this._dateLabel)
            this._dateLabel.text = now.format(DATE_FORMAT) ?? '';
        return GLib.SOURCE_CONTINUE;
    }
}
