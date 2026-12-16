import { useCallback, useEffect, useRef, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { consumeResume, findResume, onResumedScore, RESUME_PARAM, type SubmissionResume } from '../lib/submissionResume';

/**
 * B52 - the score form this page load came back for (`lib/submissionResume`),
 * or null. It is there on the first render, so a page that opens a form of its
 * own opens this one instead. The marker leaves the address at once.
 */
export function useSubmissionResume(): { resume: SubmissionResume | null; done: () => void } {
    const [params, setParams] = useSearchParams();
    const marker = params.get(RESUME_PARAM);
    const [resume, setResume] = useState(() => findResume(marker));

    // Keyed on every change of the address: a page that writes its own filters
    // in the same moment can put the marker back.
    useEffect(() => {
        if (marker === null) return;
        consumeResume(marker);
        const next = new URLSearchParams(params);
        next.delete(RESUME_PARAM);
        setParams(next, { replace: true });
    }, [marker, params, setParams]);

    return { resume, done: useCallback(() => setResume(null), []) };
}

/** Read the board again after a score went in from a form the page itself did not open. */
export function useReloadOnResumedScore(reload: () => void): void {
    const latest = useRef(reload);
    useEffect(() => { latest.current = reload; });
    useEffect(() => onResumedScore(() => latest.current()), []);
}
