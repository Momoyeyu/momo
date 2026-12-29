import type {AttentionState} from '../services/meetingClient';

/** Only a trusted meeting snapshot can put local input behind a mobile turn.
 * A foreground meeting may also be using an IM tool without changing source. */
export function phoneSource(activity: AttentionState['activity']) {
  if (!activity || activity.source === 'virtual') return undefined;
  const source = activity.source === 'meeting' ? activity.toolSource : activity.source;
  return source && source !== 'meeting' && source !== 'virtual' ? source : undefined;
}
