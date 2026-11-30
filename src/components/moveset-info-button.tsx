"use client";

import { useState } from "react";
import { Info } from "lucide-react";
import { MiiMovesetHelperDialog } from "@/components/mii-moveset-helper";
import type { Lang } from "@/lib/i18n";
import { tr } from "@/lib/lang";

// The opponent's side of a Mii pick: a small info button that opens the same
// moveset table the picker uses, in read-only mode, with the opponent's chosen
// specials highlighted. Kept as a client component so the dialog's open state
// can live next to the server-rendered character label.
export function MovesetInfoButton({ character, moveset, lang }: { character: string; moveset: string; lang: Lang }) {
  const [open, setOpen] = useState(false);

  return (
    <>
      <button
        type="button"
        onClick={() => setOpen(true)}
        aria-haspopup="dialog"
        aria-label={tr(lang, {
          en: `View ${character} moveset`,
          es: `Ver moveset de ${character}`,
        })}
        title={tr(lang, { en: "View moveset", es: "Ver moveset" })}
        className="ml-1 inline-flex size-5 cursor-pointer items-center justify-center rounded-full align-[-0.25em] text-muted-foreground transition-colors hover:bg-muted hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
      >
        <Info className="size-3.5" aria-hidden />
      </button>
      <MiiMovesetHelperDialog
        open={open}
        character={character}
        value={moveset}
        onClose={() => setOpen(false)}
        readOnly
        lang={lang}
      />
    </>
  );
}
