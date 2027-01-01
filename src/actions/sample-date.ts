// The day Sentinly puts in a form. Apps refuse a booking or a due date in the past, so it's never a fixed one.
const DAYS_ON = 300;

/** About ten months after `now`: a config it was written to keeps working for a while, and a form that only looks a year ahead takes it. */
export const dayAfter = (now: number): string => new Date(now + DAYS_ON * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);

export const SAMPLE_DAY = dayAfter(Date.now());
export const SAMPLE_TIME = `${SAMPLE_DAY}T10:00:00Z`;
