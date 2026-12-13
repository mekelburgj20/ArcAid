import ChipDetail from './ChipDetail';
import { FileCheck, LogOut, Moon, ShieldAlert, ShieldCheck } from 'lucide-react';
import type { IntegrityChipSpec, QuitLabelSpec, SignedLabelSpec } from '../lib/integrityBadge';
import type { MidnightLabelSpec } from '../lib/midnight';

/**
 * The integrity chip (v2.166.0, ADR 0027) â sits beside the WITNESSED badge on
 * a board row and says what Castcade measured about that score against the
 * tournament's conditions. Same chip shape as `WitnessedChip` in
 * `ProvenanceTags.tsx`: green for a pass, amber for a flag.
 *
 * Amber, not red, on purpose: a flag is a measurement a human may want to look
 * at, not a verdict on the player. The score is still on the board (badge,
 * never gate) and the tooltip carries the reasons.
 */
const BASE =
    'inline-flex items-center gap-0.5 text-[10px] px-1.5 py-0.5 rounded font-display tracking-wide';
const TONE: Record<IntegrityChipSpec['tone'], string> = {
    pass: 'bg-emerald-500/10 text-emerald-400',
    flagged: 'bg-amber-500/10 text-amber-400',
};

export default function IntegrityChip({ chip, className = '' }: { chip: IntegrityChipSpec | null; className?: string }) {
    if (!chip) return null;
    const Icon = chip.tone === 'pass' ? ShieldCheck : ShieldAlert;
    return (
        <ChipDetail
            className={`${BASE} ${TONE[chip.tone]} ${className}`}
            testId={`integrity-chip-${chip.tone}`}
            heading={chip.label}
            detail={chip.reasons ?? chip.title}
            label="Integrity"
        >
            <Icon size={10} aria-hidden="true" className="shrink-0" />
            {chip.label}
        </ChipDetail>
    );
}

/**
 * The quit chip (v2.189.0, W49) — "Quit on ball 2" / "Quit". Neutral on
 * purpose (muted theme tokens, not the flagged amber): a quit game still
 * counts, so this is a fact about how the game ended, not a warning.
 */
export function QuitChip({ quit, className = '' }: { quit: QuitLabelSpec | null; className?: string }) {
    if (!quit) return null;
    return (
        <ChipDetail
            className={`${BASE} bg-raised text-muted ${className}`}
            testId="quit-chip"
            heading={quit.label}
            detail={quit.title}
            label="How it ended"
        >
            <LogOut size={10} aria-hidden="true" className="shrink-0" />
            {quit.label}
        </ChipDetail>
    );
}

/**
 * The midnight chip (W123) - "Midnight Madness" / "In play at midnight". A
 * chip of its own, not the Flagged one: a cabinet has no verdict, and this is
 * a fact about the game, not a ruling. Purple, because no verdict is. It may
 * wrap: on a phone a chip that cannot runs under the row's score.
 */
export function MidnightChip({ midnight, className = '', testId = 'midnight-chip' }: {
    midnight: MidnightLabelSpec | null; className?: string; testId?: string;
}) {
    if (!midnight) return null;
    return (
        <ChipDetail
            className={`inline-flex items-center gap-1 text-xs px-1.5 py-0.5 rounded font-display tracking-wide bg-neon-purple/10 text-neon-purple ${className}`}
            testId={testId}
            heading={midnight.label}
            detail={midnight.title}
            label="Midnight Madness"
        >
            <Moon size={12} aria-hidden="true" className="shrink-0" />
            {midnight.label}
        </ChipDetail>
    );
}

/**
 * The launcher-signed chip (W72, v2.205.0) - "Launcher-signed". The launcher's
 * own record of the game carried a valid signature and matched the score. It
 * is ADDITIVE: drawn beside the integrity chip, never instead of it, and it
 * says nothing about the table or its settings (the tooltip says so).
 */
export function SignedChip({ signed, className = '' }: { signed: SignedLabelSpec | null; className?: string }) {
    if (!signed) return null;
    return (
        <ChipDetail
            className={`${BASE} bg-neon-cyan/10 text-neon-cyan ${className}`}
            testId="signed-chip"
            heading={signed.label}
            detail={signed.title}
            label="Launcher record"
        >
            <FileCheck size={10} aria-hidden="true" className="shrink-0" />
            {signed.label}
        </ChipDetail>
    );
}
