const zeroDecimalCurrencies = new Set([
  'bif',
  'clp',
  'djf',
  'gnf',
  'jpy',
  'kmf',
  'krw',
  'mga',
  'pyg',
  'rwf',
  'vnd',
  'vuv',
  'xaf',
  'xof',
  'xpf',
])
const threeDecimalCurrencies = new Set(['bhd', 'jod', 'kwd', 'omr', 'tnd'])

export const minorUnitDigitsOf = (currency: string) => {
  const code = currency.toLowerCase()
  if (zeroDecimalCurrencies.has(code)) return 0
  if (threeDecimalCurrencies.has(code)) return 3
  return 2
}
