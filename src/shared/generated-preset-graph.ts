export const ANIME4K_MODES = ["A","B","C","AA","BB","CA"] as const;
export type Anime4KMode = (typeof ANIME4K_MODES)[number];

export const PRESET_GRAPH_IDS = ["A","B","C","AA","BB","CA","AA_FAST","BB_FAST","CA_FAST"] as const;
export type PresetGraphId = (typeof PRESET_GRAPH_IDS)[number];

export const QUALITY_TIERS = ["M","VL","UL"] as const;
export type QualityTier = (typeof QUALITY_TIERS)[number];

export type PresetStep = 'ClampHighlights' | 'Restore' | 'RestoreSoft' | 'Upscale' | 'DenoiseUpscale';

export const OFFICIAL_PRESET_GRAPHS = {
  "A": [
    "ClampHighlights",
    "Restore",
    "Upscale"
  ],
  "B": [
    "ClampHighlights",
    "RestoreSoft",
    "Upscale"
  ],
  "C": [
    "ClampHighlights",
    "DenoiseUpscale"
  ],
  "AA": [
    "ClampHighlights",
    "Restore",
    "Upscale",
    "Restore",
    "Upscale"
  ],
  "BB": [
    "ClampHighlights",
    "RestoreSoft",
    "Upscale",
    "RestoreSoft",
    "Upscale"
  ],
  "CA": [
    "ClampHighlights",
    "DenoiseUpscale",
    "Restore",
    "Upscale"
  ],
  "AA_FAST": [
    "ClampHighlights",
    "Restore",
    "Upscale",
    "Restore",
    "Upscale"
  ],
  "BB_FAST": [
    "ClampHighlights",
    "RestoreSoft",
    "Upscale",
    "RestoreSoft",
    "Upscale"
  ],
  "CA_FAST": [
    "ClampHighlights",
    "DenoiseUpscale",
    "Restore",
    "Upscale"
  ]
} as const satisfies Record<PresetGraphId, readonly PresetStep[]>;
