import Image from "next/image";
import { characterIconSlug } from "@/lib/character-icons";
import { CharacterBadge } from "@/components/character-badge";

export function CharacterIcon({
  name,
  size = 24,
  className = "",
}: {
  name: string;
  size?: number;
  className?: string;
}) {
  const slug = characterIconSlug(name);
  if (slug) {
    return (
      <Image
        src={`/characters/${slug}.png`}
        alt={name}
        title={name}
        width={size}
        height={size}
        className={`shrink-0 rounded-full ${className}`}
      />
    );
  }

  return <CharacterBadge name={name} size={size} className={className} title={name} />;
}
