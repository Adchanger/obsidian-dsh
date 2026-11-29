import type { UsageInfo } from './types';
import type { HistorySnapshot } from './history-client';

/** Optional facts stay unknown; zero is a valid reported measurement. */
export function mergeUsage(previous: UsageInfo = {}, update: UsageInfo): UsageInfo {
  return { ...previous, ...Object.fromEntries(Object.entries(update).filter(([key, value]) => key !== 'type' && value !== undefined)) };
}

export function historyUsage(snapshot: HistorySnapshot): UsageInfo {
  let info: UsageInfo = {};
  for (const event of snapshot.events) {
    const data = event.data as any;
    if (event.type === 'request/context') {
      info = mergeUsage(info, { provider: data.provider, model: data.model, size: data.contextWindow });
    }
    if (event.type === 'assistant/message' && data.usage) info.tokens = data.usage;
  }
  return info;
}
