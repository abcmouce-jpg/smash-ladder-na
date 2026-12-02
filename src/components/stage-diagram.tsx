import { cn } from "@/lib/utils";

// Line-art stand-ins for the stage art while official art is unavailable.
//
// The body outlines are the in-game floor collision polygons (from TournaMeta's
// extracted stage data); the platforms are the soft-platform spans. Everything
// is drawn at one uniform scale so stages keep their real relative widths:
// 160u for Battlefield / Small Battlefield / Final Destination / Hollow Bastion,
// 165u for Town and City, 188u for Pokemon Stadium 2, 139u for Smashville.
//
// Structures that run off the bottom of a stage are pre-clipped at y = -62.5
// (the bottom of the viewBox): Kalos' hall walls reach -200 in the data and
// Pokemon Stadium 2's support pillar reaches -142, so both read as continuing
// downward. Pokemon Stadium 2's pillar is spliced into its floor polygon as a
// single path; two abutting fills would leave an anti-aliasing hairline.
const VIEW_W = 200;
const VIEW_H = 116;
const CX = 100;
const BASE = 66;
const SCALE = 0.8;

type Point = readonly [x: number, y: number];
type Platform = { readonly x0: number; x1: number; y: number };
type StageShape = { readonly body: readonly Point[]; readonly platforms: readonly Platform[] };

const round = (n: number) => Math.round(n * 100) / 100;
const px = (u: number) => round(CX + u * SCALE);
const py = (v: number) => round(BASE - v * SCALE);

const STAGE_SHAPES: Record<string, StageShape> = {
  Battlefield: {
    body: [
      [41.42, -40.12],
      [-41.4, -40.1],
      [-64.39, -25.11],
      [-79.99, -8.32],
      [-79.99, 0],
      [-74.99, 0],
      [74.99, 0],
      [79.99, 0],
      [79.99, -8.32],
      [64.39, -25.1],
      [41.42, -40.12],
    ],
    platforms: [
      { x0: -59.42, x1: -24.79, y: 24.12 },
      { x0: -17.32, x1: 17.32, y: 47.19 },
      { x0: 24.79, x1: 59.42, y: 24.12 },
    ],
  },
  "Small Battlefield": {
    body: [
      [41.42, -40.12],
      [-41.4, -40.1],
      [-64.39, -25.11],
      [-79.99, -8.32],
      [-79.99, 0],
      [-74.99, 0],
      [74.99, 0],
      [79.99, 0],
      [79.99, -8.32],
      [64.39, -25.1],
      [41.42, -40.12],
    ],
    platforms: [
      { x0: -57.53, x1: -22.89, y: 24.12 },
      { x0: 22.68, x1: 57.32, y: 24.12 },
    ],
  },
  "Pokémon Stadium 2": {
    body: [
      [-39.08, -22.11],
      [-68.78, -22.11],
      [-89.73, -14.28],
      [-93.78, -2.04],
      [-93.78, 0],
      [-84.33, 0],
      [84.33, 0],
      [93.78, 0],
      [93.78, -2.04],
      [89.73, -14.28],
      [68.78, -22.11],
      [39.08, -22.11],
      [31.52, -41.11],
      [16.77, -42.58],
      [16.77, -62.5],
      [-16.77, -62.5],
      [-16.77, -42.58],
      [-31.52, -41.11],
    ],
    platforms: [
      { x0: -56.13, x1: -25.16, y: 27.07 },
      { x0: 25.16, x1: 56.13, y: 27.07 },
    ],
  },
  Smashville: {
    body: [
      [62.49, -14.03],
      [45.25, -20.48],
      [-44.05, -20.48],
      [-55.45, -16.21],
      [-61.73, -9.96],
      [-69.05, -2.4],
      [-69.05, 0.1],
      [-64.05, 0.1],
      [-36.23, 0.1],
      [0, 0.1],
      [36.16, 0.1],
      [65.25, 0.1],
      [70.25, 0.1],
      [70.25, -2.4],
      [66.01, -9.97],
      [62.49, -14.03],
    ],
    // Hazards off pins the platform to the centre.
    platforms: [{ x0: -23.84, x1: 23.84, y: 28.8 }],
  },
  "Town and City": {
    body: [
      [0, -23.53],
      [-56.78, -23.53],
      [-71, -18.22],
      [-81.78, -4.5],
      [-81.78, 0],
      [-76.78, 0],
      [78.22, 0],
      [83.22, 0],
      [83.22, -3.32],
      [70.69, -18.87],
      [58.22, -23.53],
      [0, -23.53],
    ],
    platforms: [
      { x0: -19.25, x1: 19.25, y: 27.52 },
      { x0: -98.52, x1: -60.02, y: 41.54 },
      { x0: 60.56, x1: 99.06, y: 41.54 },
    ],
  },
  "Hollow Bastion": {
    body: [
      [41.42, -40.12],
      [-41.4, -40.1],
      [-64.39, -25],
      [-80, -8.32],
      [-80, 0],
      [-74.99, 0],
      [-47.84, 0],
      [-22.64, 0],
      [22.56, 0],
      [47.83, 0],
      [75, 0],
      [80, 0],
      [80, -8.32],
      [64.39, -25],
      [41.42, -40.12],
    ],
    platforms: [{ x0: -24, x1: 24, y: 25 }],
  },
  "Kalos Pokémon League": {
    body: [
      [-80, -62.5],
      [-80, 0],
      [-75, 0],
      [75, 0],
      [80, 0],
      [80, -62.5],
    ],
    platforms: [
      { x0: -97.17, x1: -62.17, y: 30 },
      { x0: 62.17, x1: 97.17, y: 30 },
    ],
  },
  "Final Destination": {
    body: [
      [41.42, -40.11],
      [-41.4, -40.09],
      [-64.39, -25.11],
      [-80, -8.32],
      [-80, 0],
      [-74.99, 0],
      [74.99, 0],
      [79.99, 0],
      [80, -8.31],
      [64.39, -25.1],
      [41.42, -40.11],
    ],
    platforms: [],
  },
};

const bodyPath = (points: readonly Point[]) => `M ${points.map(([u, v]) => `${px(u)} ${py(v)}`).join(" L ")} Z`;

/**
 * A stage's layout as inline line art. Colours inherit from `currentColor`, so
 * callers control contrast with a text colour. Decorative: the stage name is
 * always rendered as text alongside it.
 */
export function StageDiagram({ stage, className }: { stage: string; className?: string }) {
  const shape = STAGE_SHAPES[stage];
  if (!shape) return null;

  // The wrapper takes the caller's positioning classes; the inner svg uses
  // `size-full` so it fills that box. The `size-` class is also what exempts it
  // from Button's `[&_svg:not([class*='size-'])]:size-3.5` icon sizing.
  return (
    <div className={cn("pointer-events-none", className)}>
      <svg
        viewBox={`0 0 ${VIEW_W} ${VIEW_H}`}
        preserveAspectRatio="xMidYMid meet"
        fill="none"
        aria-hidden="true"
        className="size-full"
      >
        <path d={bodyPath(shape.body)} fill="currentColor" />
        <g stroke="currentColor" strokeWidth={5} strokeLinecap="round">
          {shape.platforms.map((p) => (
            <line key={`${p.x0}-${p.x1}-${p.y}`} x1={px(p.x0)} y1={py(p.y)} x2={px(p.x1)} y2={py(p.y)} />
          ))}
        </g>
      </svg>
    </div>
  );
}
