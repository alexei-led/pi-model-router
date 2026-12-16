import type { CacheEstimate, CacheLoss } from '../economics/cache';
import type { HorizonPrice, SwitchEstimate } from '../economics/horizon';
import type { CapabilityRating } from '../evidence/capability';
import type { RoutePair } from '../types';
import type { EngineDecision, EngineInput } from './selection';

/** Runtime only. Only `input` is the replay contract; model labels are for local display. */
export interface EngineSnapshot {
  input: EngineInput;
  result: EngineDecision;
  routes: readonly {
    id: string;
    pair: RoutePair;
    rating?: CapabilityRating | undefined;
    price?: HorizonPrice | undefined;
    comparison?: SwitchEstimate | undefined;
    cache?: CacheEstimate | undefined;
  }[];
  loss?: CacheLoss | undefined;
}
