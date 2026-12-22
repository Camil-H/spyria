export const billingJobTypes = {
  sendSeats: 'billing.send_seats',
  graceDeadline: 'billing.grace_deadline',
  stopHosts: 'billing.stop_hosts',
  removeKeptHosts: 'billing.remove_kept_hosts',
  sweep: 'billing.sweep',
  cancelForDeletion: 'billing.cancel_for_deletion',
  usageSubscription: 'billing.usage_subscription',
  sendRuntimeReports: 'billing.send_runtime_reports',
} as const

export const sendSeatsSerialKey = 'billing.seats'
export const graceDeadlineSerialKey = 'billing.grace'
export const keptHostsSerialKey = 'billing.kept_hosts'
export const usageSubscriptionSerialKey = 'billing.usage_subscription'
export const runtimeReportsSerialKey = 'billing.runtime_reports'
export const billingActorId = 'billing'
