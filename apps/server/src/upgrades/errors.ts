import { DomainError, errorKind } from '@spyria/kernel'

class UpgradeError extends DomainError {}

export const UpgradeRefused = errorKind('upgrade_refused', (reason: string) => reason, UpgradeError)
export const UpgraderUnreachable = errorKind(
  'upgrader_unreachable',
  () => 'The updater of this Spyria does not answer: upgrade it with spyria upgrade on its machine',
  UpgradeError,
)
export const UpgradesUnavailable = errorKind(
  'upgrades_unavailable',
  () => 'This Spyria upgrades only with spyria upgrade, or spyria setup --cloud, on the machine that installed it',
  UpgradeError,
)
export const UpgradeNotStarted = errorKind('upgrade_not_started', (reason: string) => reason, UpgradeError)
