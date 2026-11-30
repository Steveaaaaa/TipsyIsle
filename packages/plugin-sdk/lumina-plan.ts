import type { ImageModelRequest } from './director';
import type { ContentMode } from './lumina-content';
import type { FrameReferencePlan } from './lumina-combo';

export const ratings = ['safe', 'suggestive', 'explicit'] as const;
export type Rating = typeof ratings[number];
export function permitsRating(mode: ContentMode, rating?: Rating) {
    return mode === 'nsfw' || rating === 'safe' || (mode === 'suggestive' && rating === 'suggestive');
}
export interface LuminaFrame { index: number; anchor: string; rating?: Rating; paragraph?: number; group?: string; state: 'queued' | 'standby' | 'invalid'; reason?: string; request?: ImageModelRequest; referencePlan?: FrameReferencePlan }
export interface LuminaPlan { revision: string; profile: string; providerKind?: string; model: string; style: string; warnings: string[]; frames: LuminaFrame[] }
