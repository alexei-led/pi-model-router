import type { ClassifierDiagnostics, RouterConfig } from '../types';

const MAX_IDENTITIES = 64;
const FAILURE_LIMIT = 3;
const COOLDOWN_MS = 30_000;

interface CircuitState {
  failures: number;
  until: number;
  probing: boolean;
  completed: number;
}

const transient = ({ outcome, httpStatus }: ClassifierDiagnostics) =>
  outcome === 'network-error' ||
  outcome === 'deadline' ||
  (outcome === 'http-error' &&
    httpStatus !== undefined &&
    (httpStatus === 408 ||
      httpStatus === 429 ||
      (httpStatus >= 500 && httpStatus < 600)));

/** One instance per native provider runtime. A probe is an ordinary authorized call. */
export const createClassifierCircuit = () => {
  const states = new Map<string, CircuitState>();
  let activeConfig: RouterConfig | undefined;
  let sequence = 0;
  return {
    reset: () => {
      states.clear();
      activeConfig = undefined;
    },
    begin: (config: RouterConfig, identity: string, now: () => number) => {
      if (activeConfig !== config) {
        states.clear();
        activeConfig = config;
      }
      const state = states.get(identity) ?? {
        failures: 0,
        until: 0,
        probing: false,
        completed: 0,
      };
      if (state.probing || state.until > now()) return undefined;
      state.probing = state.failures >= FAILURE_LIMIT;
      // No delayed pre-cooldown operation may release a probe lease.
      if (state.probing) state.completed = sequence;
      const operation = ++sequence;
      states.delete(identity);
      states.set(identity, state);
      const oldest = states.keys().next().value;
      if (states.size > MAX_IDENTITIES && oldest !== undefined)
        states.delete(oldest);

      return (diagnostics: ClassifierDiagnostics | undefined) => {
        // Reset, eviction or a newer completion invalidates older leases.
        if (states.get(identity) !== state || operation <= state.completed)
          return;
        state.probing = false;
        if (!diagnostics || diagnostics.outcome === 'cancelled') return;
        state.completed = operation;
        if (transient(diagnostics)) {
          state.failures = Math.min(FAILURE_LIMIT, state.failures + 1);
          if (state.failures === FAILURE_LIMIT)
            state.until = now() + COOLDOWN_MS;
        } else states.delete(identity);
      };
    },
  };
};

export interface ClassifierCircuitScope {
  breaker: ReturnType<typeof createClassifierCircuit>;
  profileName: string;
  config: RouterConfig;
  /** Check the request epoch, branch and current approval before dispatch and completion. */
  isCurrent: () => boolean;
}
