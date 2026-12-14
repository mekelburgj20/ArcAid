/**
 * C25: the link lists of a catalogue game (`table_download_urls`,
 * `tutorial_urls`, `rules_urls`), where every entry says which source listed it
 * (`source`), so a sync can replace its own entries and leave everyone else's.
 */
export interface CatalogueLink {
    url?: string;
    youtubeId?: string;
    format?: string;
    /** The importer that listed it. Absent on entries stored before C25. */
    source?: string;
}

/** Who listed an entry. The Wizard's downloads said so before C25 (`format: 'wizard'`). */
export function linkSource(link: CatalogueLink): string | null {
    return link.source ?? (link.format === 'wizard' ? 'wizard' : null);
}

/** What an entry points at. VPS names a video by its YouTube id alone, the Wizard by its address too. */
function linkKey(link: CatalogueLink): string | null {
    return link.youtubeId ? `yt:${link.youtubeId}` : link.url || null;
}

function sameLink(a: CatalogueLink, b: CatalogueLink): boolean {
    const key = linkKey(a);
    return key !== null && key === linkKey(b);
}

export function parseLinks(json: string | null | undefined): CatalogueLink[] {
    return json ? JSON.parse(json) as CatalogueLink[] : [];
}

export function storeLinks(links: CatalogueLink[]): string | null {
    return links.length > 0 ? JSON.stringify(links) : null;
}

/** `links` with the source that listed them. */
export function labelLinks<T extends CatalogueLink>(links: T[], source: string | null | undefined): T[] {
    return source ? links.map(x => linkSource(x) === source ? x : { ...x, source }) : links;
}

/** Adds what the list does not hold yet. Two sources listing one link each keep their entry. */
export function addLinks(json: string | null | undefined, links: CatalogueLink[]): string | null {
    const out = parseLinks(json);
    for (const link of links) {
        const held = out.some(x => sameLink(x, link)
            && (!linkSource(x) || !linkSource(link) || linkSource(x) === linkSource(link)));
        if (!held) out.push(link);
    }
    return storeLinks(out);
}

/**
 * `source`'s whole list replaces what it listed before. An entry with no source
 * becomes `source`'s when `source` lists it. One it does not list goes with a
 * replace by the source that imported the game (`owns`), as it always has,
 * except on the Wizard's games: there it may be VPS's, so it stays.
 */
export function replaceLinks(
    json: string | null | undefined, links: CatalogueLink[], source: string, owns: boolean,
): string | null {
    const held = parseLinks(json);
    const goes = (x: CatalogueLink) => {
        const listedBy = linkSource(x);
        return listedBy ? listedBy === source : links.some(l => sameLink(l, x)) || (owns && source !== 'wizard');
    };
    const at = held.findIndex(goes);
    const out = held.filter(x => !goes(x));
    out.splice(at >= 0 ? at : owns ? 0 : out.length, 0, ...labelLinks(links, source));
    return storeLinks(out);
}

/** For showing: a link two sources list, once. */
export function distinctLinks<T extends CatalogueLink>(links: T[]): T[] {
    return links.filter((x, i) => !links.slice(0, i).some(y => sameLink(x, y) && linkSource(x) !== linkSource(y)));
}
