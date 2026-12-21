export const serverUrl = 'http://localhost:3100'
export const viteUrl = 'http://localhost:5190'
const maximumWorkerInstances = 50
const firstZeroCachePort = 4900
export const zeroCachePortOf = (workerIndex: number) => firstZeroCachePort + 2 * (workerIndex % maximumWorkerInstances)
export const workerZeroCachePorts = Array.from(
  { length: 2 * maximumWorkerInstances },
  (_, offset) => firstZeroCachePort + offset,
)
export const templateDatabaseName = 'spyria_e2e_template'
export const gatewayPort = 4881
export const gatewayUrl = `http://127.0.0.1:${gatewayPort}`
export const fakeMcpUrl = 'http://localhost:3101'
export const ssoServerUrl = 'http://localhost:3102'
export const ssoViteUrl = 'http://localhost:5191'
export const oneOrganizationServerUrl = 'http://localhost:3103'
export const oneOrganizationViteUrl = 'http://localhost:5192'
export const billedServerUrl = 'http://localhost:3104'
export const billedViteUrl = 'http://localhost:5193'
export const ssoProviderIssuer = 'http://localhost:5557/dex'
export const e2eSetupToken = 'e2e-and-integration-test-setup-token'
export const e2eTokenSecret = 'integration-test-secret'
export const e2eSpyriaVersion = '1.0.0'
export const e2eNewerSpyriaVersion = '1.1.0'
