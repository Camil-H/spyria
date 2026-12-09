const deadlockCode = '40P01'
const maximumDeadlockAttempts = 5

const isDeadlock = (error: unknown) => {
  const { code, cause } = (error ?? {}) as { code?: string; cause?: { code?: string } }
  return code === deadlockCode || cause?.code === deadlockCode
}

export const retryingDeadlocks = async <Result>(run: () => Promise<Result>): Promise<Result> => {
  for (let attempt = 1; ; attempt++)
    try {
      return await run()
    } catch (error) {
      if (attempt === maximumDeadlockAttempts || !isDeadlock(error)) throw error
    }
}
