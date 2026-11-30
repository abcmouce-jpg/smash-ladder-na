"use client";

import { useState } from "react";
import { Table2 } from "lucide-react";
import { Dialog, DialogContent, DialogTitle, DialogDescription } from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { MiiMovesetHelperDialog } from "@/components/mii-moveset-helper";
import { MOVESET_PATTERN } from "@/lib/characters";
import { movesetFor } from "@/lib/mii-movesets";
import type { Lang } from "@/lib/i18n";
import { tr } from "@/lib/lang";

// Collects a Mii's 4-digit moveset (each digit 1-3) right after picking one
// of the 3 Mii characters. Validation is blocking, not keystroke-filtering:
// the input accepts anything, and an invalid value shows an inline error on
// confirm rather than silently rejecting characters as they're typed.
//
// A "Helper" button opens a table of the Mii's special moves; clicking a move
// writes its digit into the matching slot, so a player who knows their moves
// by name never has to translate them into numbers themselves.
//
// The caller is expected to mount this component keyed by `character` (or
// otherwise force a remount per pick) so `value`/`error` re-seed from
// `defaultValue` on every fresh open, without needing an effect to
// re-synchronize state.
export function MovesetDialog({
  open,
  character,
  defaultValue,
  onConfirm,
  onCancel,
  lang,
}: {
  open: boolean;
  character: string | null;
  defaultValue: string;
  onConfirm: (moveset: string) => void;
  onCancel: () => void;
  lang: Lang;
}) {
  const [value, setValue] = useState(defaultValue);
  const [error, setError] = useState<string | null>(null);
  const [helperOpen, setHelperOpen] = useState(false);
  const canShowHelper = character !== null && movesetFor(character) !== null;

  function handleConfirm() {
    if (!MOVESET_PATTERN.test(value)) {
      setError(
        tr(lang, {
          en: "Enter 4 digits, each 1-3 (e.g. 1221).",
          es: "Ingresa 4 dígitos, cada uno del 1 al 3 (ej: 1221).",
        }),
      );
      return;
    }
    onConfirm(value);
  }

  // Helper clicks write one slot at a time. Blank or out-of-range positions
  // become the default move (1), which is also the in-game default moveset, so
  // a half-finished code still reads as valid instead of failing on confirm.
  function handleSelectMove(slotIndex: number, digit: number) {
    const next: string[] = Array.from({ length: 4 }, (_, index) => {
      const current = value[index];
      return current === "1" || current === "2" || current === "3" ? current : "1";
    });
    next[slotIndex] = String(digit);
    setValue(next.join(""));
    setError(null);
  }

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!next) onCancel();
      }}
    >
      <DialogContent>
        <DialogTitle>
          {tr(lang, {
            en: `${character ?? ""} moveset`,
            es: `Moveset de ${character ?? ""}`,
          })}
        </DialogTitle>
        <DialogDescription className="mt-1">
          {tr(lang, {
            en: "Enter the custom moveset as 4 digits, each 1-3 (e.g. 1221). Not sure of the digits? Use the helper to pick moves by name. Your opponent will see it next to the character name.",
            es: "Ingresa el moveset personalizado como 4 dígitos, cada uno del 1 al 3 (ej: 1221). ¿No sabes los dígitos? Usa la ayuda para elegir los movimientos por nombre. Tu rival lo verá junto al nombre del personaje.",
          })}
        </DialogDescription>
        <div className="mt-3 flex items-center gap-2">
          <input
            autoFocus
            value={value}
            onChange={(e) => {
              setValue(e.target.value);
              setError(null);
            }}
            maxLength={4}
            inputMode="numeric"
            className="h-8 w-24 rounded-lg border border-border bg-transparent px-2.5 text-sm outline-none focus-visible:border-ring"
          />
          {canShowHelper && (
            <Button type="button" size="sm" variant="outline" onClick={() => setHelperOpen(true)}>
              <Table2 className="size-4" />
              {tr(lang, { en: "Helper", es: "Ayuda" })}
            </Button>
          )}
        </div>
        {error && <p className="mt-1 text-xs text-destructive">{error}</p>}
        <div className="mt-4 flex justify-end gap-2">
          <Button type="button" size="sm" variant="ghost" onClick={onCancel}>
            {tr(lang, { en: "Cancel", es: "Cancelar" })}
          </Button>
          <Button type="button" size="sm" onClick={handleConfirm}>
            {tr(lang, { en: "Confirm", es: "Confirmar" })}
          </Button>
        </div>
      </DialogContent>
      {character !== null && canShowHelper && (
        <MiiMovesetHelperDialog
          open={helperOpen}
          character={character}
          value={value}
          onSelect={handleSelectMove}
          onClose={() => setHelperOpen(false)}
          lang={lang}
        />
      )}
    </Dialog>
  );
}
