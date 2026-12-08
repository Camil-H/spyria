import { refusalOf } from '@spyria/kernel'

export const throwOnRefusal = async (response: Response) => {
  if (!response.ok) throw refusalOf(response.status, await response.json().catch(() => ({})))
}
