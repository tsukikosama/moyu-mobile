import { Capacitor } from '@capacitor/core'
import { BarcodeScanner } from '@capacitor-mlkit/barcode-scanning'
import { normalizeServerUrl } from './hostStore'

export interface ParsedPair {
  url: string
  pair: string
}

export function parsePairPayload(raw: string): ParsedPair | null {
  const text = raw.trim()
  if (!text) return null
  try {
    const parsed = new URL(text)
    if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
      const pair = parsed.hash.replace(/^#/, '').trim()
      if (!pair) return null
      return {
        url: normalizeServerUrl(parsed.origin),
        pair
      }
    }
    if (parsed.protocol === 'moyu:') {
      const hostUrl = parsed.searchParams.get('url') ?? ''
      const pair = parsed.searchParams.get('pair') ?? parsed.searchParams.get('code') ?? ''
      if (hostUrl && pair) {
        return { url: normalizeServerUrl(hostUrl), pair: pair.trim() }
      }
    }
  } catch {
    return null
  }
  return null
}

export async function nativeScanQr(): Promise<string> {
  if (!Capacitor.isNativePlatform()) {
    throw new Error('WEB_FALLBACK')
  }
  const perms = await BarcodeScanner.requestPermissions()
  if (perms.camera !== 'granted' && perms.camera !== 'limited') {
    throw new Error('请在系统设置中允许相机权限后再扫码')
  }
  const { barcodes } = await BarcodeScanner.scan()
  const value = barcodes[0]?.rawValue ?? ''
  if (!value) throw new Error('未识别到二维码')
  return value
}
