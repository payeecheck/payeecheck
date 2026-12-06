// Every account address starts with 'G', so compare the 4 characters after it plus the last 4:
// what a wallet shows when it shortens an address (GABCD…WXYZ).
export function isLookalike(a: string, b: string): boolean {
  return a !== b && a.slice(1, 5) === b.slice(1, 5) && a.slice(-4) === b.slice(-4);
}
