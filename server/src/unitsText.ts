/**
 * A count of units (shares, coins, cuotas) in a server message, to the places it is stored with: a
 * running sum carries float noise past them.
 */
export function unitsText(units: number, decimals: 4 | 8 | 9): string {
  return units.toFixed(decimals).replace(/\.?0+$/, "");
}
