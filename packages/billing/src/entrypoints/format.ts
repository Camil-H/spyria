import type { Offer } from '../domain/offers.ts'

export const priceLabelOf = ({ unitAmount, currency, interval }: Offer) =>
  `${new Intl.NumberFormat(undefined, { style: 'currency', currency: currency.toUpperCase() }).format(unitAmount / 100)} a seat a ${interval}`

export const dateLabelOf = (instant: string) => new Date(instant).toLocaleDateString(undefined, { dateStyle: 'medium' })

export const deadlineLabelOf = (instant: string) =>
  new Date(instant).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' })

export const seatsLabelOf = (seats: number) => `${seats} seat${seats === 1 ? '' : 's'}`

export const starterStopsText =
  "On the free plan, members beyond 5 keep their access but nobody else joins, external guests lose access, tool servers beyond 5 and custom roles stay but none can be added, and runtime hosts stop: hosts Spyria created keep their disks for 30 days, and hosts you paired are refused. Agents keep running on members' own machines. Messages older than 90 days are hidden at once and deleted 7 days later."
