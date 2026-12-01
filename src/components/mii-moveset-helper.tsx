"use client";

import { Check } from "lucide-react";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { MII_MOVESET_SLOTS, movesetFor, type MiiMovesetSlot } from "@/lib/mii-movesets";
import type { Lang } from "@/lib/i18n";
import { tr } from "@/lib/lang";

// A click-through table of a Mii's custom special moves. Each row is one slot
// (the order the code reads in) and each column is the digit that writes to it,
// so picking the moves a player actually uses builds the 4-digit code for them.
//
// The digit readout at the top mirrors the code entry modal behind this one, so
// every click is immediately visible as the code taking shape. Clicking the
// already-selected move is harmless — it just rewrites the same digit.
export function MiiMovesetHelperDialog({
  open,
  character,
  value,
  onSelect,
  onClose,
  readOnly = false,
  lang,
}: {
  open: boolean;
  character: string;
  value: string;
  onSelect?: (slotIndex: number, digit: number) => void;
  onClose: () => void;
  /** Renders the same table as a read-only view of an opponent's picks. */
  readOnly?: boolean;
  lang: Lang;
}) {
  const moveset = movesetFor(character);

  // Only a Mii pick opens this, but guarding keeps the component honest if a
  // future caller hands it something else.
  if (!moveset) return null;

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!next) onClose();
      }}
    >
      <DialogContent className="max-w-2xl">
        <DialogTitle>
          {readOnly
            ? tr(lang, {
                en: `${character} moveset`,
                es: `Moveset de ${character}`,
              })
            : tr(lang, {
                en: `${character} moveset helper`,
                es: `Ayuda de moveset de ${character}`,
              })}
        </DialogTitle>
        <DialogDescription className="mt-1">
          {readOnly
            ? tr(lang, {
                en: "Your opponent's selected specials are highlighted.",
                es: "Los especiales seleccionados por tu rival están resaltados.",
              })
            : tr(lang, {
                en: "Pick one move per slot. The code reads in slot order: neutral, side, up, down.",
                es: "Elige un movimiento por ranura. El código se lee en orden: neutral, lateral, ascendente, descendente.",
              })}
        </DialogDescription>

        <div className="mt-4 flex gap-2">
          {MII_MOVESET_SLOTS.map((slot, index) => {
            const digit = value[index];
            return (
              <div
                key={slot}
                className="min-w-0 flex-1 rounded-lg border border-border bg-muted/30 px-2 py-2 text-center"
              >
                <div className="text-[11px] font-medium text-muted-foreground">{slotLabel(slot, lang).short}</div>
                <div className="mt-0.5 text-lg font-semibold tabular-nums">{isDigit(digit) ? digit : "–"}</div>
              </div>
            );
          })}
        </div>

        <div className="mt-4 overflow-x-auto">
          <table className="w-full min-w-[34rem] border-collapse text-sm">
            <thead>
              <tr>
                <th className="border-b border-border px-2 py-2 text-left font-medium text-muted-foreground">
                  {tr(lang, { en: "Special", es: "Especial" })}
                </th>
                {[1, 2, 3].map((digit) => (
                  <th
                    key={digit}
                    className="border-b border-border px-2 py-2 text-center font-medium text-muted-foreground"
                  >
                    {digit}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {MII_MOVESET_SLOTS.map((slot, slotIndex) => {
                const selected = value[slotIndex];
                return (
                  <tr key={slot}>
                    <th scope="row" className="border-b border-border px-2 py-2 text-left font-medium">
                      {slotLabel(slot, lang).long}
                    </th>
                    {moveset[slot].map((move, moveIndex) => {
                      const digit = moveIndex + 1;
                      const isSelected = selected === String(digit);
                      const cell = (
                        <>
                          <span
                            className={`mt-0.5 flex size-4 shrink-0 items-center justify-center rounded-full border text-[10px] font-semibold ${
                              isSelected
                                ? "border-primary bg-primary text-primary-foreground"
                                : "border-border text-muted-foreground"
                            }`}
                          >
                            {isSelected ? <Check className="size-2.5" /> : digit}
                          </span>
                          <span className="min-w-0">{move}</span>
                          {readOnly && isSelected && (
                            <span className="sr-only">{tr(lang, { en: "selected", es: "seleccionado" })}</span>
                          )}
                        </>
                      );
                      const cellClass = `flex h-full w-full items-start gap-1.5 rounded-md px-2 py-1.5 text-left text-sm ${
                        isSelected ? "bg-primary/10 font-medium text-primary" : "text-foreground"
                      }`;
                      return (
                        <td key={move} className="border-b border-border p-1 align-top">
                          {readOnly || !onSelect ? (
                            <div className={cellClass}>{cell}</div>
                          ) : (
                            <button
                              type="button"
                              onClick={() => onSelect(slotIndex, digit)}
                              aria-pressed={isSelected}
                              className={`${cellClass} cursor-pointer outline-none transition-colors hover:bg-muted focus-visible:bg-muted`}
                            >
                              {cell}
                            </button>
                          )}
                        </td>
                      );
                    })}
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>

        <div className="mt-4 flex justify-end">
          <Button type="button" size="sm" onClick={onClose}>
            {readOnly ? tr(lang, { en: "Close", es: "Cerrar" }) : tr(lang, { en: "Done", es: "Listo" })}
          </Button>
        </div>
      </DialogContent>
    </Dialog>
  );
}

function isDigit(value: string | undefined): value is string {
  return value === "1" || value === "2" || value === "3";
}

function slotLabel(slot: MiiMovesetSlot, lang: Lang): { short: string; long: string } {
  switch (slot) {
    case "neutral":
      return {
        short: tr(lang, { en: "Neutral", es: "Neutral" }),
        long: tr(lang, { en: "Neutral special", es: "Especial neutral" }),
      };
    case "side":
      return {
        short: tr(lang, { en: "Side", es: "Lateral" }),
        long: tr(lang, { en: "Side special", es: "Especial lateral" }),
      };
    case "up":
      return {
        short: tr(lang, { en: "Up", es: "Arriba" }),
        long: tr(lang, { en: "Up special", es: "Especial ascendente" }),
      };
    case "down":
      return {
        short: tr(lang, { en: "Down", es: "Abajo" }),
        long: tr(lang, { en: "Down special", es: "Especial descendente" }),
      };
  }
}
