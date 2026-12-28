import type { Decision } from '../domain/policy.js';
import type { ConfirmResolution, DecisionVia } from '../domain/records.js';
import { confirmOnTty, type TtyOpener } from '../infra/tty-confirm.js';

export interface ResolvedConfirm {
  action: 'forward' | 'block';
  via: DecisionVia;
  confirmResolution?: ConfirmResolution;
}

export async function resolveConfirm(
  decision: Decision,
  options: {
    prompt: string;
    timeoutMs: number;
    ttyEnabled: boolean;
    openTty?: TtyOpener;
  },
): Promise<ResolvedConfirm> {
  if (decision.effect !== 'confirm') {
    return { action: decision.action, via: decision.via };
  }
  if (decision.action === 'forward') {
    return { action: 'forward', via: decision.via, confirmResolution: 'approved' };
  }
  if (!options.ttyEnabled) {
    return { action: 'block', via: decision.via, confirmResolution: 'disabled' };
  }

  let result: Awaited<ReturnType<typeof confirmOnTty>>;
  try {
    result = await confirmOnTty(options.prompt, options.timeoutMs, options.openTty);
  } catch {
    result = 'unavailable';
  }

  if (result === 'yes') {
    return { action: 'forward', via: 'tty', confirmResolution: 'approved' };
  }
  if (result === 'timeout') {
    return { action: 'block', via: decision.via, confirmResolution: 'timeout' };
  }
  if (result === 'no') {
    return { action: 'block', via: decision.via, confirmResolution: 'declined' };
  }
  return { action: 'block', via: decision.via, confirmResolution: 'unavailable' };
}
