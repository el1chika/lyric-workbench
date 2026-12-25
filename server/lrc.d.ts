export class LrcAlignmentError extends Error {}

export interface LrcMetadata {
  title?: string
  artist?: string
  bpm?: number
}

export function readLrcMetadata(source: string): LrcMetadata
export function parseLrc(
  source: string,
  translation?: string,
  parseHeader?: (text: string) => { autoKey?: string | null } | null
): {
  isLrc: boolean
  hasTiming: boolean
  metadata: LrcMetadata
  rows: { jp: string; cn: string; timestamp?: number }[]
  pairedCount: number
}
