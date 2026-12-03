import type { DesktopAvatarOrbitBridge, DesktopBackgroundBridge, DesktopBridge } from '@client-shared/ipc/bridge'

export {}

declare global {
  interface Window {
    desktopAvatarOrbit?: DesktopAvatarOrbitBridge
    desktopBackground?: DesktopBackgroundBridge
    spiritagent: DesktopBridge
  }
}
