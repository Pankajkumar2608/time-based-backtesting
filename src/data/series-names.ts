/** Key under which the index used for expiry settlement is stored, next to the futures series. */
export function settlementSeries(underlying: string): string {
  return `${underlying}:INDEX`;
}
