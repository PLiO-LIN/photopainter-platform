export type DevicePresence = 'online' | 'sleeping' | 'offline'

interface PresenceSource {
  online?: boolean
  recently_synced?: boolean
  presence?: DevicePresence
}

export function devicePresence(device: PresenceSource): DevicePresence {
  if (device.presence) return device.presence
  if (device.online) return 'online'
  return device.recently_synced ? 'sleeping' : 'offline'
}

export function presenceLabel(presence: DevicePresence): string {
  if (presence === 'online') return '在线'
  if (presence === 'sleeping') return '省电休眠'
  return '离线'
}

/** Short label for compact device rows; keeps the three states distinct. */
export function nextWakeLabel(nextSyncAt: string | null | undefined, now = new Date()): string {
  if (!nextSyncAt) return ''
  const wake = new Date(nextSyncAt)
  if (Number.isNaN(wake.getTime())) return ''
  const time = wake.toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', hour12: false })
  const dayStart = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime()
  const wakeDay = new Date(wake.getFullYear(), wake.getMonth(), wake.getDate()).getTime()
  const diffDays = Math.round((wakeDay - dayStart) / 86400000)
  if (diffDays === 0) return `今天 ${time} 唤醒`
  if (diffDays === 1) return `明天 ${time} 唤醒`
  return `${wake.getMonth() + 1}月${wake.getDate()}日 ${time} 唤醒`
}
