// The Nintendo character art in public/characters. It was switched off on
// 2026-11-26 to test whether hosting it was what kept AdSense from approving
// the site, and the test came back negative: the 12-04 decision judged a crawl
// taken with the art already hidden and rejected the site anyway, and the
// thirteenth rejection on 12-13 did the same. Hiding it bought nothing, so the
// icons are back.
//
// This flag was never a ruling on whether hosting ripped first-party assets is
// safe. That exposure runs through Nintendo, not Google, and it is the same
// today as it was before 11-26 — turning the flag back on restores the risk
// that was always there rather than adding a new one.
export const SHOW_GAME_ART = true;
