export const machineSizes = ['small', 'medium', 'large'] as const
export type MachineSize = (typeof machineSizes)[number]
export type MachineState = 'creating' | 'starting' | 'running' | 'stopping' | 'stopped' | 'failed'
export type MachineDesiredState = 'running' | 'stopped' | 'restarted' | 'absent'
export type MachinePowerState = 'running' | 'poweredOff' | 'stopped' | 'changing' | 'missing'
export type CreatedHostHours = { size: MachineSize; hours: number }[]
