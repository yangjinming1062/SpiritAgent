import type { Dictionary } from '../zh'
export const living: Pick<Dictionary, 'living'> = {
  living: {
    rail: {
      chat: 'Companion',
      diary: 'Diary',
      life: 'Life',
      creation: 'Creation',
      unread: 'Unread content',
      settings: 'Settings',
      companionFallback: 'Companion',
      mainNavAria: 'Main navigation'
    },
    diary: {
      intro: 'Browse your companion’s reflections by date.',
      previousMonth: 'Previous month',
      nextMonth: 'Next month',
      loading: 'Opening the journal…',
      todayBadge: 'Today',
      unread: 'Unread diary entry',
      signature: (name: string) => `— ${name}'s diary`,
      emptyTitle: 'No diary entry for this day',
      emptyHintToday: 'Your companion may leave an entry after the day ends.',
      emptyHintOther: 'No diary entry recorded for this day.',
      loadFailed: "Couldn't load the diary",
      weekHeader: ['M', 'T', 'W', 'T', 'F', 'S', 'S'] as ReadonlyArray<string>,
      weekDayNames: [
        'Sunday',
        'Monday',
        'Tuesday',
        'Wednesday',
        'Thursday',
        'Friday',
        'Saturday'
      ] as ReadonlyArray<string>,
      dateFormat: (dateStr: string, weekDay: string) => `${dateStr} · ${weekDay}`
    },
    outfit: {
      backToWardrobe: 'Back to wardrobe',
      saved: 'Saved',
      empty: 'No outfits yet. Design your first one to get started.',
      loading: 'Loading outfits…',
      search: 'Search names or descriptions',
      emptySearch: 'No outfits match this search.',
      noDescription: 'No outfit description yet',
      descriptionPending: 'Generating outfit description…',
      openDetails: 'View outfit details',
      zoomOutfit: (name: string) => `View ${name} full size`,
      deleteFailed: "Couldn't delete the outfit",
      confirmFailed: "Couldn't complete the operation. Try again.",
      retryDescription: 'Complete description',
      descriptionRetryFailed: 'Could not complete the outfit description. Try again.',
      statusLabels: {
        draft: 'Draft',
        failed: 'Confirm failed'
      } as Record<string, string>,
      actions: {
        continueDesign: 'Continue design',
        continueDesignTitle: 'Refine and redraw this outfit',
        retry: 'Retry',
        delete: 'Delete',
        deleteTitle: 'Delete this outfit'
      },
      imageAlt: 'Outfit portrait',
      previewPlaceholderDesigning: 'Describe an outfit and the preview will appear here',
      previewHint: 'Swap clothing, hairstyle and accessories; the face and body shape stay the same.',
      generating: 'Generating…',
      startAction: 'Design an outfit',
      designIntro:
        'Describe the outfit you want — e.g. "sailor uniform swapped for an off-white knit cardigan and a brown long skirt, hair tied in a low ponytail". You can also attach a reference image.',
      confirmAction: 'Confirm',
      processing: 'Processing…',
      discard: 'Continue later',
      confirmHint:
        'Confirming saves this look in the wardrobe. Once the image is ready it becomes a styling material for visuals.',
      refImageAttached: 'Reference image attached',
      refImageAlt: 'Reference image',
      zoomRefImage: 'View reference image',
      retryLast: 'Retry last generation',
      placeholderRefining: 'What would you like to tweak? Keep describing… (Enter to send)',
      placeholderInitial: 'Describe an outfit… (Enter to send, Shift+Enter for newline)',
      attachImage: 'Attach reference image',
      attachImageTitle: 'Attach reference image (optional, first generation only)',
      send: 'Create outfit',
      design: {
        byReference: '(Designed from the reference image)',
        pickReferenceTitle: 'Choose an outfit reference image',
        drafted:
          'Draft ready — see the preview above. Keep describing to refine it, or confirm to add it to the wardrobe.',
        refined:
          'Refined as requested — see the preview above. Keep describing to refine further, or confirm to add it to the wardrobe.',
        previewFailed: 'The draft was created, but its preview failed to load. Reopen the draft from the wardrobe.',
        timedOut:
          'Timed out waiting for the result; generation may still be running. Check the draft in the wardrobe before retrying.',
        generateFailed: "Couldn't generate the outfit. Try again.",
        resumeReady: 'Keep refining this draft, or confirm to add it to the wardrobe.',
        resumePreviewMissing:
          "The draft preview hasn't loaded yet. Keep describing to refine it, or reopen it from the wardrobe later.",
        promptRequiresInput:
          'Describe the outfit or attach a reference image in the design area before fetching a prompt.'
      }
    },
    scene: {
      analyzing: 'Checking the image and scene description…',
      checking: 'Checking the generation result…',
      checkStatus: 'Refresh creation status',
      inspectLibrary: 'Inspect the scene library',
      submissionUnknown:
        'The creation request has not been confirmed. Refresh its status and check the background library first. No duplicate request will be submitted while it is unresolved.',
      intro:
        'Describe a place you would enjoy. AI creates a background for your chat window, and you choose when to use it.',
      referenceHint:
        'A reference guides the environment and composition. Your companion’s own appearance is not repeated in the scene image.',
      referenceLabel: 'Scene reference',
      chooseReference: 'Choose reference',
      replaceReference: 'Replace reference',
      removeReference: 'Remove reference',
      referenceError: 'Choose a valid PNG, JPEG, WebP or GIF image.',
      notesLabel: 'Environment description',
      notesPlaceholder: 'For example: an evening beach with soft sunset light across the sand and sea.',
      targetSize: (width: number, height: number) => `Scene size: ${width} × ${height}`,
      generationTargetSize: (width: number, height: number) => `Generation target: ${width} × ${height}`,
      sourceSize: (width: number, height: number) => `Original image: ${width} × ${height}`,
      imageSize: (width: number, height: number) => `Image size: ${width} × ${height}`,
      uploadHint:
        'Choose a background without a duplicate of your companion. The source file is kept; the display image is cropped proportionally to fit the scene size.',
      noScene: 'No environment material yet',
      pendingOverlay: 'Preparing scene…',
      pendingOverlayHint: 'The image and description are saved to your environment library.',
      waitingUploadOverlay: 'Waiting for a scene image',
      waitingUploadHint:
        'The source file is kept and fitted to the environment size. Saving makes the material available.',
      waitingUploadAction: 'Upload image',
      generateButton: 'Create background',
      generatingButton: 'Creating…',
      emptyLibrary: 'Your scene library is empty. Create or upload a scene to set up your living space.',
      emptySearch: 'No scenes match this search.',
      loading: 'Loading scene library…',
      loadFailed: 'Could not load the scene library. Try again.',
      detailLoadFailed: 'Scene details are unavailable. The scene may have been deleted.',
      openDetails: 'View scene details',
      backToLibrary: 'Back',
      newSceneTitle: 'Create background',
      imageRegenerate: 'Regenerate image',
      saveAndRegenerate: 'Save and regenerate',
      imageRegenerating: 'Regenerating the environment image. The current material stays available.',
      imageRegenerationFailed: 'Regeneration failed. The previous image is still saved.',
      accountWaitHint: 'Creation will resume when the account is active and the companion profile is ready.',
      providerWaitHint:
        'Your default environment will be created once an image generation model is configured for environments.',
      resumeWaitHint: 'Creation will resume after the current task finishes.',
      historyAltFallback: 'Scene image',
      viewOriginal: 'View full image',
      historyDeleteLabel: 'Delete',
      historyDeleteConfirmTitle: 'Delete this scene?',
      historyDeleteConfirmDescription: 'The image and scene information will be permanently removed from your library.',
      savedHint: 'Saved first. Use it any time later.',
      slow: 'Still generating. This view will update when it finishes.',
      imageLoadFailed: 'The scene image could not be displayed. Try loading it again.',
      retryImage: 'Reload image',
      cancelTask: 'Cancel task',
      search: 'Search titles or descriptions',
      titleLabel: 'Short title',
      descriptionLabel: 'Environment description',
      save: 'Save',
      cancel: 'Cancel',
      edit: 'Edit details',
      retryAnalysis: 'Retry image and description check',
      retryGeneration: 'Retry generation',
      makeMotion: 'Create animated environment',
      makeMotionBusy: 'Submitting…',
      makeMotionDone: 'Animated environment creation started. Track it in the visuals page.',
      makeMotionFailed: 'Could not start animated environment creation',
      makeMotionPhaseLabel: 'Time of day',
      makeMotionPhaseAny: 'Any time',
      makeMotionPhaseDone: 'Creation started for the selected time of day. Track it in the visuals page.',
      makeMotionRedo: 'Your request changed. Organize the description again before confirming.',
      dayPhases: {
        dawn: 'Dawn',
        day: 'Day',
        dusk: 'Dusk',
        night: 'Night'
      },
      previous: 'Previous',
      next: 'Next',
      untitled: 'Untitled environment',
      needsDescription: 'Description pending.',
      statuses: {
        paused: 'Environment creation paused',
        pending: 'Preparing',
        ready: 'Saved',
        description_failed: 'Description needed',
        failed: 'Creation failed',
        cancelled: 'Cancelled'
      }
    },
    toasts: {
      sceneReady: 'Saved to environment library',
      sceneImageRegenerated: 'Environment image updated',
      sceneRegenerateFailed: 'Scene operation failed. Check the details and retry.',
      sceneStatusRefreshFailed: 'Could not refresh the scene status. Try again.',
      sceneDeleteFailed: 'Delete failed — please retry shortly',
      sceneDeleteSuccess: 'Scene deleted'
    }
  }
}
