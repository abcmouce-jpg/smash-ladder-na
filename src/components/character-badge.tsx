import { characterAbbreviation } from "@/lib/character-abbreviations";
import { characterBadgePalette, readableTextColor } from "@/lib/character-colors";

// The short-label circle a fighter falls back to when there is no stock icon
// (see CharacterIcon). Primary fills the circle, the accent fills the circular
// segment under a horizontal chord at the bottom, and the label sits on the
// primary above the chord rather than straddling two colors. Labels are 1-3
// characters (see character-abbreviations), so the type scales down as the
// label gets longer to keep it inside the circle.
export function CharacterBadge({
  name,
  size = 24,
  className = "",
  title,
  decorative = true,
}: {
  name: string;
  size?: number;
  className?: string;
  title?: string;
  decorative?: boolean;
}) {
  const { primary, accent } = characterBadgePalette(name);
  const label = characterAbbreviation(name);
  const em = label.length >= 3 ? 0.32 : label.length === 2 ? 0.4 : 0.48;
  // 30% of the diameter keeps the segment legible even at 16px.
  const chord = Math.max(2, Math.round(size * 0.3));

  return (
    <span
      className={`inline-flex shrink-0 items-center justify-center rounded-full font-semibold leading-none ${className}`}
      style={{
        width: size,
        height: size,
        fontSize: Math.round(size * em * 100) / 100,
        letterSpacing: label.length >= 3 ? "-0.04em" : undefined,
        color: readableTextColor(primary),
        backgroundColor: primary,
        // A horizontal band clipped by the circle's border-radius: the clip
        // turns its top edge into a chord of the circle, no SVG needed.
        backgroundImage: `linear-gradient(to top, ${accent} 0 ${chord}px, transparent ${chord}px)`,
        // Lifts the label clear of the chord instead of letting it straddle
        // the color change.
        paddingBottom: Math.round(chord * 0.55),
      }}
      title={title}
      aria-hidden={decorative ? "true" : undefined}
    >
      {label}
    </span>
  );
}
