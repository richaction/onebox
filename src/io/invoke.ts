import { invoke as invokeNative } from '@tauri-apps/api/core'
import { nativeMessage } from '../i18n/native'

export async function invoke<T>(...args: Parameters<typeof invokeNative>): Promise<T> {
  try {
    return await invokeNative<T>(...args)
  } catch (error) {
    throw typeof error === 'string' ? nativeMessage(error) : error
  }
}
