import type { MemberId, Transactor, WorkspacePermission } from '@spyria/kernel'
import type {
  SpendBucketCounts,
  SpendCounts,
  SpendDimension,
  SpendDimensionRow,
  SpendFilter,
  SpendGranularity,
  SpendRange,
  SpendScope,
} from '../domain/spend.ts'

export type SpendLedger = {
  permissions(memberId: MemberId): Promise<readonly WorkspacePermission[]>
  rows(
    range: SpendRange,
    granularity: SpendGranularity,
    prompterId: MemberId | null,
    dimensions: { tableDimensions: readonly SpendDimension[]; chartDimensions: readonly SpendDimension[] },
    scope: SpendScope | null,
  ): Promise<SpendDimensionRow[]>
  counts(filter: SpendFilter, prompterId: MemberId | null): Promise<{ current: SpendCounts; previous: SpendCounts }>
  bucketCounts(filter: SpendFilter, prompterId: MemberId | null): Promise<SpendBucketCounts[]>
}

export type SpendTransactor = Transactor<SpendLedger>
