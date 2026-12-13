import { useLayoutEffect, useRef, type CSSProperties, type ReactNode } from 'react';
import { CABINET_DMD_DOT_RECT, type CabinetFrameInput } from '../../lib/cabinetFrameTypes';
import { FitTitle } from './shared';
import { artStyle, nameOf } from './helpers';
import { registerFit } from './fit';
import { DMD_FOOT_TOP, DMD_HEAD_TOP, DMD_TITLE_BOTTOM } from './dmdLayout';

/**
 * The DMD pictures (1920x1200), ported from the Display Lab's studio.html. The
 * dot window is an empty framed box at CABINET_DMD_DOT_RECT: the cabinet draws
 * the live dots there (countdowns, tickers, the dot logo). `pair` has none.
 *
 * The cabinet's window hides the panel's top and bottom rows, so the header,
 * the dot window and the footer sit where `dmdLayout.ts` puts them (W145).
 */

const BADGE_SVG = '/aw-theme/assets/logo/arcaid-witness-badge.svg';

const R = CABINET_DMD_DOT_RECT;
const DotsBox = () => (
    <div className="cf-dots" data-testid="cf-dots" style={{ left: R.x, top: R.y, width: R.w, height: R.h }} />
);

function Head({ label, title, titleStyle }: { label: string; title: string; titleStyle?: CSSProperties }) {
    return (
        <div className="cf-dmd-head" style={{ top: DMD_HEAD_TOP }}>
            <FitTitle oneLine minScale={0.3} base="var(--aw-fs-label)" className="aw-label">{label}</FitTitle>
            <FitTitle
                className="aw-title cf-glass cf-dmd-title" base="calc(88 * var(--u))" style={titleStyle}
                minScale={0.3} maxLines={2} bottomLimit={DMD_TITLE_BOTTOM}
            >{title}</FitTitle>
        </div>
    );
}

/** A footer chip on one line; the footer scales its chips together (`--cf-foot-fit`). */
function Chip({ children, tone = '', loud = false }: { children: string; tone?: string; loud?: boolean }) {
    const base = loud ? 'calc(var(--aw-fs-chip) * 1.3)' : 'var(--aw-fs-chip)';
    return (
        <div className={`aw-chip ${tone}`.trim()} style={{ fontSize: `calc(${base} * var(--cf-foot-fit, 1))`, whiteSpace: 'nowrap' }}>
            {children}
        </div>
    );
}

const FOOT_MIN = 0.4;

/**
 * The footer row: its chips stay on one row inside the panel (never a second
 * row off the bottom) and shrink TOGETHER, so a long table name does not leave
 * a tiny chip beside a full-size one.
 */
function Foot({ children }: { children: ReactNode }) {
    const ref = useRef<HTMLDivElement>(null);
    useLayoutEffect(() => {
        const el = ref.current;
        if (!el) return;
        const fit = () => {
            for (let f = 1; ; f = Math.round((f - 0.04) * 100) / 100) {
                const k = Math.max(f, FOOT_MIN);
                el.style.setProperty('--cf-foot-fit', String(k));
                if (k === FOOT_MIN || el.scrollWidth <= el.clientWidth + 1) return;
            }
        };
        fit();
        const unregister = registerFit(fit);
        // The chip face loads late: measure again once the fonts are in.
        let live = true;
        void document.fonts?.ready?.then(() => { if (live) fit(); });
        return () => { live = false; unregister(); };
    }, [children]);
    return <div ref={ref} className="cf-dmd-foot" style={{ top: DMD_FOOT_TOP }}>{children}</div>;
}

function ArtBack({ artUrl }: { artUrl: string | null }) {
    return (
        <>
            <div className="cf-art" style={artStyle(artUrl)} />
            <div className="cf-scrim cf-scrim--dmd" />
        </>
    );
}

export default function Dmd({ input }: { input: CabinetFrameInput }) {
    switch (input.screen) {
        case 'card': {
            const d = input.data;
            const attempts = d.practice ? (d.attemptsText || 'PRACTICE') : d.attemptsText;
            return (
                <>
                    <ArtBack artUrl={d.artUrl} />
                    <Head label={`${d.roomName} · ${d.kindLabel}`} title={d.table} />
                    <DotsBox />
                    <Foot>
                        {attempts && <Chip tone="aw-chip--attention" loud={d.practice}>{attempts}</Chip>}
                        {d.endsText && <Chip tone="aw-chip--neutral">{d.endsText}</Chip>}
                    </Foot>
                </>
            );
        }
        case 'global': {
            const d = input.data;
            return (
                <>
                    <ArtBack artUrl={d.artUrl} />
                    <Head label="GLOBAL SCOREBOARD" title={d.table} />
                    <DotsBox />
                    <Foot><Chip>{d.playersText}</Chip></Foot>
                </>
            );
        }
        case 'event': {
            const d = input.data;
            return (
                <>
                    <ArtBack artUrl={d.artUrl} />
                    <Head label={d.eventName} title={d.roundLabel} titleStyle={{ color: 'var(--aw-pink)' }} />
                    <DotsBox />
                    <Foot>
                        <Chip>{d.table}</Chip>
                        {d.checkedIn && <Chip tone="aw-chip--neutral">YOU ARE CHECKED IN</Chip>}
                    </Foot>
                </>
            );
        }
        case 'standings': {
            const d = input.data;
            return (
                <>
                    <Head label={d.roomName} title={d.title} />
                    <DotsBox />
                    <Foot>
                        {d.footerRight && <Chip>{d.footerRight}</Chip>}
                        {d.subtitle && <Chip tone="aw-chip--neutral">{d.subtitle}</Chip>}
                    </Foot>
                </>
            );
        }
        case 'activity': {
            const d = input.data;
            const first = d.items[0];
            return (
                <>
                    <Head label={d.roomCountText} title="LATELY" />
                    <DotsBox />
                    <Foot>{first && <Chip tone="aw-chip--attention">{first.whenText}</Chip>}</Foot>
                </>
            );
        }
        case 'attract': {
            const d = input.data;
            return (
                <>
                    <div style={{ position: 'absolute', left: 0, right: 0, top: DMD_HEAD_TOP, display: 'flex', justifyContent: 'center', alignItems: 'center', gap: 36 }}>
                        <img src={BADGE_SVG} alt="" style={{ width: 220, height: 220 }} />
                        <div className="aw-brand" style={{ fontSize: 'calc(96 * var(--u))' }}>ARCAID<span className="aw-brand__sub">WITNESS</span></div>
                    </div>
                    <DotsBox />
                    <Foot>
                        <Chip>WITNESS ON</Chip>
                        {d.player && <Chip tone="aw-chip--neutral">{`PLAYING AS ${nameOf(d.player)}`}</Chip>}
                    </Foot>
                </>
            );
        }
        case 'pair': {
            const d = input.data;
            return (
                <div className="cf-center">
                    <div className="aw-label">PAIR THIS CABINET</div>
                    <div className="aw-score cf-pink" style={{ fontSize: 'calc(230 * var(--u))', lineHeight: 1.05, letterSpacing: '.06em' }}>{d.code}</div>
                    <div className="aw-body" style={{ marginTop: 24 }}>Type it at <b className="cf-cyan">arcaid.app/pair</b>, or scan the code above</div>
                </div>
            );
        }
        default: return null;
    }
}
