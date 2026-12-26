export type DelayReason =
  | 'PAYMENT_PENDING' | 'RESTAURANT_NOT_ACCEPTING' | 'RESTAURANT_PREPARING_SLOW'
  | 'NO_RIDER_AVAILABLE' | 'RIDER_SLOW_TO_PICKUP' | 'DELIVERY_SLOW' | 'ON_TIME' | 'NOT_ACTIVE';

// Minutes an order may sit in each stage before it counts as late.
const LIMITS = { PLACED: 5, ACCEPTED: 25, READY_NO_RIDER: 3, READY_WITH_RIDER: 10, PICKED_UP: 40 };

// Rule-based on purpose: ops gets a stable, explainable label, never an LLM guess.
export function classifyDelay(o: { status: string; paid: boolean; has_rider: boolean; minutes_in_stage: number }) {
  let reason: DelayReason, limit: number;
  if (o.status === 'PLACED') [reason, limit] = [o.paid ? 'RESTAURANT_NOT_ACCEPTING' : 'PAYMENT_PENDING', LIMITS.PLACED];
  else if (o.status === 'ACCEPTED') [reason, limit] = ['RESTAURANT_PREPARING_SLOW', LIMITS.ACCEPTED];
  else if (o.status === 'READY') [reason, limit] = o.has_rider ? ['RIDER_SLOW_TO_PICKUP', LIMITS.READY_WITH_RIDER] : ['NO_RIDER_AVAILABLE', LIMITS.READY_NO_RIDER];
  else if (o.status === 'PICKED_UP') [reason, limit] = ['DELIVERY_SLOW', LIMITS.PICKED_UP];
  else return { late: false, reason: 'NOT_ACTIVE' as DelayReason, minutes_in_stage: o.minutes_in_stage, threshold_minutes: null };
  const late = o.minutes_in_stage > limit;
  return { late, reason: late ? reason : ('ON_TIME' as DelayReason), minutes_in_stage: o.minutes_in_stage, threshold_minutes: limit };
}
