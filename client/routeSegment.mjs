// Keep content names and decoded route parameters inside one local URL segment.
export const routeSegment = value => encodeURIComponent(String(value ?? ''));
