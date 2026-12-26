/** A day as YYYY-MM-DD on the user's own calendar (toISOString gives the UTC day: tomorrow's or yesterday's, for hours). */
export function localDay(d: Date = new Date()): string {
  const two = (n: number): string => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())}`
}
