import type { Dictionary } from '../zh'
export const common: Pick<Dictionary, 'brand' | 'common' | 'notifications' | 'errors' | 'ui'> = {
  brand: {
    name: 'SpiritAgent',
    fullName: 'SpiritAgent Desktop'
  },
  common: {
    videoQueue: {
      waiting: 'Video queued',
      rate_limited: 'Service busy, waiting to retry',
      blocked: 'Checking with the video provider'
    },
    moreActions: 'More actions',
    creationDetails: 'Creation details',
    companionControl: {
      title: 'Life area',
      show: 'Show life area',
      left: 'Left side',
      right: 'Right side',
      saveFailed: 'Could not save life area display settings. Try again.'
    },
    saving: 'Saving…',
    cancel: 'Cancel',
    clear: 'Clear',
    close: 'Close',
    copied: 'Copied',
    copyFailed: 'Copy failed. Try again.',
    loading: 'Loading…',
    maximize: 'Maximize',
    minimize: 'Minimize',
    remove: 'Remove',
    restore: 'Restore',
    retry: 'Retry',
    pageSaveFailed: 'Could not save this page and drafts. Keep this window open and try again.',
    inputSyncFailed: 'Input status could not sync. Finish recording, uploading or sending before changing modes.',
    pageRestoreFailed: 'Could not restore the page',
    pickDate: 'Pick a date',
    datePicker: { year: 'Year', month: 'Month', day: 'Day' },
    imagePick: {
      tooLarge: 'This image is too large. Choose a smaller one.',
      readFailed: "Couldn't read the selected image. Try again."
    },
    processing: 'Processing…',
    operationFailed: 'The operation could not finish. Try again.',
    saveChanges: 'Save changes',
    unsavedChanges: 'Unsaved changes',
    keepMyEdits: 'Reviewed, keep my edits',
    forget: 'Forget',
    changedElsewhere: 'These details changed on another device. Review the latest values before saving.',
    back: 'Back',
    previous: 'Previous',
    next: 'Next',
    loadMore: 'Load more',
    totalItems: (count: number) => `${count} item${count === 1 ? '' : 's'}`,
    pageOf: (page: number, total: number) => `Page ${page} of ${total}`
  },
  notifications: {
    region: 'Notifications',
    hide: 'Hide',
    show: 'Show',
    more: (count: number) => `${count} more notifications`,
    clearAll: 'Clear all',
    dismiss: 'Dismiss notification',
    details: 'Details',
    copyDetail: 'Copy details',
    errors: {
      byKind: {
        network: 'Couldn’t connect. Check your network and try again.',
        rate_limited: 'Request limit reached. Try again later.',
        provider: 'The service is unavailable. Try again later.',
        server: 'The server couldn’t finish this request. Check the list before trying again.',
        unauthorized: 'Your session has expired. Sign in again.',
        unknown: 'Couldn’t complete this action. Try again later.'
      },
      storage: {
        read: 'Some local data couldn’t be read and was skipped.',
        write: 'Local changes could be lost when you close this window. Check available space and storage permissions.',
        remove: 'Some local data couldn’t be removed. Check storage permissions.'
      },
      requestNotSaved: 'Couldn’t save the request ID. Nothing was submitted. Check local storage and try again.',
      requestNotCleared:
        'Submitted, but the local record couldn’t be cleared. Check your tasks before creating another.',
      preferenceFailed: 'Couldn’t save settings on this device. Please try again.',
      preferenceSyncFailed: 'Settings haven’t synced. Pending changes will stay on this device.',
      methodNotAllowed: (brandFullName: string) =>
        `The server rejected this request (405 Method Not Allowed). Check whether ${brandFullName} needs an update.`,
      microphonePermission: 'Microphone permission was denied.'
    },
    voice: {
      invalidTitle: 'Voice no longer available',
      invalidMessage: (name: string) =>
        `The voice "${name}" you previously selected is unavailable, so the default voice is being used for now. Choose another in Companion › Voice.`,
      invalidAction: 'Choose a voice'
    },
    system: {
      view: 'View',
      scheduledTask: 'Scheduled task',
      imageReady: 'Image ready — click to view',
      videoReady: 'Video ready — click to view'
    }
  },
  errors: {
    boundaryTitle: 'Something went wrong',
    boundaryDesc: 'This view hit an unexpected error. Your conversations and settings are safe.',
    reloadWindow: 'Reload window'
  },
  ui: {
    lightbox: {
      galleryImage: (n: number) => `Image ${n}`,
      preview: 'Media preview',
      backdropAria: 'Click backdrop to close',
      closePreview: 'Close preview',
      zoomIn: 'Zoom in',
      zoomOut: 'Zoom out',
      zoomReset: 'Reset',
      zoomPercent: (n: number) => `${n}%`,
      zoomHint: 'Scroll to zoom · drag to pan · double-click to zoom in/out'
    },
    player: {
      playFailed: 'Playback failed. Try again.',
      fullscreen: 'Fullscreen',
      mute: 'Mute',
      pause: 'Pause',
      play: 'Play',
      progress: 'Playback progress',
      unmute: 'Unmute'
    },
    search: {
      submit: 'Search',
      clear: 'Clear search'
    }
  }
}
